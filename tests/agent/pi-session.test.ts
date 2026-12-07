import { DmsQueryRound } from "../../src/capabilities/dms.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { AgentSession, type ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

import { sessionToolAllowlist, type AgentSessionContext } from "../../src/agent/context.ts";
import { AgentResponseWatchdog, createPrivateSessionManager, gitIdentityEnvironment, PiSessionRuntime, type KeyedModelRuntimeFactory } from "../../src/agent/pi-session.ts";
import { hostMcpPid } from "../helpers/mcp-process.ts";
import { IssueWorkFileStore } from "../../src/workspace/work-files.ts";
import type { PiModelRuntime } from "../../src/agent/model-runtime.ts";
import { errorChain } from "../../src/diagnostics.ts";
import { applicationParameters, installApplicationParameters } from "../../src/configuration/parameters.ts";

test("creates a private Pi session file before the first Agent prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-session-"));
  try {
    const workspace = join(root, "workspace");
    const sessionDirectory = join(root, "sessions");
    await mkdir(workspace);
    await mkdir(sessionDirectory, { mode: 0o700 });

    const manager = await createPrivateSessionManager(workspace, sessionDirectory);
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile);
    assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);

    const [header] = (await readFile(sessionFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(header.type, "session");
    assert.equal(header.id, manager.getSessionId());

    manager.appendCustomEntry("issue-pilot-user", { message: "hello" });
    const reopened = SessionManager.open(sessionFile, sessionDirectory, workspace);
    assert.deepEqual(
      reopened.getEntries().map((entry) => entry.type),
      ["custom"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function localMcp(root: string) {
  return [
    {
      id: "local",
      name: "Local",
      url: "",
      authorization: "",
      transport: "stdio" as const,
      enabled: true,
      stdio: { command: process.execPath, args: [fileURLToPath(new URL("../helpers/mcp-stdio-server.mjs", import.meta.url))], env: { MCP_FIXTURE_PID_FILE: join(root, "pid") } },
    },
  ];
}

async function waitForMcp(managed: Awaited<ReturnType<PiSessionRuntime["start"]>>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const tools = managed.session.getAllTools().filter((tool) => tool.name.startsWith("mcp__"));
    if (tools.length) return tools;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("mcp_tools_not_ready");
}

function context(options: { writable: boolean; capability?: "dms" }): AgentSessionContext {
  return {
    issueKey: "ISSUE-20260808-001",
    serviceKey: "orders",
    environmentKey: options.writable ? "dev" : "prod",
    model: { provider: "test-provider", modelId: "test-model", thinkingLevel: "medium" },
    capabilities: options.capability ? [options.capability] : [],
    codemode: "off",
    canModifyCode: options.writable,
  };
}

const model: Model<"openai-responses"> = {
  id: "test-model",
  name: "Test Model",
  api: "openai-responses",
  provider: "test-provider",
  baseUrl: "https://example.test/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000,
  maxTokens: 8_000,
};

test("a keyed runtime honors the explicit Agent directory instead of the Operator default", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-explicit-agent-"));
  const agentDirectory = join(root, "agent"),
    otherDirectory = join(root, "other-agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  // The default factory creates the keyed runtime from the explicit directory.
  const runtime = new PiSessionRuntime();
  let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
  try {
    await mkdir(agentDirectory);
    await mkdir(otherDirectory);
    await writeFile(join(otherDirectory, "models.json"), JSON.stringify({ providers: {} }));
    await writeFile(
      join(agentDirectory, "models.json"),
      JSON.stringify({
        providers: {
          [model.provider]: {
            api: model.api,
            baseUrl: model.baseUrl,
            models: [{ id: model.id, name: model.name, reasoning: model.reasoning, input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
          },
        },
      }),
    );
    // Even the default is a temporary directory: a regression must never read the real Operator files.
    process.env.PI_CODING_AGENT_DIR = otherDirectory;
    managed = await runtime.start({
      manager: await createPrivateSessionManager(root, root),
      context: context({ writable: false }),
      deploymentConfig: {},
      workspaceRoot: root,
      agentDirectory,
      modelApiKey: "fixture-selected-key",
      systemPrompt: "Explicit resources.",
      onEvent: () => {},
    });
    assert.equal(managed.session.model?.provider, model.provider);
    assert.equal(managed.session.model?.id, model.id);
    // The managed session must follow SDK transitions throughout its lifetime.
    let streaming = false;
    t.mock.getter(managed.session, "isStreaming", () => streaming);
    assert.equal(managed.streaming, false);
    streaming = true;
    assert.equal(managed.streaming, true);
    streaming = false;
    assert.equal(managed.streaming, false);
    t.mock.restoreAll();
    await managed.stop();
  } finally {
    try {
      await managed?.stop();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  }
});

function modelRuntime(available = true, refreshes?: unknown[]): ModelRuntime {
  return {
    async refresh(options: unknown) {
      refreshes?.push(options);
      return { aborted: false, errors: new Map() };
    },
    getModel() {
      return model;
    },
    getAvailableSnapshot() {
      return available ? [model] : [];
    },
  } as unknown as ModelRuntime;
}

/** A fake keyed-runtime factory: it records each requested key so tests can prove a key always selects the runtime. */
function sharedModelRuntime(runtime: ModelRuntime, requests: Array<{ provider: string; apiKey: string; agentDirectory: string }> = []): KeyedModelRuntimeFactory {
  return (provider, apiKey, agentDirectory): PiModelRuntime => {
    requests.push({ provider, apiKey, agentDirectory });
    return {
      async load() {
        return runtime;
      },
      async close() {},
    };
  };
}

for (const fails of [false, true])
  test(`session shutdown waits for runtime cleanup exactly once (failure=${fails})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-session-stop-"));
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const order: string[] = [];
    const primary = new Error("fixture_session_dispose_failed");
    const cleanup = new Error("fixture_runtime_cleanup_failed");
    let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
    try {
      managed = await new PiSessionRuntime(() => ({
        load: async () => modelRuntime(),
        close: async () => {
          order.push("runtime");
          started.resolve();
          await released.promise;
          if (fails) throw cleanup;
        },
      })).start({
        manager: await createPrivateSessionManager(root, root),
        context: context({ writable: false }),
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        systemPrompt: "",
        onEvent: () => {},
      });
      const dispose = managed.session.dispose.bind(managed.session);
      t.mock.method(managed.session, "dispose", () => {
        order.push("session");
        dispose();
        if (fails) throw primary;
      });
      const first = managed.stop();
      const second = managed.stop();
      const settled = Promise.allSettled([first, second]);
      assert.equal(first, second);
      await started.promise;
      assert.deepEqual(order, ["session", "runtime"]);
      released.resolve();
      for (const result of await settled) {
        if (fails) {
          assert.ok(result.status === "rejected", "shutdown must report both failures");
          assert.ok(errorChain(result.reason).includes(primary));
          assert.ok(errorChain(result.reason).includes(cleanup));
        } else assert.equal(result.status, "fulfilled");
      }
      await managed.stop();
      assert.deepEqual(order, ["session", "runtime"]);
    } finally {
      released.resolve();
      await managed?.stop();
      t.mock.restoreAll();
      await rm(root, { recursive: true, force: true });
    }
  });

test("times out only while waiting for model output", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let timeouts = 0;
  const watchdog = new AgentResponseWatchdog(20, () => {
    timeouts += 1;
  });
  watchdog.start();
  watchdog.observe({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: {} });
  t.mock.timers.tick(30);
  assert.equal(timeouts, 0);
  watchdog.observe({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [] }, isError: false });
  t.mock.timers.tick(19);
  assert.equal(timeouts, 0);
  t.mock.timers.tick(1);
  assert.equal(timeouts, 1);
  // A final answer clears the timer; a turn that continues for pulled input re-arms it before its request.
  watchdog.start();
  watchdog.observe({ type: "message_end", message: { role: "assistant", content: [], api: "openai-responses", provider: "p", model: "m", usage: {} as never, stopReason: "stop", timestamp: 0 } });
  t.mock.timers.tick(30);
  assert.equal(timeouts, 1);
  watchdog.observe({ type: "turn_start" });
  t.mock.timers.tick(20);
  assert.equal(timeouts, 2);
  watchdog.stop();
  assert.throws(() => new AgentResponseWatchdog(0, () => undefined), /invalid_model_response_idle_timeout/);
});

test("the compaction deadline is absolute and only a live prompt can arm it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: string[] = [];
  const watchdog = new AgentResponseWatchdog(20, (code) => errors.push(code), 100);
  const start = { type: "compaction_start", reason: "threshold" } as const;
  const end = { type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false } as const;
  watchdog.start();
  watchdog.observe({ type: "agent_end", messages: [], willRetry: false }); // Pi can compact after its low-level loop ends.
  watchdog.observe(start);
  t.mock.timers.tick(99);
  watchdog.observe({ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" });
  watchdog.observe(start); // A repeat is not a new budget.
  t.mock.timers.tick(1);
  assert.deepEqual([...errors], ["model_compaction_timeout"]);
  watchdog.observe(end); // A late event after timeout must not rearm.
  t.mock.timers.tick(200);
  assert.equal(errors.length, 1);

  watchdog.start();
  watchdog.observe(start);
  t.mock.timers.tick(90);
  watchdog.observe(end);
  t.mock.timers.tick(19); // Old compaction deadline passed; fresh response wait is still live.
  assert.equal(errors.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual([...errors], ["model_compaction_timeout", "model_response_idle_timeout"]);
  watchdog.start();
  watchdog.observe(start);
  watchdog.stop();
  watchdog.observe(end);
  t.mock.timers.tick(200);
  assert.equal(errors.length, 2);
});

test("a live watchdog captures the saved timeout once per compaction, not once per session or retry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = applicationParameters();
  t.after(() => installApplicationParameters(original));
  const errors: string[] = [];
  const watchdog = new AgentResponseWatchdog(20, (code) => errors.push(code));
  const start = { type: "compaction_start", reason: "threshold" } as const;
  installApplicationParameters({ ...original, modelCompactionTimeoutMs: 40_000 });
  watchdog.start();
  watchdog.observe(start);
  t.mock.timers.tick(10_000);
  installApplicationParameters({ ...original, modelCompactionTimeoutMs: 12_000 });
  watchdog.observe({ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" });
  t.mock.timers.tick(29_999);
  assert.deepEqual([...errors], []);
  t.mock.timers.tick(1);
  assert.deepEqual([...errors], ["model_compaction_timeout"]);
  watchdog.start();
  watchdog.observe(start);
  t.mock.timers.tick(11_999);
  assert.equal(errors.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual([...errors], ["model_compaction_timeout", "model_compaction_timeout"]);
});

test("maps the current user to Git author and committer environment", () => {
  assert.deepEqual(gitIdentityEnvironment({ name: " 严欣 ", email: " yx4821@example.test " }), {
    GIT_AUTHOR_NAME: "严欣",
    GIT_AUTHOR_EMAIL: "yx4821@example.test",
    GIT_COMMITTER_NAME: "严欣",
    GIT_COMMITTER_EMAIL: "yx4821@example.test",
  });
  assert.deepEqual(gitIdentityEnvironment(), {});
  assert.throws(() => gitIdentityEnvironment({ name: "", email: "user@example.test" }), /invalid_git_commit_identity/);
});

test("uses native coding tools independently of repository access policy", () => {
  assert.deepEqual(sessionToolAllowlist(context({ writable: false, capability: "dms" })), ["read", "bash", "edit", "write", "grep", "find", "ls", "service_query"]);
});

test("does not expose a publication tool in any Issue context", () => {
  assert.deepEqual(sessionToolAllowlist(context({ writable: true })), ["read", "bash", "edit", "write", "grep", "find", "ls"]);
  assert.deepEqual(sessionToolAllowlist(context({ writable: false })), ["read", "bash", "edit", "write", "grep", "find", "ls"]);
});

test("starts an SDK session with only context-selected tools and explicit resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-sdk-"));
  const workspaceRoot = join(root, "workspace");
  const sessionDirectory = join(root, "sessions");
  await Promise.all([mkdir(workspaceRoot), mkdir(sessionDirectory)]);
  const manager = await createPrivateSessionManager(workspaceRoot, sessionDirectory);
  const refreshes: unknown[] = [];
  const requests: Array<{ provider: string; apiKey: string; agentDirectory: string }> = [];
  const runtime = new PiSessionRuntime(sharedModelRuntime(modelRuntime(true, refreshes), requests));
  let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
  try {
    managed = await runtime.start({
      manager,
      context: context({ writable: false }),
      deploymentConfig: {},
      modelApiKey: "fixture-key",
      workspaceRoot,
      agentDirectory: root,
      systemPrompt: "Issue Pilot test context.",
      onEvent: () => undefined,
    });
    assert.deepEqual(refreshes, [{ providers: ["test-provider"], allowNetwork: false }]);
    assert.deepEqual(requests, [{ provider: "test-provider", apiKey: "fixture-key", agentDirectory: root }]);
    // Without a selected key there is no runtime to fall back to.
    await assert.rejects(
      runtime.start({ manager, context: context({ writable: false }), deploymentConfig: {}, modelApiKey: "", workspaceRoot, agentDirectory: root, systemPrompt: "", onEvent: () => undefined }),
      { message: "model_api_key_not_configured" },
    );
    assert.equal(requests.length, 1);
    assert.deepEqual(managed.session.getActiveToolNames().sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
    assert.equal(managed.session.model?.id, "test-model");
    assert.equal(managed.session.thinkingLevel, "medium");
    assert.match(managed.session.systemPrompt, /Issue Pilot test context/);
  } finally {
    try {
      await managed?.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("records a changed model and thinking level when resuming a session", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-resume-"));
  const workspaceRoot = join(root, "workspace");
  const sessionDirectory = join(root, "sessions");
  await Promise.all([mkdir(workspaceRoot), mkdir(sessionDirectory)]);
  const manager = await createPrivateSessionManager(workspaceRoot, sessionDirectory);
  manager.appendModelChange("old-provider", "old-model");
  manager.appendThinkingLevelChange("high");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "Earlier question." }], timestamp: Date.now() });
  manager.appendMessage({ ...fauxAssistantMessage("Earlier answer."), provider: "old-provider", model: "old-model" });
  const runtime = new PiSessionRuntime(sharedModelRuntime(modelRuntime(true, []), []));
  const start = () =>
    runtime.start({
      manager,
      context: context({ writable: false }),
      deploymentConfig: {},
      modelApiKey: "fixture-key",
      workspaceRoot,
      agentDirectory: root,
      systemPrompt: "",
      onEvent: () => undefined,
    });
  try {
    await (await start()).stop();
    const selection = () => manager.getBranch().filter((entry) => entry.type === "model_change" || entry.type === "thinking_level_change");
    assert.deepEqual(
      selection()
        .slice(2)
        .map((entry) => (entry.type === "model_change" ? `${entry.provider}/${entry.modelId}` : entry.type === "thinking_level_change" ? entry.thinkingLevel : "")),
      ["test-provider/test-model", "medium"],
    );
    const restored = manager.buildSessionContext();
    assert.deepEqual([restored.model, restored.thinkingLevel], [{ provider: "test-provider", modelId: "test-model" }, "medium"]);
    // An unchanged selection is not recorded again on the next resume.
    await (await start()).stop();
    assert.equal(selection().length, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an export writer does not register a separate publication tool", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-output-"));
  const sessionDirectory = join(root, "sessions");
  await mkdir(sessionDirectory);
  const manager = await createPrivateSessionManager(root, sessionDirectory);
  const runtime = new PiSessionRuntime(sharedModelRuntime(modelRuntime()));
  let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
  try {
    managed = await runtime.start({
      manager,
      context: context({ writable: false }),
      deploymentConfig: {},
      modelApiKey: "fixture-key",
      workspaceRoot: root,
      agentDirectory: root,
      workFiles: new IssueWorkFileStore(root, "ISSUE-20260929-001"),
      systemPrompt: "",
      onEvent: () => undefined,
    });
    assert.deepEqual(managed.session.getActiveToolNames().sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
  } finally {
    try {
      await managed?.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

for (const cleanupFails of [false, true])
  test(`disposes an SDK session and stdio process when stop fails (cleanup=${cleanupFails})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-sdk-"));
    let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
    try {
      const manager = await createPrivateSessionManager(root, root);
      managed = await new PiSessionRuntime(sharedModelRuntime(modelRuntime())).start({
        manager,
        context: context({ writable: false }),
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        mcpConfigurations: localMcp(root),
        systemPrompt: "",
        onEvent: () => undefined,
      });
      await waitForMcp(managed);
      await readFile(join(root, "pid"), "utf8");
      const child = await hostMcpPid(join(root, "pid"));
      let disposed = false;
      const session = managed.session as AgentSession & { abort: () => Promise<void>; dispose: () => void };
      const dispose = session.dispose.bind(session);
      const abortError = new Error("abort_failed");
      const shutdownError = new Error("shutdown_failed");
      const disposeError = new Error("dispose_failed");
      Object.defineProperty(session, "isIdle", { configurable: true, get: () => false });
      session.abort = async () => {
        throw abortError;
      };
      if (cleanupFails) {
        const emit = session.extensionRunner.emit.bind(session.extensionRunner);
        session.extensionRunner.emit = async (event) => {
          const result = await emit(event);
          if (event.type === "session_shutdown") throw shutdownError;
          return result;
        };
      }
      session.dispose = () => {
        disposed = true;
        dispose();
        if (cleanupFails) throw disposeError;
      };
      await assert.rejects(managed.stop(), (error) => {
        if (cleanupFails) {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.message, "pi_session_stop_failed");
          assert.deepEqual(error.errors, [abortError, shutdownError, disposeError]);
        } else assert.equal(error, abortError);
        return true;
      });
      assert.equal(disposed, true);
      assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
      await managed.stop();
    } finally {
      try {
        await managed?.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

test("preserves startup and disposal failures while releasing the SDK session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-start-cleanup-"));
  const startupError = new Error("fixture_bind_failed");
  const disposalError = new Error("fixture_disposal_failed");
  let disposed = false;
  t.mock.method(AgentSession.prototype, "bindExtensions", async function (this: AgentSession) {
    const dispose = this.dispose.bind(this);
    this.dispose = () => {
      dispose();
      disposed = true;
      throw disposalError;
    };
    throw startupError;
  });
  try {
    await assert.rejects(
      new PiSessionRuntime(sharedModelRuntime(modelRuntime())).start({
        manager: await createPrivateSessionManager(root, root),
        context: context({ writable: false }),
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        systemPrompt: "",
        onEvent: () => undefined,
      }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.message, "pi_session_start_cleanup_failed");
        assert.deepEqual(error.errors, [startupError, disposalError]);
        return true;
      },
    );
    assert.equal(disposed, true);
  } finally {
    t.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  }
});

for (const environment of ["prod", "test", "dev"] as const)
  test(`exposes non-read-only MCP tools in ${environment} sessions`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-mcp-tools-"));
    let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
    try {
      managed = await new PiSessionRuntime(sharedModelRuntime(modelRuntime())).start({
        manager: await createPrivateSessionManager(root, root),
        context: { ...context({ writable: environment === "dev" }), environmentKey: environment },
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        mcpConfigurations: localMcp(root),
        systemPrompt: "",
        onEvent: () => undefined,
      });
      const tools = await waitForMcp(managed);
      assert.ok(tools.some((tool) => tool.name === "mcp__local__write"));
      assert.ok(managed.session.getActiveToolNames().includes("mcp__local__write"));
      assert.equal(managed.session.getActiveToolNames().includes("service_query"), false);
    } finally {
      await managed?.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

test("does not start stdio processes when Agent identity validation fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-mcp-start-"));
  try {
    await assert.rejects(
      new PiSessionRuntime(sharedModelRuntime(modelRuntime())).start({
        manager: await createPrivateSessionManager(root, root),
        context: context({ writable: false }),
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        mcpConfigurations: localMcp(root),
        gitIdentity: { name: "", email: "test@example.test" },
        systemPrompt: "",
        onEvent: () => undefined,
      }),
      /invalid_git_commit_identity/,
    );
    await assert.rejects(readFile(join(root, "pid")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects configured models that are not currently available", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-sdk-"));
  const manager = await createPrivateSessionManager(root, root);
  try {
    await assert.rejects(
      new PiSessionRuntime(sharedModelRuntime(modelRuntime(false))).start({
        manager,
        context: context({ writable: false }),
        deploymentConfig: {},
        modelApiKey: "fixture-key",
        workspaceRoot: root,
        agentDirectory: root,
        systemPrompt: "",
        onEvent: () => undefined,
      }),
      // A stable code reaches the Issue as its failure reason; the model is only in the logged cause.
      (error: unknown) => error instanceof Error && error.message === "configured_model_unavailable" && error.cause instanceof Error && error.cause.message.includes("/"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi prompt owns DMS disposal across success, failure and reuse without hiding either failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-pi-dms-round-"));
  let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
  const primary = new Error("fixture_prompt_failure");
  const cleanup = new Error("fixture_close_failure");
  const owners: DmsQueryRound[] = [];
  let promptFails = true,
    closeFails = false;
  t.mock.method(DmsQueryRound.prototype, "close", async function (this: DmsQueryRound) {
    owners.push(this);
    if (closeFails) throw cleanup;
  });
  try {
    managed = await new PiSessionRuntime(sharedModelRuntime(modelRuntime())).start({
      manager: await createPrivateSessionManager(root, root),
      context: context({ writable: false }),
      deploymentConfig: {},
      modelApiKey: "fixture-key",
      workspaceRoot: root,
      agentDirectory: root,
      systemPrompt: "",
      onEvent: () => {},
    });
    t.mock.method(managed.session, "prompt", async () => {
      if (promptFails) throw primary;
    });
    await assert.rejects(managed.prompt("first"), (error) => error === primary);
    assert.equal(owners.length, 1);
    promptFails = false;
    await managed.prompt("second");
    assert.equal(owners.length, 2);
    assert.notEqual(owners[0], owners[1]);
    promptFails = closeFails = true;
    await assert.rejects(managed.prompt("third"), (error) => {
      assert.ok(error instanceof Error && error.cause instanceof AggregateError);
      assert.deepEqual(error.cause.errors, [primary, cleanup]);
      return true;
    });
    assert.equal(owners.length, 3);
  } finally {
    await managed?.stop();
    t.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  }
});
