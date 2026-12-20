import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { waitFor } from "../helpers/async.ts";
import { createBareRemote } from "../helpers/git.ts";
import { launchChromium } from "./chromium.mjs";

// Standalone process: isolate Pi before loading the SDK or any application modules.
const home = await mkdtemp(path.join(tmpdir(), "issue-pilot-agent-"));
const agentDirectory = path.join(home, ".pi/agent");
const stateRoot = path.join(home, "state");
const databaseFile = path.join(stateRoot, "issues.db");
const webRoot = path.resolve(process.env.ISSUE_PILOT_BROWSER_WEB_ROOT ?? "src/web/dist");
const releaseA = Promise.withResolvers();
const firstPost = Promise.withResolvers();
let database, engine, app, browser;
try {
  process.env = {
    PATH: process.env.PATH,
    AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDirectory,
    PI_OFFLINE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  await mkdir(agentDirectory, { recursive: true });
  await mkdir(stateRoot);
  const { fauxAssistantMessage, fauxToolCall, fauxProvider } = await import("@earendil-works/pi-ai");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { AgentEngine } = await import("../../src/agent/engine.ts");
  const { AgentEventBus } = await import("../../src/agent/events.ts");
  const { openApplicationDatabase } = await import("../../src/db/bootstrap.ts");
  const { agentSessions, globalAgentConfiguration, issues, repositories } = await import("../../src/db/schema.ts");
  const { buildApi } = await import("../../src/http/api.ts");
  const { createIssue, createService, editIssue } = await import("../http/fixture.ts");

  const model = { provider: "agent-fixture", id: "offline", contextWindow: 64000, thinkingLevels: ["off"] };
  const faux = fauxProvider({ provider: model.provider, models: [model], tokensPerSecond: 100000 });
  const models = await ModelRuntime.create({
    authPath: path.join(agentDirectory, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDirectory, "models-store.json"),
    refreshOnCreate: false,
  });
  models.registerNativeProvider(faux.provider);
  const events = new AgentEventBus();
  const errors = [];
  database = await openApplicationDatabase(databaseFile);
  const { db } = database;
  engine = new AgentEngine(
    db,
    stateRoot,
    (event) => events.publish(event),
    (error) => errors.push(error),
    (provider, key, directory) => {
      assert.equal(directory, agentDirectory);
      assert.equal(provider, model.provider);
      assert.equal(key, "fixture-key");
      return { load: async () => models, close: async () => {} };
    },
    2,
  );
  app = await buildApi({ stateRoot, databaseFile, webRoot, engine, events, modelCatalog: { list: async () => [model] }, logger: false });
  await db.update(globalAgentConfiguration).set({ apiKey: "fixture-key", codemode: "off" });
  const { remote } = await createBareRemote(home);
  await createService(app, "conversation", ["dev"]);
  await db.update(repositories).set({ url: remote });

  const askA = "甲请求17",
    askB = "乙请求28",
    draft = "甲草稿39";
  const answerA = "alpha-done",
    answerB = "beta-done";
  const inputs = [];
  // Creation starts one automatic round per Issue. Gate only A's subsequent interactive turn.
  faux.setResponses([
    fauxAssistantMessage("alpha-ready"),
    fauxAssistantMessage(fauxToolCall("bash", { command: "seq 100 | awk '{print \"line-\" $1}'" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("beta-ready"),
    async ({ messages }) => {
      inputs.push(JSON.stringify(messages));
      await releaseA.promise;
      return fauxAssistantMessage(answerA);
    },
    ({ messages }) => {
      inputs.push(JSON.stringify(messages));
      return fauxAssistantMessage(`probe\u001b[6n ${answerB}`);
    },
  ]);
  const until = async (check) => {
    await waitFor(() => errors.length || check(), { attempts: 600, intervalMs: 25 });
    if (errors.length) throw errors[0];
  };
  const binding = (id) => db.select().from(agentSessions).where(eq(agentSessions.issueId, id)).get().sessionFile;
  async function seed(title, ready) {
    const { id: key } = await createIssue(app, "conversation", "dev", title);
    const { id } = db.select().from(issues).where(eq(issues.key, key)).get();
    await until(() => !engine.isRunning(id));
    const file = binding(id);
    assert.ok((await readFile(file, "utf8")).includes(ready));
    return { id, key, title, file };
  }
  const a = await seed("Agent Alpha", "alpha-ready");
  const b = await seed("Agent Beta", "beta-ready");
  assert.notEqual(a.file, b.file);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  browser = await launchChromium({ args: ["--no-proxy-server"] });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1050 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error));
  const streams = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/agent-stream")) streams.push(request.url());
  });
  const posts = [];

  let pauseForReset = false;
  let resetResponse;
  const versions = new Map();
  for (const issue of [a, b]) {
    const { resetVersion } = (await app.inject({ url: "/api/issues/" + issue.key })).json();
    assert.match(resetVersion, /^[a-f0-9]{64}$/);
    versions.set(issue.key, resetVersion);
  }
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === "POST" && url.pathname.endsWith("/agent-messages")) {
      const key = url.pathname.split("/")[3];
      posts.push([url.pathname, request.postDataJSON().message, request.headers()["x-issue-pilot-session-version"]]);
      if (posts.length === 1) await firstPost.promise;
      if (pauseForReset) {
        pauseForReset = false;
        // Hold back an already submitted browser request until another editor has reset the Issue.
        resetResponse = await editIssue(app, key, { expectedResetVersion: versions.get(key), resetSession: true });
      }
    }
    return route.continue();
  });
  const panel = page.locator(".agent-panel:visible");
  const send = panel.getByRole("button", { name: "发送消息", exact: true });
  const input = panel.getByRole("textbox", { name: "发送给 Agent" });
  const transcript = panel.getByRole("log");
  async function screen(text, draft) {
    await transcript.getByText(text, { exact: false }).first().waitFor();
    await panel.locator("textarea:enabled").waitFor();
    if (draft !== undefined) assert.equal(await input.inputValue(), draft);
    return transcript.innerText();
  }
  async function select(issue) {
    await page.locator(".queue-item", { hasText: issue.title }).click();
    await page.getByRole("heading", { name: issue.title, exact: true }).waitFor();
  }
  await page.goto(`${origin}/?issue=${a.key}`);
  await page.getByRole("combobox", { name: "按范围筛选", exact: true }).click();
  await page.getByRole("option", { name: "我报告的", exact: true }).click();
  await select(a);
  await screen("alpha-ready");
  await input.fill(askA);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.insertText("补充");
  assert.equal(await input.inputValue(), askA + "\n补充");
  assert.equal(posts.length, 0);
  const accepted = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith(`/issues/${a.key}/agent-messages`));
  await page.keyboard.press("Enter");
  // Editing the next message must not wait for the first admission response.
  await until(() => posts.length === 1);
  await page.keyboard.insertText(draft);
  assert.equal(await input.inputValue(), draft);
  firstPost.resolve();
  assert.equal((await accepted).status(), 202);
  await until(() => inputs.length === 1);
  assert.equal(await input.inputValue(), draft);
  await select(b);
  assert.doesNotMatch(await screen("beta-ready"), /甲|alpha/);
  const tool = transcript.locator("details.agent-tool");
  await tool.locator("summary").click();
  await tool.getByRole("button", { name: "展开全部" }).click();
  assert.match(await tool.innerText(), /line-100/);
  await tool.locator("summary").click();
  await input.fill(askB);
  await send.click();
  assert.doesNotMatch(await screen(answerB), /甲|alpha/);
  await until(() => !engine.isRunning(b.id));
  assert.equal(engine.getRunState(a.id), "running");
  assert.equal(await send.isDisabled(), true, "model output must not become a draft");
  await screen(answerB);
  releaseA.resolve();
  await until(() => !engine.isRunning(a.id));
  assert.doesNotMatch(await screen(answerB), /甲|alpha/);
  await select(a);
  assert.doesNotMatch(await screen(answerA, draft), /乙|beta/);
  // An oversized draft stays editable across navigation without being sent or truncated.
  const oversized = "x".repeat(100001);
  await input.fill(oversized);
  await select(b);
  await screen(answerB, "");
  await select(a);
  await screen(answerA, oversized);
  await input.fill(draft);
  const connections = streams.length;
  for (let pass = 0; pass < 6; ++pass) {
    await select(b);
    assert.doesNotMatch(await screen(answerB, ""), /甲|alpha/);
    await select(a);
    assert.doesNotMatch(await screen(answerA, draft), /乙|beta/);
  }
  assert.equal(streams.length - connections, 12, "one fresh replay per Issue change");
  await page.setViewportSize({ width: 390, height: 844 });
  const panes = page.getByRole("radiogroup", { name: "工单视图", exact: true });
  if (await panes.isVisible()) await panes.getByRole("radio", { name: "对话", exact: true }).click();
  await screen(answerA, draft);
  const box = await input.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 391, "composer fits the narrow pane");
  await page.setViewportSize({ width: 1680, height: 1050 });
  await page.reload();
  assert.doesNotMatch(await screen(answerA), /乙|beta/);
  assert.deepEqual(posts, [
    [`/api/issues/${a.key}/agent-messages`, askA + "\n补充", versions.get(a.key)],
    [`/api/issues/${b.key}/agent-messages`, askB, versions.get(b.key)],
  ]);
  assert.equal(faux.state.callCount, 5);
  for (const [index, issue, ask, answer, other] of [
    [0, a, askA, answerA, /乙请求28|beta-(ready|done)/],
    [1, b, askB, answerB, /甲请求17|甲草稿39|alpha-(ready|done)/],
  ]) {
    assert.equal(binding(issue.id), issue.file);
    const history = await readFile(issue.file, "utf8");
    assert.ok(history.includes(answer));
    assert.ok(inputs[index].includes(ask));
    assert.ok(!other.test(inputs[index] + history), `foreign turn in ${issue.key}`);
    assert.ok(!history.includes(draft) && !inputs[index].includes(draft));
  }
  // Old Web paste markers are now literal editor input.
  await input.fill("[paste #1]");
  pauseForReset = true;
  const refused = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/agent-messages"));
  await send.click();
  assert.equal((await refused).status(), 409);
  assert.equal(resetResponse.statusCode, 200);
  assert.equal(posts[2][1], "[paste #1]");
  assert.equal(posts[2][2], versions.get(a.key));
  assert.notEqual(binding(a.id), a.file);
  await page.getByText("会话已更新，请核对当前对话后再发送。", { exact: true }).waitFor();
  assert.equal(faux.state.callCount, 5);
  await until(() => !engine.isRunning(a.id));
  assert.deepEqual(errors, []);
  console.log("Pi SDK concurrent Issues, draft isolation and replay passed");
} finally {
  firstPost.resolve();
  releaseA.resolve();
  try {
    await browser?.close();
  } finally {
    try {
      if (app) await app.close();
      else await engine?.close();
    } finally {
      database?.close();
      await rm(home, { recursive: true, force: true });
    }
  }
}
