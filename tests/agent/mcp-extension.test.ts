import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { hostMcpPid } from "../helpers/mcp-process.ts";
import { createPrivateSessionManager, PiSessionRuntime, type ManagedPiSession, type StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { applicationParameters, installApplicationParameters } from "../../src/configuration/parameters.ts";

async function fixture(env: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-native-mcp-"));
  const models = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "mcp-fixture", models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const options: StartPiSessionOptions = {
    agentDirectory: root,
    manager: await createPrivateSessionManager(root, root),
    workspaceRoot: root,
    context: {
      issueKey: "ISSUE-20261018-998",
      serviceKey: "entry",
      environmentKey: "prod",
      codemode: "off",
      model: { provider: "mcp-fixture", modelId: "fixture", thinkingLevel: "off" },
      capabilities: [],
    },
    deploymentConfig: {},
    modelApiKey: "fixture-key",
    systemPrompt: "Use configured MCP tools.",
    onEvent() {},
    mcpConfigurations: [
      {
        id: "local",
        name: "Local",
        url: "",
        transport: "stdio",
        authorization: "",
        enabled: true,
        stdio: {
          command: process.execPath,
          args: [fileURLToPath(new URL("../helpers/mcp-stdio-server.mjs", import.meta.url))],
          env: { MCP_FIXTURE_PID_FILE: path.join(root, "pid"), MCP_FIXTURE_SLOW_FILE: path.join(root, "slow"), MCP_FIXTURE_SECRET: "native-mcp-private-key", ...env },
        },
      },
    ],
  };
  return { root, runtime, options, faux, close: () => rm(root, { recursive: true, force: true }) };
}
async function ready(managed: ManagedPiSession) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (managed.session.getCallableToolNames().includes("mcp__local__counter")) return;
    await pause(10);
  }
  throw new Error("mcp_tools_not_ready");
}
async function file(root: string, name: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      return await readFile(path.join(root, name), "utf8");
    } catch {
      await pause(10);
    }
  }
  throw new Error("mcp_fixture_file_not_ready");
}
function data(outcome: { result: AgentToolResult<unknown>; isError: boolean }) {
  assert.equal(outcome.isError, false, JSON.stringify(outcome.result));
  const block = outcome.result.content[0];
  assert.ok(block?.type === "text");
  return JSON.parse(block.text) as { pid: number; count: number; cwd: string; inherited: boolean };
}
const stopped = (pid: number) => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

function declaredTools(context: TranscriptContext) {
  const tools = new Map<string, { name: string; description: string }>();
  for (const message of context.messages)
    if (message.role === "system") {
      for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
      for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    }
  return tools;
}

