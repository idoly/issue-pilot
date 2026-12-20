import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { waitFor } from "../helpers/async.ts";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { issueCommandEnvironment, issueNativeTools, NativeToolSession } from "../../src/agent/native-tools.ts";
import { prepareIssueCommand } from "../../src/agent/issue-sandbox.ts";
import { executeLocalCommand } from "../../src/process.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPrivateSessionManager, PiSessionRuntime } from "../../src/agent/pi-session.ts";

const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "issue-pilot-native-round-"));
  const stateRoot = join(home, "state"),
    agentDirectory = join(home, ".pi/agent");
  const issueKey = "ISSUE-20261017-001";
  const workspaceRoot = join(stateRoot, "workspaces", issueKey);
  const readRoots: string[] = [];
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  let managed: Awaited<ReturnType<PiSessionRuntime["start"]>> | undefined;
  t.after(async () => {
    try {
      await managed?.stop();
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  await mkdir(agentDirectory, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  const models = await ModelRuntime.create({ authPath: join(agentDirectory, "auth.json"), modelsPath: null, modelsStorePath: join(agentDirectory, "models.json"), refreshOnCreate: false });
  const provider = "native-round-fixture";
  const faux = fauxProvider({ provider, models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  managed = await runtime.start({
    manager: await createPrivateSessionManager(workspaceRoot, workspaceRoot),
    context: { issueKey, serviceKey: "fixture", environmentKey: "dev", codemode: "off", capabilities: [], model: { provider, modelId: "fixture", thinkingLevel: "off" } },
    workspaceRoot,
    stateRoot,
    agentDirectory,
    get readRoots() {
      return readRoots;
    },
    deploymentConfig: {},
    modelApiKey: "fixture-key",
    systemPrompt: "Inspect local files.",
    onEvent: () => {},
  });
  const proxies = () => readdirSync(workspaceRoot).filter((name) => /^\.runtime-proxy-.*\.conf$/.test(name));
  return { managed, faux, proxies, stateRoot, readRoots, workspaceRoot };
}

test("serial native file tools share one SRT command per prompt, not per dev session", async (t) => {
  const { managed, faux, proxies } = await fixture(t);
  const path = "work/note.txt";
  const seen: string[][] = [];
  const afterTool = (next: ReturnType<typeof fauxAssistantMessage>) => () => {
    seen.push(proxies());
    return next;
  };
  faux.setResponses([
    call("write", { path, content: "draft" }),
    afterTool(call("edit", { path, oldText: "draft", newText: "revised" })),
    afterTool(call("read", { path })),
    afterTool(call("ls", { path: "work" })),
    afterTool(call("grep", { path: "work", pattern: "revised" })),
    afterTool(call("find", { path: "work", pattern: "*.txt" })),
    afterTool(fauxAssistantMessage("Checked.")),
    call("read", { path }),
    afterTool(fauxAssistantMessage("Rechecked.")),
  ]);
  await managed.prompt("Write, edit and inspect the note.");
  assert.deepEqual(proxies(), []);
  await managed.prompt("Read the note again.");
  assert.deepEqual(proxies(), []);
  const results = managed.session.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((result) => result.toolName),
    ["write", "edit", "read", "ls", "grep", "find", "read"],
  );
  for (const result of results) assert.equal(result.isError, false, JSON.stringify(result.content));
  for (const result of results.slice(2)) assert.match(JSON.stringify(result.content), result.toolName === "read" || result.toolName === "grep" ? /revised/ : /note\.txt/);
  assert.equal(seen.length, 7);
  for (const names of seen) assert.equal(names.length, 1);
  for (const names of seen.slice(1, 6)) assert.deepEqual(names, seen[0]);
  assert.notDeepEqual(seen[6], seen[0]);
});

test("changing the same readRoots array mid-prompt revokes old evidence and grants the new root", async (t) => {
  const { managed, faux, proxies, stateRoot, readRoots } = await fixture(t);
  const first = join(stateRoot, "workspaces/ISSUE-20261017-002"),
    second = join(stateRoot, "workspaces/ISSUE-20261017-003");
  for (const root of [first, second]) await mkdir(root);
  await writeFile(join(first, "visible"), "initial evidence");
  await writeFile(join(first, "unseen"), "revoked evidence");
  await writeFile(join(second, "visible"), "replacement evidence");
  readRoots.push(first);
  faux.setResponses([
    call("read", { path: join(second, "visible") }),
    call("read", { path: join(first, "visible") }),
    () => {
      readRoots[0] = second;
      return call("read", { path: join(first, "unseen") });
    },
    call("read", { path: join(second, "visible") }),
    fauxAssistantMessage("Checked."),
  ]);
  await managed.prompt("Check related evidence.");
  const results = managed.session.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((result) => result.isError),
    [true, false, true, false],
  );
  assert.doesNotMatch(JSON.stringify(results[0]?.content), /replacement evidence/);
  assert.match(JSON.stringify(results[1]?.content), /initial evidence/);
  assert.match(JSON.stringify(results[3]?.content), /replacement evidence/);
  assert.doesNotMatch(JSON.stringify(results), /revoked evidence/);
  assert.deepEqual(proxies(), []);
});

for (const ending of ["model failure", "stop"])
  test(`native SRT command is released on ${ending}`, async (t) => {
    const { managed, faux, proxies } = await fixture(t);
    const reached = Promise.withResolvers<string[]>();
    faux.setResponses([
      call("write", { path: "note.txt", content: "saved" }),
      async (_context, options) => {
        reached.resolve(proxies());
        if (ending === "model failure") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" });
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("Stopped.");
      },
    ]);
    const running = managed.prompt("Save a note.");
    const active = await Promise.race([reached.promise, running.then(() => assert.fail("prompt ended before the second model step"))]);
    if (ending === "stop") {
      await managed.stop();
      await running;
    } else await assert.rejects(running, { message: "model_response_failed" });
    assert.deepEqual(proxies(), []);
    assert.equal(active.length, 1);
  });

test("Bash never shares a file worker and no background writer survives a successful shell", async (t) => {
  const { managed, faux, proxies, workspaceRoot } = await fixture(t);
  const seen: string[][] = [];
  faux.setResponses([
    call("write", { path: "a.txt", content: "initial" }),
    () => {
      seen.push(proxies());
      return call("bash", { command: "(sleep 0.3; printf late > a.txt) </dev/null >/dev/null 2>&1 & printf finished" });
    },
    () => {
      seen.push(proxies());
      return call("read", { path: "a.txt" });
    },
    () => {
      seen.push(proxies());
      return fauxAssistantMessage("Done");
    },
  ]);
  await managed.prompt("Run a shell between file operations.");
  assert.deepEqual(
    seen.map((names) => names.length),
    [1, 0, 1],
  );
  assert.notDeepEqual(seen[0], seen[2]);
  const results = managed.session.messages.filter((message) => message.role === "toolResult");
  for (const result of results) assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.match(JSON.stringify(results[1]?.content), /finished/);
  assert.equal(await readFile(join(workspaceRoot, "a.txt"), "utf8"), "initial");
  assert.deepEqual(proxies(), []);
});

for (const scenario of ["bash", "idle crash"])
  test(`cleanup failure after ${scenario} is not converted to success or retried by a later call`, async (t) => {
    const { managed, faux, workspaceRoot } = await fixture(t);
    let removals = 0;
    const remove = fs.rm;
    const failure = new Error("fixture_cleanup");
    t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]).startsWith(join(workspaceRoot, ".runtime-proxy-"))) {
        removals++;
        throw failure;
      }
      return remove(...args);
    });
    syncBuiltinESMExports();
    try {
      if (scenario === "idle crash") {
        // The fixture confirms one effect, then exits while the model is thinking.
        const program = join(workspaceRoot, "exit.mjs");
        await writeFile(
          program,
          `import {appendFileSync} from "node:fs";
        process.stdin.once("data",()=>{ appendFileSync("effect","once"); process.stdout.write(JSON.stringify({id:1,type:"result",data:{content:[]}})+"\\n",()=>process.exit(1)); });`,
        );
        replaceExecutor(t, program);
      }
      faux.setResponses([
        scenario === "bash" ? call("bash", { command: "printf once >> effect" }) : call("ls", { path: "." }),
        async () => {
          await waitFor(() => removals > 0 && SandboxManager.getProxyPort() === undefined);
          return call("write", { path: "effect", content: "must not run" });
        },
        call("write", { path: "effect", content: "must not retry" }),
        fauxAssistantMessage("Ignored tool failure."),
      ]);
      await assert.rejects(managed.prompt("Write once."), /issue_tool_cleanup_failed/);
      assert.equal(removals, 1);
      assert.equal(await readFile(join(workspaceRoot, "effect"), "utf8"), "once");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

test("closing during preparation cancels queued inputs and never launches the prepared command", async (t) => {
  const { workspaceRoot, proxies } = await fixture(t);
  const owner = new NativeToolSession(workspaceRoot);
  const write = issueNativeTools({ writeRoot: workspaceRoot }, undefined, owner).find((tool) => tool.name === "write")!;
  const prepared = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const wrap = SandboxManager.wrapWithSandbox;
  const hook = t.mock.method(SandboxManager, "wrapWithSandbox", async (...args: Parameters<typeof wrap>) => {
    const command = await wrap(...args);
    prepared.resolve();
    await release.promise;
    return command;
  });
  const invoke = () => write.execute("cancel", { path: "cancelled", content: "cancelled" }, undefined, undefined, {} as never);
  owner.begin();
  const first = invoke();
  await Promise.race([prepared.promise, first]);
  const queued = invoke();
  const stopped = owner.close();
  assert.equal(owner.close(), stopped);
  release.resolve();
  await Promise.all([assert.rejects(first, /native_round_closed/), assert.rejects(queued, /native_round_closed/), stopped]);
  assert.equal(hook.mock.callCount(), 1);
  assert.deepEqual(proxies(), []);
  assert.equal(SandboxManager.getProxyPort(), undefined);
  await assert.rejects(readFile(join(workspaceRoot, "cancelled")), { code: "ENOENT" });
});

// Substitute only the sandboxed child program, after the parent has performed the real launch checks.
function replaceExecutor(t: TestContext, fixtureProgram: string) {
  const wrap = SandboxManager.wrapWithSandbox;
  return t.mock.method(SandboxManager, "wrapWithSandbox", (...[command, ...rest]: Parameters<typeof wrap>) => {
    const executor = join(import.meta.dirname, "../../src/agent/native-tool-executor.ts");
    assert.ok(command.includes(executor));
    return wrap(command.replace(executor, fixtureProgram), ...rest);
  });
}
for (const outcome of ["crash", "wrong sequence", "cancel"]) {
  test(`a worker with an unacknowledged effect (${outcome}) is drained, never replayed`, { timeout: 15_000 }, async (t) => {
    const { workspaceRoot, proxies } = await fixture(t);
    const effect = join(workspaceRoot, "effect");
    const fixtureProgram = join(workspaceRoot, "fixture.mjs");
    const finish = outcome === "crash" ? "process.exit(1)" : outcome === "cancel" ? "setInterval(()=>{},1000)" : 'process.stdout.write(JSON.stringify({id:99,type:"result",data:{content:[]}})+"\\n")';
    await writeFile(
      fixtureProgram,
      `import {appendFileSync} from "node:fs";
      process.stdin.once("data",()=>{ appendFileSync("effect","once"); ${finish} });`,
    );
    const hook = replaceExecutor(t, fixtureProgram);
    const owner = new NativeToolSession(workspaceRoot);
    const tools = issueNativeTools({ writeRoot: workspaceRoot }, undefined, owner);
    const write = tools.find((tool) => tool.name === "write")!;
    owner.begin();
    try {
      const pending = write.execute("fault", { path: "effect", content: "once" }, undefined, undefined, {} as never);
      if (outcome === "cancel") {
        const observed = assert.rejects(pending, /native_round_closed/);
        await waitFor(() => existsSync(effect), { attempts: 160, intervalMs: 50 });
        await Promise.all([observed, owner.close()]);
      } else await assert.rejects(pending, outcome === "crash" ? /issue_native_tool_failed/ : /invalid_issue_tool_response/);
      assert.deepEqual(proxies(), []);
      assert.equal(hook.mock.callCount(), 1);
      hook.mock.restore();
      if (outcome === "cancel") owner.begin();
      const result = await tools.find((tool) => tool.name === "read")!.execute("inspect", { path: "effect" }, undefined, undefined, {} as never);
      assert.equal(result.content[0]?.type === "text" && result.content[0].text, "once");
    } finally {
      await owner.close();
    }
    assert.deepEqual(proxies(), []);
  });
}

test("a failed initialization with failed reset blocks later attempts in this round", async (t) => {
  const { managed, faux } = await fixture(t);
  const initialize = t.mock.method(SandboxManager, "initialize", async () => {
    throw new Error("init_failure");
  });
  const reset = t.mock.method(SandboxManager, "reset", async () => {
    throw new Error("reset_failure");
  });
  faux.setResponses([call("ls", { path: "." }), call("ls", { path: "." }), fauxAssistantMessage("Ignored tool errors.")]);
  await assert.rejects(managed.prompt("Try twice."), /issue_tool_cleanup_failed/);
  assert.equal(initialize.mock.callCount(), 1);
  assert.equal(reset.mock.callCount(), 1);
});

test("named commands consume one whole JSON document through EOF before writing", async (t) => {
  const { workspaceRoot } = await fixture(t);
  const run = async (input: string) => {
    const prepared = await prepareIssueCommand({ writeRoot: workspaceRoot }, [process.execPath, join(import.meta.dirname, "../../src/agent/native-tool-executor.ts"), "write", workspaceRoot]);
    try {
      return await executeLocalCommand(prepared.argv[0]!, prepared.argv.slice(1), { cwd: workspaceRoot, environment: issueCommandEnvironment(), input: Buffer.from(input) });
    } finally {
      await prepared.cleanup();
    }
  };
  const file = join(workspaceRoot, "note");
  for (const spaces of [0, 2]) {
    const content = "saved-" + spaces;
    assert.equal((await run(JSON.stringify({ path: "note", content }, null, spaces))).code, 0);
    assert.equal(await readFile(file, "utf8"), content);
  }
  assert.notEqual((await run(JSON.stringify({ path: "note", content: "partial" }) + "\ntrailing-garbage")).code, 0);
  assert.equal(await readFile(file, "utf8"), "saved-2");
});
