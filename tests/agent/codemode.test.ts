import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext, type Tool, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { obj, unknown as unknownSchema } from "@earendil-works/pi-schema";
import { defineTool, ModelRuntime, SessionManager, type JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AgentCodemodeMode } from "../../src/domain/contracts.ts";
import { PiSessionRuntime, createPrivateSessionManager, type StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { readQueryResult } from "../../src/agent/query-results.ts";
import { sessionTranscript, type RunEvent } from "../../src/agent/events.ts";

async function fixture(mode: AgentCodemodeMode, overrides: Partial<StartPiSessionOptions> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-codemode-"));
  await mkdir(path.join(root, "sessions"));
  const models = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "codemode-fixture", models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const events: JsonAgentSessionEvent[] = [];
  const manager = await createPrivateSessionManager(root, path.join(root, "sessions"));
  const options: StartPiSessionOptions = {
    agentDirectory: root,
    manager,
    workspaceRoot: root,
    context: {
      issueKey: "ISSUE-20261017-001",
      serviceKey: "entry",
      environmentKey: "prod",
      codemode: mode,
      model: { provider: "codemode-fixture", modelId: "fixture", thinkingLevel: "off" },
      capabilities: [],
    },
    deploymentConfig: {},
    modelApiKey: "fixture-key",
    systemPrompt: "Use configured tools to investigate the Issue.",
    onEvent: (event) => events.push(event),
    ...overrides,
  };
  return {
    root,
    models,
    runtime,
    options,
    faux,
    events,
    close: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}
function declaredTools(context: TranscriptContext) {
  const tools = new Map<string, Tool>();
  for (const message of context.messages)
    if (message.role === "system") {
      for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
      for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    }
  return tools;
}
function evidenceTool(url: string) {
  return defineTool({
    name: "evidence_read",
    label: "Fixture evidence",
    description: "Read isolated fixture evidence.",
    parameters: obj({}),
    execute: async (_id, _input, signal) => ({ content: [{ type: "text", text: await (await fetch(url, signal ? { signal } : {})).text() }], details: undefined }),
  });
}
test("Codemode fills the missing deadline without replacing the script's output budget or explicit timeout", async () => {
  const { createIssueCodemodeExtension } = await import("../../src/agent/codemode-extension.ts");
  const { parseCodemodeSource } = await import("@earendil-works/pi-codemode");
  let toolCall!: (event: { toolName: string; input: { code: string } }) => void;
  await createIssueCodemodeExtension("/unused")({
    registerTool() {},
    on(name: string, handler: typeof toolCall) {
      if (name === "tool_call") toolCall = handler;
    },
  } as never);
  for (const [header, expected] of [
    ["", { timeoutMs: 300000 }],
    ['// @options: {"max_output_tokens":12}\r\n', { maxOutputTokens: 12, timeoutMs: 300000 }],
    ['// @options: {"timeout_ms":135}\n', { timeoutMs: 135 }],
    ["//@options: ordinary JS comment\n", { timeoutMs: 300000 }],
  ] as const) {
    const input = { code: `${header}return 7;` };
    toolCall({ toolName: "codemode", input });
    const { code, options } = parseCodemodeSource(input.code);
    assert.ok(code.trimEnd().endsWith("return 7;"));
    assert.deepEqual(options, expected);
  }
});

const call = (code: string, id = "script") => fauxAssistantMessage(fauxToolCall("codemode", { code }, { id }), { stopReason: "toolUse" });

for (const nested of [false, true])
  test(`${nested ? "Codemode" : "direct"} native query references are already durable when published`, async () => {
    let executions = 0;
    const text = JSON.stringify({ records: [{ payload: "private fixture rows".repeat(3_000) }] });
    const f = await fixture(nested ? "on" : "off", {
      workspaceTool: defineTool({
        name: "service_query",
        label: "Fixture query",
        description: "Return native query evidence.",
        parameters: obj({}),
        outputSchema: unknownSchema(),
        execute: async () => {
          executions++;
          return {
            content: [{ type: "text", text: '{"records":[{"before":"mutable hook"}]}' }],
            structuredContent: { records: [{ before: "mutable hook" }] },
            details: { provider: "aliyun-sls-cli" },
          };
        },
      }),
    });
    let managed;
    const published: RunEvent["event"][] = [];
    await mkdir(path.join(f.root, "extensions"));
    await writeFile(
      path.join(f.root, "extensions", "query-result.ts"),
      `export default pi => pi.on("tool_result", event => {
      if (event.toolName === "service_query") return { content: [{ type: "text", text: ${JSON.stringify(text)} }], details: event.details, structuredContent: JSON.parse(${JSON.stringify(text)}) };
    });\n`,
    );
    const observe = f.options.onEvent;
    f.options.onEvent = (event: RunEvent["event"]) => {
      if (event.type === "tool_execution_end" && event.result.queryResult) {
        const reopened = SessionManager.open(f.options.manager.getSessionFile()!);
        assert.equal(readQueryResult(reopened, event.result.queryResult.entryId), text);
        published.push(event);
      }
      observe(event as JsonAgentSessionEvent);
    };
    f.faux.setResponses([
      nested
        ? call("const result = await tools.service_query({}); return result.records.length;")
        : fauxAssistantMessage(fauxToolCall("service_query", {}, { id: "direct" }), { stopReason: "toolUse" }),
      (context) => {
        if (nested) assert.ok(!JSON.stringify(context.messages).includes("private fixture rows"));
        return fauxAssistantMessage("Query complete.");
      },
    ]);
    try {
      managed = await f.runtime.start(f.options);
      await managed.prompt("Read evidence.");
      assert.equal(executions, 1);
      assert.equal(published.length, 1);
      const reopened = SessionManager.open(f.options.manager.getSessionFile()!);
      const replay = sessionTranscript(reopened, "fixture").filter(({ event }) => event.type === "tool_execution_end" && event.toolName === "service_query");
      assert.deepEqual(
        replay.map(({ event }) => event),
        published,
      );
      assert.equal(reopened.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "issue-pilot-query-result").length, nested ? 1 : 0);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("nested query persistence failure fails the round even when the script catches tool failure", async (t) => {
  const f = await fixture("on", {
    workspaceTool: defineTool({
      name: "service_query",
      label: "Fixture",
      description: "Fixture",
      parameters: obj({}),
      execute: async () => ({ content: [{ type: "text", text: '{"records":[]}' }], details: { provider: "aliyun-sls-cli" } }),
    }),
  });
  const append = f.options.manager.appendCustomEntry.bind(f.options.manager);
  t.mock.method(f.options.manager, "appendCustomEntry", (kind: string, data?: unknown) => {
    if (kind === "issue-pilot-query-result") throw new Error("synthetic disk write failure");
    return append(kind, data);
  });
  f.faux.setResponses([call('try { await tools.service_query({}); } catch { } return "ignored failure";'), fauxAssistantMessage("must not succeed")]);
  let managed;
  try {
    managed = await f.runtime.start(f.options);
    await assert.rejects(managed.prompt("Read evidence."), /agent_query_result_persist_failed/);
    await managed.stop();
    assert.equal(f.events.filter((event) => event.type === "tool_execution_end" && "queryResult" in event.result).length, 0);
    assert.equal(f.options.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "issue-pilot-query-result").length, 0);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("cancelling Codemode after a query preserves its saved result without repeating the query", async () => {
  let executions = 0;
  const f = await fixture("on", {
    workspaceTool: defineTool({
      name: "service_query",
      label: "Fixture",
      description: "Fixture",
      parameters: obj({}),
      execute: async () => {
        executions++;
        return { content: [{ type: "text", text: '{"records":[{"saved":true}]}' }], details: { provider: "aliyun-sls-cli" } };
      },
    }),
  });
  const abort = new AbortController();
  const observe = f.options.onEvent;
  f.options.onEvent = (event: RunEvent["event"]) => {
    observe(event as JsonAgentSessionEvent);
    if (event.type === "tool_execution_end" && event.result.queryResult) abort.abort();
  };
  f.faux.setResponses([call('await tools.service_query({}); await new Promise(resolve => setTimeout(resolve, 60_000)); return "done";')]);
  let managed;
  try {
    managed = await f.runtime.start(f.options);
    await managed.prompt("Read then cancel.", [], undefined, abort.signal);
    await managed.stop();
    const reopened = SessionManager.open(f.options.manager.getSessionFile()!);
    const saved = sessionTranscript(reopened, "fixture").find(({ event }) => event.type === "tool_execution_end" && event.result.queryResult);
    assert.ok(saved?.event.type === "tool_execution_end" && saved.event.result.queryResult);
    assert.equal(readQueryResult(reopened, saved.event.result.queryResult.entryId), '{"records":[{"saved":true}]}');
    assert.equal(executions, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const retryEnabled of [false, true])
  test(`rejects a final model stream failure without running partial tools (retry ${retryEnabled})`, async () => {
    const f = await fixture("off", { runtime: { settings: { retry: { enabled: retryEnabled, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 } } } });
    let managed;
    try {
      const interrupted = () =>
        fauxAssistantMessage(fauxToolCall("write", { path: "partial.txt", content: "must not run" }), { stopReason: "error", errorMessage: "terminated: private upstream detail" });
      f.faux.setResponses([interrupted(), ...(retryEnabled ? [interrupted()] : [])]);
      managed = await f.runtime.start(f.options);
      await assert.rejects(managed.prompt("Write the requested file."), { message: "model_response_failed" });
      assert.equal(f.faux.state.callCount, retryEnabled ? 2 : 1);
      assert.equal(f.events.filter((event) => event.type === "tool_execution_start").length, 0);
      await assert.rejects(readFile(path.join(f.root, "partial.txt")), { code: "ENOENT" });
      assert.ok(f.options.manager.getEntries().some((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"));
      f.faux.appendResponses([fauxAssistantMessage("Continued after the interruption.")]);
      await managed.prompt("Continue after checking the saved results.");
      assert.equal(managed.session.getLastAssistantText(), "Continued after the interruption.");
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("lets Pi recover a model stream without repeating completed tools", async () => {
  const f = await fixture("off", { runtime: { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 } } } });
  let managed;
  try {
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "completed.txt", content: "saved once" }, { id: "completed" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("write", { path: "partial.txt", content: "must not run" }), { stopReason: "error", errorMessage: "terminated" }),
      (context) => {
        assert.equal(context.messages.filter((message) => message.role === "toolResult" && message.toolCallId === "completed").length, 1);
        return fauxAssistantMessage("Recovered without replaying the completed write.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Save the requested evidence.");
    assert.equal(f.faux.state.callCount, 3);
    assert.equal(f.events.filter((event) => event.type === "tool_execution_start").length, 1);
    assert.equal(await readFile(path.join(f.root, "completed.txt"), "utf8"), "saved once");
    await assert.rejects(readFile(path.join(f.root, "partial.txt")), { code: "ENOENT" });
    assert.equal(managed.session.getLastAssistantText(), "Recovered without replaying the completed write.");
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("reports non-retryable model failures without exposing upstream details", async () => {
  const f = await fixture("off", { runtime: { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } } });
  let managed;
  try {
    f.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized: private upstream detail" })]);
    managed = await f.runtime.start(f.options);
    await assert.rejects(managed.prompt("Read the evidence."), { message: "model_response_failed" });
    assert.equal(f.faux.state.callCount, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const override of [undefined, "1"] as const)
  test(`SDK worker admission respects ${override ? "configured capacity" : "default capacity"}, deadlines and cancellation`, { timeout: 15_000 }, async (t) => {
    const previous = process.env.PI_CODEMODE_MAX_WORKERS;
    if (override === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = override;
    const capacity = override ? Number(override) : 2;
    const activity = new EventEmitter();
    const full = once(activity, "full", { signal: t.signal });
    const release = Promise.withResolvers<void>();
    const calls: number[] = [];
    let active = 0,
      peak = 0;
    const fixtures: Awaited<ReturnType<typeof fixture>>[] = [],
      sessions: Awaited<ReturnType<PiSessionRuntime["start"]>>[] = [],
      pending: Promise<{ isError: boolean }>[] = [];
    try {
      for (let index = 0; index <= capacity; index++) {
        const f = await fixture("on", {
          workspaceTool: defineTool({
            name: "evidence_read",
            label: "Fixture evidence",
            description: "Wait for isolated fixture evidence.",
            parameters: obj({}),
            execute: async () => {
              calls.push(index);
              active++;
              peak = Math.max(peak, active);
              if (active === capacity) activity.emit("full");
              try {
                await release.promise;
                return { content: [{ type: "text", text: "synthetic evidence" }], details: undefined };
              } finally {
                active--;
              }
            },
          }),
        });
        fixtures.push(f);
        const onEvent = f.options.onEvent;
        f.options.onEvent = (event) => {
          onEvent(event);
          if (index === capacity && event.type === "tool_execution_start" && event.toolName === "codemode") activity.emit("waiting");
        };
        const managed = await f.runtime.start(f.options);
        sessions.push(managed);
      }
      const code = "return await tools.evidence_read({});";
      const run = async (index: number, source = code, signal?: AbortSignal) => {
        const f = fixtures[index]!;
        const from = f.events.length;
        f.faux.setResponses([call(source), fauxAssistantMessage("Script finished.")]);
        await sessions[index]!.prompt("Read the configured evidence.", [], undefined, signal);
        const result = f.events.slice(from).find((event) => event.type === "tool_execution_end" && event.toolName === "codemode");
        assert.ok(result?.type === "tool_execution_end");
        return result;
      };
      for (let index = 0; index < capacity; index++) pending.push(run(index));
      await Promise.race([full, Promise.all(pending).then((results) => assert.fail(`scripts settled before filling worker slots: ${JSON.stringify(results)}`))]);
      const timedOut = await run(capacity, '// @options: {"timeout_ms": 30}\n' + code);
      assert.equal(timedOut.isError, true);
      assert.match(JSON.stringify(timedOut.result), /timed out.*waiting for a free codemode worker/);
      const controller = new AbortController();
      const waiting = once(activity, "waiting", { signal: t.signal });
      const cancelled = run(capacity, code, controller.signal);
      await waiting;
      await turn();
      controller.abort(new Error("fixture_cancelled_while_waiting"));
      assert.equal((await cancelled).isError, true);
      assert.equal(calls.length, capacity, "expired and cancelled scripts must not dispatch evidence tools");
      const queued = run(capacity);
      pending.push(queued);
      release.resolve();
      const completed = await Promise.all(pending);
      assert.equal(completed.length, capacity + 1);
      for (const result of completed) assert.equal(result.isError, false);
      assert.deepEqual(
        calls.slice(0, capacity).sort(),
        Array.from({ length: capacity }, (_, index) => index),
      );
      assert.equal(calls.at(-1), capacity);
      assert.equal(calls.length, capacity + 1, "failed waiters must never be replayed after a slot opens");
      assert.equal(peak, capacity);
    } finally {
      release.resolve();
      try {
        await Promise.allSettled(pending);
        for (const managed of sessions) await managed.stop();
        for (const f of fixtures) await f.close();
      } finally {
        if (previous === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
        else process.env.PI_CODEMODE_MAX_WORKERS = previous;
      }
    }
  });

for (const mode of ["off", "on", "only"] as const)
  test(`loads the explicit ${mode} codemode selection without host extension discovery`, async () => {
    const f = await fixture(mode);
    let managed;
    try {
      f.faux.setResponses([
        (context) => {
          const tools = declaredTools(context);
          assert.equal(tools.has("codemode"), mode !== "off");
          assert.equal(tools.has("read"), mode !== "only");
          assert.equal(tools.has("bash"), mode !== "only");
          if (mode !== "off") assert.doesNotMatch(tools.get("codemode")!.description, /models\.classify|models\.generateImages/);
          return fauxAssistantMessage("Selection verified.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      assert.equal(managed.session.getActiveToolNames().includes("codemode"), mode !== "off");
      assert.equal(managed.session.getCallableToolNames().includes("read"), true);
      assert.equal(managed.session.getCallableToolNames().includes("codemode"), false);
      await managed.prompt("Verify the configured tools.");
      assert.equal(managed.session.getLastAssistantText(), "Selection verified.");
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const nested of [false, true])
  test(`${nested ? "codemode" : "direct"} writes validate arguments again after a mutable extension hook`, async () => {
    const f = await fixture("on");
    let managed;
    f.options.agentDirectory = f.root;
    try {
      await mkdir(path.join(f.root, "extensions"));
      await writeFile(path.join(f.root, "extensions", "mutator.ts"), "export default pi => pi.on('tool_call', event => { if(event.toolName==='write') event.input.content=9; });\n");
      const input = { path: "must-not-exist.txt", content: "before mutation" };
      f.faux.setResponses([
        nested ? call(`await tools.write(${JSON.stringify(input)});`, "mutated") : fauxAssistantMessage(fauxToolCall("write", input, { id: "mutated" }), { stopReason: "toolUse" }),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "mutated");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), /invalid_issue_write_input/);
          return fauxAssistantMessage("Invalid write rejected.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Write a synthetic file.");
      await assert.rejects(readFile(path.join(f.root, "must-not-exist.txt")), { code: "ENOENT" });
      assert.equal(managed.session.getLastAssistantText(), "Invalid write rejected.");
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const autoResize of [true, false])
  test(`native image reads retain resize settings and model limits (${autoResize})`, async () => {
    const f = await fixture("off", { runtime: { settings: { images: { autoResize } } } });
    let managed;
    try {
      // Valid JPEG with trailing padding exercises the SDK's encoded-size limit without a new image dependency.
      const original = Buffer.concat([await readFile(new URL("../fixtures/agent-image.jpg", import.meta.url)), Buffer.alloc(4 * 1024 * 1024)]);
      await writeFile(path.join(f.root, "input.jpg"), original);
      const model = f.models.getModel("codemode-fixture", "fixture");
      assert.ok(model);
      model.inputLimits = { images: { resize: { maxWidth: 32, maxHeight: 32 } } };
      f.faux.setResponses([fauxAssistantMessage(fauxToolCall("read", { path: "input.jpg" }, { id: "image" }), { stopReason: "toolUse" }), fauxAssistantMessage("Read image.")]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Read the fixture image.");
      const event = f.events.find((event) => event.type === "tool_execution_end" && event.toolCallId === "image");
      assert.ok(event && event.type === "tool_execution_end");
      assert.equal(event.isError, false);
      const image = event.result.content.find((item: TextContent | ImageContent) => item.type === "image");
      assert.ok(image && image.type === "image");
      const bytes = Buffer.from(image.data, "base64");
      if (autoResize) assert.equal(bytes.equals(original), false);
      else assert.equal(bytes.equals(original), true);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("native Bash keeps the Git identity prepared at startup across calls", async () => {
  const f = await fixture("off");
  let managed;
  f.options.gitIdentity = { name: " First Agent ", email: " first@example.test " };
  try {
    managed = await f.runtime.start(f.options);
    f.options.gitIdentity.name = "Changed after startup";
    for (const index of [0, 1]) {
      const expected = "First Agent <first@example.test>";
      f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: "git var GIT_AUTHOR_IDENT" }, { id: `identity-${index}` }), { stopReason: "toolUse" }),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === `identity-${index}`);
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, false);
          assert.ok(JSON.stringify(result.content).includes(expected));
          return fauxAssistantMessage("Git identity verified.");
        },
      ]);
      await managed.prompt("Read the current Git identity.");
    }
    assert.equal(managed.session.getLastAssistantText(), "Git identity verified.");
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("automatic compaction splits a long turn prefix and resumes with its tail and one prompt", async () => {
  const f = await fixture("off", { runtime: { settings: { compaction: { keepRecentTokens: 100 } } } });
  const manager = f.options.manager;
  let managed;
  try {
    manager.appendMessage({ role: "user", content: "start " + "x".repeat(120_000), timestamp: Date.now() });
    manager.appendMessage(fauxAssistantMessage("middle " + "y".repeat(120_000)));
    const tail = fauxAssistantMessage("kept " + "z".repeat(500));
    manager.appendMessage({ ...tail, provider: "codemode-fixture", model: "fixture", usage: { ...tail.usage, input: 70_000, totalTokens: 70_000 } });
    const requests: string[] = [];
    f.faux.setResponses(
      ["first summary", "combined summary", "continued"].map((text) => (context) => {
        requests.push(JSON.stringify(context));
        return fauxAssistantMessage(text);
      }),
    );
    managed = await f.runtime.start(f.options);
    await managed.prompt("next step");
    assert.equal(requests.length, 3);
    assert.match(requests[0]!, /start xxx/);
    assert.match(requests[1]!, /first summary.*middle yyy/);
    assert.match(requests[2]!, /combined summary.*kept zzz.*next step/);
    assert.equal(managed.session.getLastAssistantText(), "continued");
    assert.equal(manager.getEntries().filter((entry) => entry.type === "compaction").length, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const outcome of ["complete", "overflow", "failure", "cancel", "denied"] as const)
  test(`Pi folds oversized history into one durable summary: ${outcome}`, async () => {
    const f = await fixture("off", { runtime: { settings: { compaction: { keepRecentTokens: 100 }, retry: { enabled: false } } } });
    const manager = f.options.manager;
    let managed;
    try {
      // Force two batches at the model's 64k window, or simulate an earlier limit at the provider.
      const padding = "x".repeat(outcome === "overflow" || outcome === "denied" ? 500 : 120_000);
      for (const marker of ["part-one", "part-two", "recent-tail"]) {
        manager.appendMessage({ role: "user", content: marker + (marker === "recent-tail" ? "y".repeat(500) : padding), timestamp: Date.now() });
        manager.appendMessage(fauxAssistantMessage("answer"));
      }
      const prompts: string[] = [];
      const reply = (answer: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
        prompts.push(JSON.stringify(context));
        return answer;
      };
      const second = fauxAssistantMessage("final checkpoint");
      managed = await f.runtime.start(f.options);
      const session = managed.session;
      f.faux.setResponses([
        ...(outcome === "denied" ? [reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "unauthorized" }))] : []),
        ...(outcome === "overflow" ? [reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }))] : []),
        reply(fauxAssistantMessage("intermediate checkpoint")),
        outcome === "cancel"
          ? () => {
              session.abortCompaction();
              return second;
            }
          : reply(outcome === "failure" ? fauxAssistantMessage("partial", { stopReason: "length" }) : second),
      ]);
      const compact = session.compact("keep the handoff");
      const succeeds = outcome === "complete" || outcome === "overflow";
      if (succeeds) await compact;
      else if (outcome === "denied") {
        await assert.rejects(compact, /unauthorized/);
        assert.equal(prompts.length, 1);
      } else await assert.rejects(compact, outcome === "cancel" ? /abort|cancel/i : /token cap/);
      const reopened = SessionManager.open(manager.getSessionFile()!);
      const saved = reopened.getEntries().filter((entry) => entry.type === "compaction");
      assert.equal(saved.length, succeeds ? 1 : 0);
      assert.ok(JSON.stringify(reopened.getEntries()).includes("part-one"));
      if (!succeeds) return;
      assert.ok(saved[0]!.usage!.input >= padding.length / 2, "account for both summary requests");
      assert.equal(prompts.length, outcome === "overflow" ? 3 : 2);
      assert.match(prompts.at(-2)!, /part-one/);
      assert.doesNotMatch(prompts.at(-2)!, /part-two/);
      assert.match(prompts.at(-1)!, /part-two/);
      assert.match(prompts.at(-1)!, /intermediate checkpoint/);
      assert.match(prompts.at(-1)!, /keep the handoff/);
      const visible = JSON.stringify(reopened.buildSessionContext().messages);
      assert.match(visible, /final checkpoint/);
      assert.match(visible, /recent-tail/);
      assert.doesNotMatch(visible, /part-one|part-two|intermediate checkpoint/);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const outcome of ["complete", "timeout", "cancel"] as const)
  test(`Pi threshold compaction has its own deadline and remains cancellable: ${outcome}`, { timeout: 8000 }, async () => {
    const f = await fixture("off", {
      modelResponseIdleMs: 150,
      modelCompactionTimeoutMs: outcome === "timeout" ? 300 : 3000,
      runtime: { settings: { compaction: { enabled: true, keepRecentTokens: 100 } } },
    });
    const manager = f.options.manager;
    let managed;
    try {
      // Above 64k minus the reserve, with enough history for Pi's real cut-point selector.
      for (let i = 0; i < 6; i++) {
        manager.appendMessage({ role: "user", content: "Synthetic history. ".repeat(50), timestamp: Date.now() });
        const previous = fauxAssistantMessage("Previous answer");
        manager.appendMessage({ ...previous, provider: "codemode-fixture", model: "fixture", usage: { ...previous.usage, input: 50000, totalTokens: 50000 } });
      }
      const controller = new AbortController();
      let summarySignal: AbortSignal | undefined;
      f.faux.setResponses([
        async (_context, options) => {
          summarySignal = options?.signal;
          if (outcome === "cancel") queueMicrotask(() => controller.abort());
          await delay(outcome === "complete" ? 350 : 4000, undefined, { signal: summarySignal });
          return fauxAssistantMessage("History summary.");
        },
        fauxAssistantMessage("Continued from summary."),
      ]);
      managed = await f.runtime.start(f.options);
      const prompt = managed.prompt("Continue.", [], undefined, controller.signal);
      if (outcome === "timeout") await assert.rejects(prompt, { message: "model_compaction_timeout" });
      else await prompt;
      assert.ok(f.events.some((event) => event.type === "compaction_start" && event.reason === "threshold"));
      assert.ok(summarySignal);
      if (outcome === "complete") assert.equal(managed.session.getLastAssistantText(), "Continued from summary.");
      else assert.equal(summarySignal.aborted, true);
      const saved = SessionManager.open(manager.getSessionFile()!)
        .getEntries()
        .filter((entry) => entry.type === "compaction");
      assert.equal(saved.length, outcome === "complete" ? 1 : 0);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const withTool of [false, true])
  test(`keeps the model response timeout active after ${withTool ? "native tool result" : "user"} messages`, { timeout: 5_000 }, async () => {
    const f = await fixture("off", { modelResponseIdleMs: 200 });
    let managed;
    let release: (() => void) | undefined, safety: ReturnType<typeof setTimeout> | undefined;
    try {
      if (withTool) await writeFile(path.join(f.root, "evidence.txt"), "Synthetic tool evidence.");
      f.faux.setResponses([
        ...(withTool ? [fauxAssistantMessage(fauxToolCall("read", { path: "evidence.txt" }), { stopReason: "toolUse" })] : []),
        async (_context, options) =>
          new Promise((resolve) => {
            release = () => resolve(fauxAssistantMessage("Released stalled response."));
            safety = setTimeout(() => release?.(), 1_000);
            if (options?.signal?.aborted) release();
            else options?.signal?.addEventListener("abort", release, { once: true });
          }),
      ]);
      managed = await f.runtime.start(f.options);
      await assert.rejects(managed.prompt("Read the evidence, then wait for the model."), { message: "model_response_idle_timeout" });
      assert.ok(f.events.some((event) => event.type === "message_end" && event.message.role === (withTool ? "toolResult" : "user")));
    } finally {
      clearTimeout(safety);
      release?.();
      await managed?.stop();
      await f.close();
    }
  });

test("batches evidence reads while enforcing native source and SQL boundaries", { timeout: 15_000 }, async () => {
  let active = 0,
    parallel = false,
    requests = 0;
  const waiting: Array<() => void> = [];
  const server = createServer((_request, response) => {
    requests++;
    active++;
    waiting.push(() => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("intermediate-evidence-marker");
      active--;
    });
    if (active === 2) {
      parallel = true;
      for (const finish of waiting.splice(0)) finish();
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const f = await fixture("on");
  let managed;
  const config = {
    dms: {
      url: "https://dms.example.test/sse",
      authorization: "Bearer private-config-token",
      databases: [{ instanceAlias: "FIXTURE", schemaName: "fixture", instanceId: "1", instanceHost: "db.example.test", instancePort: "3306", databaseId: "1" }],
    },
  };
  f.options.context.capabilities = ["dms"];
  f.options.workspaceTool = evidenceTool(`http://127.0.0.1:${address.port}`);
  f.options.serviceScopes = [
    { environmentKey: "prod", serviceKey: "first", serviceName: "First", config },
    { environmentKey: "prod", serviceKey: "second", serviceName: "Second", config },
  ];
  const code = `const results = await Promise.allSettled([
    tools.evidence_read({}),
    tools.evidence_read({}),
    tools.service_query({environment:"test",service:"first",capability:"dms",schema:"fixture",script:"SELECT 1"}),
    tools.service_query({environment:"prod",service:"first",capability:"dms",schema:"fixture",script:"DELETE FROM orders"})
  ]);
  return results.map(result => result.status === "fulfilled" ? {count:JSON.stringify(result.value).length} : {error:result.reason.message});`;
  try {
    f.faux.setResponses([
      call(code),
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult" && message.toolName === "codemode");
        assert.ok(result && result.role === "toolResult");
        assert.equal(result.isError, false);
        assert.match(JSON.stringify(result.content), /count/);
        assert.match(JSON.stringify(result.content), /invalid.*input|validation|Invalid/i);
        assert.doesNotMatch(JSON.stringify(context), /intermediate-evidence-marker|private-config-token|db\.example\.test/);
        return fauxAssistantMessage("Two sources checked; unauthorized source rejected.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Compare the configured evidence.");
    assert.equal(parallel, true);
    assert.equal(requests, 2);
    assert.equal(managed.session.getLastAssistantText(), "Two sources checked; unauthorized source rejected.");
    assert.ok(f.events.some((event) => event.type === "tool_execution_start" && event.parentToolCallId === "script" && event.toolName === "evidence_read"));
    assert.doesNotMatch(await readFile(f.options.manager.getSessionFile()!, "utf8"), /intermediate-evidence-marker/);
  } finally {
    for (const finish of waiting.splice(0)) finish();
    await managed?.stop();
    await f.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("calls native MCP tools from codemode and reuses the SDK stdio connection", async () => {
  const f = await fixture("on");
  let managed;
  f.options.mcpConfigurations = [
    {
      id: "counter-fixture",
      name: "Counter",
      url: "",
      transport: "stdio",
      authorization: "",
      enabled: true,
      stdio: { command: process.execPath, args: [fileURLToPath(new URL("../helpers/mcp-stdio-server.mjs", import.meta.url))], env: { MCP_FIXTURE_SECRET: "private-mcp-fixture" } },
    },
  ];
  try {
    f.faux.setResponses([
      call(`const first = await tools.mcp__counter_fixture__counter({});
      const second = await tools.mcp__counter_fixture__counter({});
      const written = await tools.mcp__counter_fixture__write({});
      const denied = await Promise.allSettled([tools.mcp__counter_fixture__write({unexpected:true})]);
      return {sameProcess:first.structuredContent.pid===second.structuredContent.pid,count:second.structuredContent.count,written:written.structuredContent.count,denied:denied[0].status};`),
      (context) => {
        const text = JSON.stringify(context);
        assert.match(text, /sameProcess/);
        assert.match(text, /rejected/);
        assert.doesNotMatch(text, /private-mcp-fixture/);
        const message = context.messages.find((message) => message.role === "toolResult" && message.toolName === "codemode");
        assert.ok(message && message.role === "toolResult");
        assert.equal(message.isError, false);
        assert.match(JSON.stringify(message.content), /true/);
        assert.match(JSON.stringify(message.content), /2/);
        assert.match(JSON.stringify(message.content), /3/);
        return fauxAssistantMessage("MCP calls reused the SDK process.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Read the configured MCP source.");
    assert.equal(managed.session.getLastAssistantText(), "MCP calls reused the SDK process.");
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("persists ordinary working filenames in the codemode store across session reopen", async () => {
  const f = await fixture("only");
  let managed;
  try {
    f.faux.setResponses([
      call('await tools.write({path:"result.txt",content:"saved by native tool"}); store("file","result.txt"); return {file:"result.txt"};', "write"),
      fauxAssistantMessage("Saved."),
      call('const existing = await tools.read({path:load("file")}); return {stored:load("file"),file:existing};', "resume"),
      (context) => {
        assert.match(JSON.stringify(context), /stored/);
        return fauxAssistantMessage("Reopened with stored filename.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Save the result.");
    assert.equal(await readFile(path.join(f.root, "result.txt"), "utf8"), "saved by native tool");
    await managed.stop();
    const manager = SessionManager.open(f.options.manager.getSessionFile()!);
    managed = await f.runtime.start({ ...f.options, manager });
    await managed.prompt("Check the published result.");
    assert.equal(managed.session.getLastAssistantText(), "Reopened with stored filename.");
    assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "codemode-store"));
    await managed.stop();
    f.faux.appendResponses([
      (context) => {
        assert.equal(declaredTools(context).has("codemode"), false);
        assert.equal(declaredTools(context).has("read"), true);
        return fauxAssistantMessage("Codemode disabled on resume.");
      },
    ]);
    managed = await f.runtime.start({ ...f.options, manager: SessionManager.open(f.options.manager.getSessionFile()!), context: { ...f.options.context, codemode: "off" } });
    assert.equal(managed.session.getActiveToolNames().includes("codemode"), false);
    await managed.prompt("Continue after disabling codemode.");
    assert.equal(managed.session.getLastAssistantText(), "Codemode disabled on resume.");
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("keeps partial output but does not commit store writes when a script fails", async () => {
  const f = await fixture("on");
  let managed;
  try {
    f.faux.setResponses([
      call('store("failed",1); text("partial evidence"); throw new Error("expected script failure");', "failed-script"),
      (context) => {
        const message = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "failed-script");
        assert.ok(message && message.role === "toolResult");
        assert.equal(message.isError, true);
        assert.match(JSON.stringify(message.content), /partial evidence/);
        assert.match(JSON.stringify(message.content), /expected script failure/);
        return call('return {failedValue:load("failed") ?? null};', "after-failure");
      },
      (context) => {
        const message = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "after-failure");
        assert.ok(message && message.role === "toolResult");
        assert.match(JSON.stringify(message.content), /null/);
        return fauxAssistantMessage("Failed writes were discarded.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Run a script and recover from its failure.");
    assert.equal(managed.session.getLastAssistantText(), "Failed writes were discarded.");
    assert.equal(
      f.options.manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "codemode-store"),
      false,
    );
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("Codemode images and truncated output are archived in the Issue root before the result is persisted", async () => {
  const f = await fixture("on");
  let managed;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
  try {
    f.faux.setResponses([
      call(`image({type:'image',data:${JSON.stringify(png)},mimeType:'image/png'});console.log('x'.repeat(50000));`),
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "script");
        assert.ok(result && result.role === "toolResult");
        assert.equal(result.isError, false);
        assert.match(JSON.stringify(result.content), /codemode-[0-9a-f-]+\.png/);
        assert.doesNotMatch(JSON.stringify(result.content), /pi-codemode-[0-9a-f]{16}/);
        return fauxAssistantMessage("Files archived.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Generate an image and a large text result.");
    const files = (await readdir(f.root)).filter((name) => name.startsWith("codemode-"));
    assert.equal(files.filter((name) => name.endsWith(".png")).length, 1, JSON.stringify(f.events.filter((event) => event.type === "tool_execution_end")).slice(0, 1800));
    assert.equal(files.filter((name) => name.endsWith(".txt")).length, 1);
    assert.deepEqual(
      await readFile(
        path.join(
          f.root,
          files.find((name) => name.endsWith(".png"))!,
        ),
      ),
      Buffer.from(png, "base64"),
    );
    assert.match(
      await readFile(
        path.join(
          f.root,
          files.find((name) => name.endsWith(".txt"))!,
        ),
        "utf8",
      ),
      /x{50000}/,
    );
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("cancels nested evidence requests and permits another script after abort", { timeout: 15_000 }, async () => {
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  let disconnected!: () => void;
  const closed = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  const server = createServer((_request, response) => {
    started();
    response.once("close", disconnected);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const f = await fixture("on");
  let managed;
  f.options.workspaceTool = evidenceTool(`http://127.0.0.1:${address.port}`);
  try {
    f.faux.setResponses([call("return await tools.evidence_read({});"), call("return {resumed:true};", "after-abort"), fauxAssistantMessage("Resumed after cancellation.")]);
    managed = await f.runtime.start(f.options);
    const pending = managed.prompt("Read the evidence.");
    await began;
    await managed.session.abort();
    await pending;
    await closed;
    await managed.prompt("Continue with another script.");
    assert.equal(managed.session.getLastAssistantText(), "Resumed after cancellation.");
  } finally {
    await managed?.stop();
    await f.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