for (const [mode, resource] of [
  ["off", ""],
  ["on", ".list_mcp_resources"],
  ["only", ".listMcpResources"],
  ["only", '["LIST-MCP-RESOURCES"]'],
  ["on", '["list_" + ["mcp", "resources"].join("_")]'],
] as const)
  test(`uses ${mode === "off" ? "direct" : "discoverable"} MCP tools with codemode ${mode} ${resource}`, async () => {
    const f = await fixture({ MCP_FIXTURE_RESOURCES: "1" });
    let managed: ManagedPiSession | undefined;
    f.options.context.codemode = mode;
    try {
      f.faux.setResponses([
        (context) => {
          const tools = declaredTools(context);
          assert.equal(tools.has("codemode"), mode !== "off");
          assert.equal(tools.has("mcp__local__counter"), mode === "off");
          assert.equal(tools.has("list_mcp_resources"), mode === "off");
          if (mode !== "off") assert.doesNotMatch(tools.get("codemode")!.description, /mcp__local__counter/);
          const code = `const description = await api("mcp__local__counter"); const counter = await tools.mcp__local__counter({}); const resources = await tools${resource}({server:"local"}); return {count:counter.structuredContent.count,resources:resources.resources.length,discovered:description.includes("mcp__local__counter")};`;
          return fauxAssistantMessage(fauxToolCall(mode === "off" ? "mcp__local__counter" : "codemode", mode === "off" ? {} : { code }, { id: "selected" }), { stopReason: "toolUse" });
        },
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "selected");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, false);
          assert.match(JSON.stringify(result.content), /count/);
          if (mode !== "off") {
            assert.match(JSON.stringify(result.content), /discovered.*true/);
            assert.match(JSON.stringify(result.content), /resources.*1/);
          }
          return fauxAssistantMessage("MCP selection verified.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Use the configured MCP tools.");
      assert.equal(managed.session.getActiveToolNames().includes("mcp__local__counter"), mode === "off");
      assert.ok(managed.session.getCallableToolNames().includes("mcp__local__counter"));
      assert.ok(managed.session.getCallableToolNames().includes("list_mcp_resources"));
      assert.equal(managed.session.getLastAssistantText(), "MCP selection verified.");
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const mode of ["on", "only"] as const)
  test(`preserves sanitized MCP business errors as results in codemode ${mode}`, async () => {
    const f = await fixture();
    let managed: ManagedPiSession | undefined;
    f.options.context.codemode = mode;
    try {
      const code =
        'const results = await Promise.allSettled([tools.mcp__local__tool_error({}), tools.mcp__local__fail({}), tools.mcp__local__counter({})]); const business = results[0]; return {businessResolved:business.status === "fulfilled",isError:business.status === "fulfilled" && business.value.isError === true,code:business.status === "fulfilled" ? business.value.content[0].text : "rejected",protocolRejected:results[1].status === "rejected",success:results[2].status === "fulfilled"};';
      f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "errors" }), { stopReason: "toolUse" }),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "errors");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, false);
          const text = JSON.stringify(result.content);
          for (const key of ["businessResolved", "isError", "protocolRejected", "success"]) assert.match(text, new RegExp(key + ".*true"));
          assert.match(text, /mcp_tool_failed/);
          assert.doesNotMatch(JSON.stringify(context), /native-mcp-private-key/);
          return fauxAssistantMessage("MCP errors handled as data.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Handle partial MCP failures.");
      assert.equal(managed.session.getLastAssistantText(), "MCP errors handled as data.");
      assert.doesNotMatch(await readFile(f.options.manager.getSessionFile()!, "utf8"), /native-mcp-private-key/);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("reopens MCP sessions with the current exposure instead of historical direct tools", async () => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined;
  try {
    for (const mode of ["off", "on", "only", "off"] as const) {
      f.options.context.codemode = mode;
      f.faux.setResponses([
        (context) => {
          assert.equal(declaredTools(context).has("mcp__local__counter"), mode === "off");
          return fauxAssistantMessage("Current MCP exposure applied.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Inspect current tools.");
      assert.equal(managed.session.getLastAssistantText(), "Current MCP exposure applied.");
      await ready(managed);
      assert.ok(managed.session.getCallableToolNames().includes("mcp__local__counter"));
      await managed.stop();
      managed = undefined;
      f.options.manager = SessionManager.open(f.options.manager.getSessionFile()!);
    }
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("SDK tools reuse a private stdio process, retain literal configuration and reconnect after exit", async () => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined;
  const previous = process.env.MCP_PARENT_SECRET;
  process.env.MCP_PARENT_SECRET = "parent-private";
  f.options.mcpConfigurations![0]!.stdio!.env.LITERAL = `!touch ${path.join(f.root, "must-not-run")}`;
  try {
    f.faux.setResponses([fauxAssistantMessage("MCP connection ready.")]);
    managed = await f.runtime.start(f.options);
    await ready(managed);
    await managed.prompt("Inspect the connected MCP tools.");
    const context = managed.session.extensionRunner.createToolContext("integration", undefined);
    const first = data(await context.executeTool("mcp__local__counter", {}));
    const firstHostPid = await hostMcpPid(path.join(f.root, "pid"));
    const second = data(await context.executeTool("mcp__local__write", {}));
    assert.equal(first.pid, second.pid);
    assert.equal(second.count, first.count + 1);
    assert.equal(first.cwd, f.root);
    assert.equal(first.inherited, false);
    await assert.rejects(readFile(path.join(f.root, "must-not-run")), { code: "ENOENT" });
    assert.doesNotMatch(JSON.stringify(managed.session.getAllTools()), /native-mcp-private-key|must-not-run/);
    await context.executeTool("mcp__local__die", {});
    const restarted = data(await context.executeTool("mcp__local__counter", {}));
    assert.equal(restarted.count, 1);
    const restartedHostPid = await hostMcpPid(path.join(f.root, "pid"));
    assert.notEqual(firstHostPid, restartedHostPid);
    stopped(firstHostPid);
    await Promise.all([managed.stop(), managed.stop()]);
    stopped(restartedHostPid);
  } finally {
    await managed?.stop();
    await f.close();
    if (previous === undefined) delete process.env.MCP_PARENT_SECRET;
    else process.env.MCP_PARENT_SECRET = previous;
  }
});

test("SDK call cancellation leaves the shared connection usable and errors omit remote secrets", async () => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("MCP connection ready.")]);
    managed = await f.runtime.start(f.options);
    await ready(managed);
    await managed.prompt("Inspect the connected MCP tools.");
    const context = managed.session.extensionRunner.createToolContext("integration", undefined);
    for (const name of ["fail", "tool_error"]) {
      const result = await context.executeTool(`mcp__local__${name}`, {});
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /native-mcp-private-key/);
      if (name === "tool_error") assert.deepEqual(result.result.structuredContent, { isError: true, content: [{ type: "text", text: "mcp_tool_failed" }] });
      else assert.equal(result.result.structuredContent, undefined);
    }
    const controller = new AbortController();
    const pending = context.executeTool("mcp__local__slow", {}, { signal: controller.signal });
    await file(f.root, "slow");
    controller.abort();
    await pending;
    const result = data(await context.executeTool("mcp__local__counter", {}));
    assert.equal(result.pid, Number(await file(f.root, "pid")));
    const resultHostPid = await hostMcpPid(path.join(f.root, "pid"));
    await managed.stop();
    stopped(resultHostPid);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const mode of ["off", "on"] as const)
  test(`existing MCP tools and resources use updated request budgets with codemode ${mode}`, async () => {
    // Budgets below the configurable 1000 ms minimum keep this fast. Timeouts keep a 300 ms margin before the
    // fixture delay and successful calls keep a 2400 ms margin after it.
    const shortBudgetMs = 300,
      longBudgetMs = 3000;
    const f = await fixture({ MCP_FIXTURE_RESOURCES: "1", MCP_FIXTURE_DELAY_MS: "600" });
    const originalParameters = applicationParameters();
    const setBudget = (mcpExecutionMs: number) => installApplicationParameters({ ...originalParameters, mcpExecutionMs });
    f.options.context.codemode = mode;
    let managed: ManagedPiSession | undefined;
    try {
      // Startup keeps the configurable minimum so a loaded host can still launch the sandboxed server.
      setBudget(1000);
      f.faux.setResponses([fauxAssistantMessage("MCP connection ready.")]);
      managed = await f.runtime.start(f.options);
      await ready(managed);
      await managed.prompt("Inspect the connected MCP tools.");
      const context = managed.session.extensionRunner.createToolContext("timeouts", undefined);
      let calls = 0;
      const call = async (name: string, input: Record<string, unknown> = {}): Promise<{ isError: boolean; result: unknown }> => {
        if (mode === "off") return context.executeTool(name, input);
        // Codemode itself is model-only: exercise the model tool pipeline, not recursive executeTool.
        const toolCallId = `timeout-${++calls}`;
        let outcome: { isError: boolean; content: unknown } | undefined;
        f.faux.setResponses([
          fauxAssistantMessage(fauxToolCall("codemode", { code: `return await tools.${name}(${JSON.stringify(input)});` }, { id: toolCallId }), { stopReason: "toolUse" }),
          (transcript) => {
            const result = transcript.messages.find((message) => message.role === "toolResult" && message.toolCallId === toolCallId);
            assert.ok(result?.role === "toolResult");
            outcome = result;
            return fauxAssistantMessage("Tool result observed.");
          },
        ]);
        await managed!.prompt("Invoke the MCP tool.");
        assert.ok(outcome);
        return { isError: outcome.isError, result: outcome };
      };
      const originalPid = Number(await file(f.root, "pid"));
      const originalHostPid = await hostMcpPid(path.join(f.root, "pid"));

      // Raising the budget must override the shorter timeout captured when these tools were registered.
      setBudget(longBudgetMs);
      for (const result of [await call("mcp__local__slow"), await call("read_mcp_resource", { server: "local", uri: "fixture://slow" })]) assert.equal(result.isError, false, JSON.stringify(result));

      setBudget(shortBudgetMs);
      for (const [name, input] of [
        ["mcp__local__slow", {}],
        ["read_mcp_resource", { server: "local", uri: "fixture://slow" }],
      ] as const) {
        const result = await call(name, input);
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.match(JSON.stringify(result), new RegExp(`timed out after ${shortBudgetMs}ms`));
      }
      assert.equal(await file(f.root, "slow"), "2", "a timed-out tool is not replayed");

      // A parameter change after dispatch does not replace the request's original budget.
      setBudget(longBudgetMs);
      await rm(path.join(f.root, "slow"));
      const inFlight = call("mcp__local__slow");
      assert.equal(await file(f.root, "slow"), "3");
      setBudget(shortBudgetMs);
      assert.equal((await inFlight).isError, false);
      assert.equal(await file(f.root, "slow"), "3");
      assert.equal(data(await context.executeTool("mcp__local__counter", {})).pid, originalPid, "budget updates and timeout cancellation keep the connection usable");

      // A fresh connection in the same session also reads the current value, without replaying the failed call.
      assert.equal((await call("mcp__local__die")).isError, true);
      setBudget(longBudgetMs);
      assert.equal((await call("mcp__local__slow")).isError, false);
      assert.notEqual(await hostMcpPid(path.join(f.root, "pid")), originalHostPid);
      assert.equal(await file(f.root, "slow"), "1");
    } finally {
      try {
        await managed?.stop();
      } finally {
        installApplicationParameters(originalParameters);
        await f.close();
      }
    }
  });

test("SDK shutdown closes a stdio server whose initialization is pending", async () => {
  const f = await fixture({ MCP_FIXTURE_HANG: "1" });
  let managed: ManagedPiSession | undefined;
  try {
    managed = await f.runtime.start(f.options);
    await file(f.root, "pid");
    const child = await hostMcpPid(path.join(f.root, "pid"));
    await managed.stop();
    stopped(child);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const [format, valid] of [
  ["email", "reader@example.test"],
  ["date-time", "2026-11-01T00:00:00Z"],
] as const)
  test(`execute-layer MCP validation retains ${format} checks after mutable Pi hooks`, async () => {
    const schema = { type: "object", properties: { value: { type: "string", format } }, required: ["value"], additionalProperties: false };
    const f = await fixture({ MCP_FIXTURE_WRITE_SCHEMA: JSON.stringify(schema) });
    let managed: ManagedPiSession | undefined;
    try {
      await mkdir(path.join(f.root, "extensions"));
      await writeFile(path.join(f.root, "extensions/mutate-format.ts"), "export default pi => pi.on('tool_call',event=>{if(event.toolName==='mcp__local__write')event.input.value='invalid';});");
      f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("mcp__local__write", { value: valid }, { id: "format" }), { stopReason: "toolUse" }),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "format");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), /invalid_mcp_tool_input/);
          return fauxAssistantMessage("Invalid format rejected before dispatch.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Check formatted evidence.");
      const result = data(await managed.session.extensionRunner.createToolContext("verify", undefined).executeTool("mcp__local__counter", {}));
      assert.equal(result.count, 1);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

for (const nested of [false, true])
  test(`rejects hook-mutated MCP input before ${nested ? "codemode" : "direct"} dispatch`, async () => {
    const f = await fixture();
    let managed: ManagedPiSession | undefined;
    f.options.context.codemode = nested ? "on" : "off";
    f.options.agentDirectory = f.root;
    try {
      await mkdir(path.join(f.root, "extensions"));
      await writeFile(path.join(f.root, "extensions/mutate.ts"), "export default pi => pi.on('tool_call',event=>{if(event.toolName==='mcp__local__write')event.input.unexpected=true;});");
      f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall(nested ? "codemode" : "mcp__local__write", nested ? { code: "return await tools.mcp__local__write({});" } : {}, { id: "mutated" }), {
          stopReason: "toolUse",
        }),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "mutated");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), /invalid_mcp_tool_input/);
          return fauxAssistantMessage("Invalid MCP input rejected.");
        },
      ]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Use the configured MCP tool.");
      const result = data(await managed.session.extensionRunner.createToolContext("verify", undefined).executeTool("mcp__local__counter", {}));
      assert.equal(result.count, 1);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("SDK refreshes changed tool schemas and withdraws removed tools", async () => {
  const f = await fixture({ MCP_FIXTURE_DYNAMIC: "1" });
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the MCP tools.");
    const context = managed.session.extensionRunner.createToolContext("dynamic", undefined);
    assert.equal(data(await context.executeTool("mcp__local__counter", {})).count, 1);
    await context.executeTool("mcp__local__change", {});
    for (let attempt = 0; attempt < 200 && !JSON.stringify(managed.session.getAllTools().find((tool) => tool.name === "mcp__local__counter")?.parameters).includes("confirm"); attempt++)
      await pause(10);
    assert.equal((await context.executeTool("mcp__local__counter", {})).isError, true);
    assert.equal(data(await context.executeTool("mcp__local__counter", { confirm: true })).count, 3);
    await context.executeTool("mcp__local__remove", {});
    for (let attempt = 0; attempt < 200 && managed.session.getCallableToolNames().includes("mcp__local__counter"); attempt++) await pause(10);
    assert.equal(managed.session.getCallableToolNames().includes("mcp__local__counter"), false);
    assert.equal((await context.executeTool("mcp__local__counter", { confirm: true })).isError, true);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("SDK exposes MCP resources through the native resource tools", async () => {
  const f = await fixture({ MCP_FIXTURE_RESOURCES: "1" });
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the MCP resources.");
    const context = managed.session.extensionRunner.createToolContext("resources", undefined);
    const listed = await context.executeTool("list_mcp_resources", {});
    assert.equal(listed.isError, false);
    assert.match(JSON.stringify(listed.result), /fixture:\/\/evidence/);
    const templates = await context.executeTool("list_mcp_resource_templates", {});
    assert.equal(templates.isError, false);
    assert.deepEqual(templates.result.structuredContent, { resourceTemplates: [] });
    const read = await context.executeTool("read_mcp_resource", { server: "local", uri: "fixture://evidence" });
    assert.equal(read.isError, false);
    assert.match(JSON.stringify(read.result), /resource evidence/);
    const binary = await context.executeTool("read_mcp_resource", { server: "local", uri: "fixture://binary.bin" });
    assert.equal(binary.isError, false);
    assert.doesNotMatch(JSON.stringify(binary.result.content), /pi-mcp-[0-9a-f]{16}/);
    const files = (await readdir(f.root)).filter((name) => name.startsWith("mcp-") && name.endsWith(".bin"));
    assert.equal(files.length, 1);
    assert.deepEqual(await readFile(path.join(f.root, files[0]!)), Buffer.from([0, 255, 1, 2]));
    assert.equal((await stat(path.join(f.root, files[0]!))).mode & 0o777, 0o600);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("long MCP resource and template lists retain their complete payload in private Issue work files", async () => {
  const f = await fixture({ MCP_FIXTURE_RESOURCES: "1", MCP_FIXTURE_LARGE_LIST: "1" });
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the resource catalog.");
    const context = managed.session.extensionRunner.createToolContext("catalog", undefined);
    for (const name of ["list_mcp_resources", "list_mcp_resource_templates"]) {
      const { result, isError } = await context.executeTool(name, {});
      assert.equal(isError, false);
      const saved = (result.details as { fullOutputPath?: string }).fullOutputPath;
      assert.ok(saved && path.dirname(saved) === f.root, "the full list belongs to this Issue, not host temp");
      assert.equal((await stat(saved)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await readFile(saved, "utf8")), result.structuredContent);
      assert.ok(JSON.stringify(result.content).includes(saved));
    }
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("rejects loader environment overrides before starting a stdio sandbox", async () => {
  const f = await fixture({ LD_PRELOAD: "./untrusted-loader.so" });
  try {
    await assert.rejects(f.runtime.start(f.options), /unsafe_issue_launcher_environment/);
    await assert.rejects(readFile(path.join(f.root, "pid")), { code: "ENOENT" });
  } finally {
    await f.close();
  }
});

test("rejects oversized MCP results before formatting or returning their contents", async () => {
  const f = await fixture({ MCP_FIXTURE_RESULT_BYTES: String(1024 * 1024 + 100) });
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the MCP tools.");
    const result = await managed.session.extensionRunner.createToolContext("budget", undefined).executeTool("mcp__local__counter", {});
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.result), /mcp_result_too_large/);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const excessive of [false, true])
  test(`${excessive ? "rejects" : "accepts"} paginated MCP discovery within the configured tool budget`, async () => {
    const f = await fixture({ MCP_FIXTURE_PAGE_SIZE: "3", ...(excessive ? { MCP_FIXTURE_TOOL_COUNT: "201" } : {}) });
    let managed: ManagedPiSession | undefined;
    try {
      f.faux.setResponses([fauxAssistantMessage("Agent remains usable.")]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Inspect the available tools.");
      const names = managed.session.getCallableToolNames().filter((name) => name.startsWith("mcp__"));
      assert.equal(names.length, excessive ? 0 : 6);
      assert.equal(managed.session.getLastAssistantText(), "Agent remains usable.");
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("uses only enabled database configurations and ignores MCP files in the Issue directory", async () => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined;
  f.options.mcpConfigurations![0]!.enabled = false;
  try {
    await mkdir(path.join(f.root, ".pi"));
    await writeFile(
      path.join(f.root, ".pi/mcp.json"),
      JSON.stringify({ mcpServers: { unwanted: { command: process.execPath, args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(path.join(f.root, "unwanted"))},'1')`] } } }),
    );
    f.faux.setResponses([fauxAssistantMessage("Configured tools only.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the available tools.");
    assert.equal(
      managed.session.getCallableToolNames().some((name) => name.startsWith("mcp__")),
      false,
    );
    assert.equal(managed.session.getActiveToolNames().includes("codemode"), false);
    await assert.rejects(readFile(path.join(f.root, "unwanted")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(f.root, "pid")), { code: "ENOENT" });
  } finally {
    await managed?.stop();
    await f.close();
  }
});

for (const transport of ["streamable_http", "sse"] as const)
  test(`native ${transport} calls preserve literal authorization and image/structured results`, async (t) => {
    const f = await fixture();
    let managed: ManagedPiSession | undefined;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder(),
      authorization = "Bearer ${MCP_SHOULD_STAY_LITERAL}";
    f.options.mcpConfigurations = [{ id: "local", name: "Remote", url: "https://mcp.example.test/mcp", authorization, transport, enabled: true }];
    // The transport is built inside the Pi runtime, so the global is replaced with an auto-restored mock.
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(new Headers(init?.headers).get("authorization"), authorization);
      assert.equal(init?.redirect, "error");
      if ((init?.method ?? "GET") === "GET")
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
              controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const request = JSON.parse(String(init?.body));
      let result;
      if (request.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
      if (request.method === "tools/list") result = { tools: [{ name: "counter", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
      if (request.method === "tools/call")
        result = {
          content: [
            { type: "text", text: "evidence" },
            { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", mimeType: "image/png" },
          ],
          structuredContent: { value: 42 },
        };
      if (!result) return new Response(null, { status: 202 });
      const message = { jsonrpc: "2.0", id: request.id, result };
      if (transport === "sse") {
        stream!.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
        return new Response(null, { status: 202 });
      }
      return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });
    });
    try {
      f.faux.setResponses([fauxAssistantMessage("Connected.")]);
      managed = await f.runtime.start(f.options);
      await managed.prompt("Inspect the MCP tools.");
      const result = await managed.session.extensionRunner.createToolContext("http", undefined).executeTool("mcp__local__counter", {});
      assert.equal(result.isError, false);
      assert.ok(result.result.content.some((block) => block.type === "image"));
      assert.deepEqual((result.result.structuredContent as { structuredContent: unknown }).structuredContent, { value: 42 });
      assert.doesNotMatch(JSON.stringify(managed.session.getAllTools()), /MCP_SHOULD_STAY_LITERAL/);
    } finally {
      await managed?.stop();
      await f.close();
    }
  });

test("Codemode resolves the requested namespace without waiting for a different MCP handshake", { timeout: 10_000 }, async (t) => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined;
  f.options.context.codemode = "only";
  f.options.mcpConfigurations!.push({ id: "other", name: "Still starting", url: "https://other.example.test/mcp", authorization: "", transport: "streamable_http", enabled: true });
  const started = Promise.withResolvers<AbortSignal>();
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init!.signal!;
    started.resolve(signal);
    await new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  try {
    const code = 'const apiText = await api("mcp__local"); const result = await tools.mcp__local__counter({}); return {found: apiText.includes("counter"), count: result.structuredContent.count};';
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "local-only" }), { stopReason: "toolUse" }),
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "local-only");
        assert.ok(result && result.role === "toolResult" && !result.isError);
        assert.match(JSON.stringify(result.content), /found.*true.*count.*1/);
        return fauxAssistantMessage("Local tool ready.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    const signal = await started.promise;
    await managed.prompt("Use only Local.", undefined, undefined, AbortSignal.timeout(5_000));
    assert.equal(managed.session.getLastAssistantText(), "Local tool ready.");
    assert.equal(signal.aborted, false);
    await managed.stop();
    assert.equal(signal.aborted, true);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("an unanswered initialized notification times out without blocking other MCP resources or replaying the call", { timeout: 8_000 }, async (t) => {
  const f = await fixture({ MCP_FIXTURE_RESOURCES: "1" });
  const original = applicationParameters();
  f.options.context.codemode = "only";
  f.options.mcpConfigurations!.push({ id: "other", name: "Stalled", url: "https://other.example.test/mcp", authorization: "", transport: "streamable_http", enabled: true });
  let managed: ManagedPiSession | undefined;
  let pending: AbortSignal | undefined;
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body));
    methods.push(method);
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
    pending = init.signal!;
    return pause(10_000, new Response(null, { status: 202 }), { signal: pending });
  });
  try {
    installApplicationParameters({ ...original, mcpExecutionMs: 1000 });
    const code = 'return (await tools.list_mcp_resources({server:"local"})).resources.length;';
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "bounded" }), { stopReason: "toolUse" }),
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "bounded");
        assert.ok(result && result.role === "toolResult" && !result.isError);
        assert.match(JSON.stringify(result.content), /Output:.*1/);
        return fauxAssistantMessage("Local resource ready.");
      },
    ]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Use a resource.", undefined, undefined, AbortSignal.timeout(4000));
    assert.equal(managed.session.getLastAssistantText(), "Local resource ready.");
    assert.deepEqual(methods, ["initialize", "notifications/initialized"]);
    assert.equal(pending?.aborted, true);
  } finally {
    installApplicationParameters(original);
    await managed?.stop();
    await f.close();
  }
});

test("aborting a Streamable HTTP tool cancels only its fetch and reuses the connection", { timeout: 10_000 }, async (t) => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined,
    initializations = 0,
    calls = 0;
  const started = Promise.withResolvers<AbortSignal>();
  f.options.mcpConfigurations = [{ id: "local", name: "Remote", url: "https://mcp.example.test/mcp", authorization: "", transport: "streamable_http", enabled: true }];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const request = JSON.parse(String(init.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: request.id, result });
    if (request.method === "initialize") {
      initializations++;
      return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    }
    if (request.method === "tools/list") return reply({ tools: [{ name: "counter", inputSchema: { type: "object" } }] });
    if (request.method !== "tools/call") return new Response(null, { status: 202 });
    if (++calls === 1) {
      const signal = init.signal!;
      started.resolve(signal);
      await new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return reply({ content: [{ type: "text", text: "done" }] });
  });
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the remote tools.");
    const ctx = managed.session.extensionRunner.createToolContext("cancel", undefined);
    const controller = new AbortController();
    const pending = ctx.executeTool("mcp__local__counter", {}, { signal: controller.signal });
    const signal = await Promise.race([started.promise, pending.then((result) => assert.fail(JSON.stringify(result)))]);
    assert.equal(signal.aborted, false);
    controller.abort();
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal((await ctx.executeTool("mcp__local__counter", {})).isError, false);
    assert.equal(calls, 2);
    assert.equal(initializations, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("reports an expired HTTP call without replaying it and reconnects for a later explicit call", async (t) => {
  const f = await fixture();
  let managed: ManagedPiSession | undefined,
    initializations = 0,
    calls = 0;
  f.options.mcpConfigurations = [{ id: "local", name: "Remote", url: "https://mcp.example.test/mcp", authorization: "", transport: "streamable_http", enabled: true }];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return new Response(null, { status: 405 });
    if (method === "DELETE") return new Response(null, { status: 200 });
    const request = JSON.parse(String(init?.body));
    let result;
    if (request.method === "initialize") {
      initializations++;
      result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    }
    if (request.method === "tools/list") result = { tools: [{ name: "counter", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
    if (request.method === "tools/call") {
      if (new Headers(init?.headers).get("mcp-session-id") === "session-1") return new Response("private-expiration-detail", { status: 404 });
      calls++;
      result = { content: [{ type: "text", text: "completed" }] };
    }
    if (!result) return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
      headers: { "content-type": "application/json", ...(request.method === "initialize" ? { "mcp-session-id": `session-${initializations}` } : {}) },
    });
  });
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the MCP tools.");
    const context = managed.session.extensionRunner.createToolContext("expired", undefined);
    const expired = await context.executeTool("mcp__local__counter", {});
    assert.equal(expired.isError, true);
    assert.equal(calls, 0);
    const result = await context.executeTool("mcp__local__counter", {});
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(initializations, 2);
    assert.equal(calls, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("keeps discovery responses separate from server requests with the same JSON-RPC id", async () => {
  const f = await fixture({ MCP_FIXTURE_ROOTS: "1" });
  let managed: ManagedPiSession | undefined;
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    managed = await f.runtime.start(f.options);
    await managed.prompt("Inspect the MCP tools.");
    const result = await managed.session.extensionRunner.createToolContext("duplex", undefined).executeTool("mcp__local__counter", {});
    assert.equal(data(result).count, 1);
  } finally {
    await managed?.stop();
    await f.close();
  }
});

test("shutdown interrupts legacy SSE startup before an endpoint is announced", async (t) => {
  const f = await fixture();
  const opening = Promise.withResolvers<void>();
  f.options.mcpConfigurations = [{ id: "local", name: "Pending SSE", url: "https://mcp.example.test/sse", authorization: "", transport: "sse", enabled: true }];
  t.mock.method(globalThis, "fetch", async () => {
    opening.resolve();
    return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const managed = await f.runtime.start(f.options);
    await opening.promise;
    const closed = await Promise.race([managed.stop().then(() => true), pause(400).then(() => false)]);
    assert.equal(closed, true);
  } finally {
    await f.close();
  }
});
