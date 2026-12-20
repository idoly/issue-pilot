import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { shellQuote } from "../../src/agent/issue-sandbox.ts";
import { createPrivateSessionManager, PiSessionRuntime, type ManagedPiSession } from "../../src/agent/pi-session.ts";
import { waitFor } from "../helpers/async.ts";

test("overlapping Pi tools keep Issue grants separate and cancelling one leaves the other running", async () => {
  const home = await mkdtemp(join(tmpdir(), "issue-pilot-isolation-"));
  const stateRoot = join(home, "state"),
    agentDirectory = join(home, ".pi/agent");
  const workspace = (id: string) => join(stateRoot, "workspaces", `ISSUE-20261017-${id}`);
  const first = workspace("001"),
    second = workspace("002"),
    related = workspace("003");
  const roots = [first, second, related];
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  const sessions: ManagedPiSession[] = [];
  try {
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDirectory;
    process.env.OPENAI_API_KEY = "fixture-environment-key";
    await mkdir(agentDirectory, { recursive: true });
    const authPath = join(agentDirectory, "auth.json");
    await writeFile(authPath, JSON.stringify({ openai: { type: "api_key", key: "fixture-operator-key" } }));
    for (const [index, root] of roots.entries()) {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "evidence"), `private-${index}\n`);
    }
    const models = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(agentDirectory, "models-store.json"), refreshOnCreate: false });
    const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
    async function start(workspaceRoot: string, other: string, readRoots: string[]) {
      const issueKey = basename(workspaceRoot);
      const provider = `fixture-${issueKey}`;
      const faux = fauxProvider({ provider, models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
      models.registerNativeProvider(faux.provider);
      // Record actual reads and check writes on the host, independent of shell exit status.
      const command = `
cat evidence > observed
cat ${shellQuote(join(other, "evidence"))} >> observed 2>/dev/null || :
cat ${shellQuote(join(related, "evidence"))} >> observed 2>/dev/null || :
cat ${shellQuote(authPath)} >> observed 2>/dev/null || :
printenv OPENAI_API_KEY >> observed || :
printf changed >> ${shellQuote(join(other, "evidence"))} || :
printf changed >> ${shellQuote(join(related, "evidence"))} || :
touch ready
while [ ! -f resume ]; do sleep 0.1; done
cat evidence > resumed`;
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command, timeout: 30 }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("read", { path: "resumed" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Finished."),
      ]);
      const managed = await runtime.start({
        manager: await createPrivateSessionManager(workspaceRoot, workspaceRoot),
        context: { issueKey, serviceKey: "fixture", environmentKey: "prod", codemode: "off", capabilities: [], model: { provider, modelId: "fixture", thinkingLevel: "off" } },
        workspaceRoot,
        stateRoot,
        readRoots,
        agentDirectory,
        deploymentConfig: {},
        modelApiKey: `fixture-model-key-${issueKey}`,
        systemPrompt: "Check local evidence.",
        onEvent: () => {},
      });
      sessions.push(managed);
      return managed;
    }
    const a = await start(first, second, [related]);
    const b = await start(second, first, []);
    const runningA = a.prompt("Inspect evidence.");
    const runningB = b.prompt("Inspect evidence.");
    async function checkOverlap() {
      await waitFor(() => existsSync(join(first, "ready")) && existsSync(join(second, "ready")), { attempts: 400, intervalMs: 50 });
      assert.equal(await readFile(join(first, "observed"), "utf8"), "private-0\nprivate-2\n");
      assert.equal(await readFile(join(second, "observed"), "utf8"), "private-1\n");
      for (const [index, root] of roots.entries()) assert.equal(await readFile(join(root, "evidence"), "utf8"), `private-${index}\n`);

      await a.session.abort();
      await runningA;
      await a.stop();
      assert.equal(b.streaming, true);
      await writeFile(join(second, "resume"), "");
    }
    await Promise.all([runningA, runningB, checkOverlap()]);
    for (const managed of sessions) assert.doesNotMatch(JSON.stringify(managed.session.messages), /fixture-(environment|operator|model)-key/);
    assert.equal(b.session.getLastAssistantText(), "Finished.");
    const lastTool = b.session.messages.findLast((message) => message.role === "toolResult");
    assert.equal(lastTool?.toolName, "read");
    assert.match(JSON.stringify(lastTool?.content), /private-1/);
    await b.stop();
    for (const root of [first, second])
      assert.deepEqual(
        (await readdir(root)).filter((name) => name.startsWith(".runtime-proxy-")),
        [],
      );
  } finally {
    try {
      await Promise.all(sessions.map((session) => session.stop()));
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  }
});
