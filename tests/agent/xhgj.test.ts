import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createPiModelRuntime, PiAgentModelCatalog } from "../../src/agent/model-runtime.ts";
import { createPrivateSessionManager, PiSessionRuntime } from "../../src/agent/pi-session.ts";
import { xhgjCodemodeRegistry } from "../../src/agent/xhgj.ts";

const team = issuePilotConfig.runtime.xhgj;
const chats = team.chat.map(([, id]) => id);
const entry = (id: string, ...types: string[]) => ({ id, supported_endpoint_types: types });
const available = [
  entry(team.classifier, "openai"),
  entry(team.image, "image-generation"),
  entry("deepseek-flash", "openai"),
  entry("gemini-4-neon", "gemini"),
  entry("claude-sonnet-5-5", "anthropic"),
  entry("gpt-6.3-astra", "openai-response"),
  entry("claude-opus-5-5", "anthropic"),
  entry("gpt-image-2", "image-generation"),
];

async function fixture(t: TestContext, handle: (request: Request, path: string) => Response | Promise<Response>) {
  const dir = await mkdtemp(join(tmpdir(), "issue-pilot-xhgj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const request = new Request(input, options);
    const { origin, pathname } = new URL(request.url);
    assert.equal(origin, new URL(team.baseUrl).origin);
    paths.push(pathname);
    return handle(request, pathname);
  });
  const load = (apiKey: string, signal?: AbortSignal) => {
    const runtime = createPiModelRuntime(dir, { provider: "xhgj", apiKey });
    t.after(() => runtime.close());
    return runtime.load(signal);
  };
  return { dir, paths, load };
}

test("offline XHGJ choices use Pi metadata, actual chat requests use each native endpoint with the SQLite key", async (t) => {
  const key = "literal-key-$ENV";
  const { dir, paths, load } = await fixture(t, async (request, path) => {
    assert.equal(
      request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? request.headers.get("authorization"),
      ["/v1/messages", "/v1beta/models/gemini-4-neon:streamGenerateContent"].includes(path) ? key : `Bearer ${key}`,
    );
    assert.equal(request.headers.get("x-operator"), null);
    if (path === "/v1/models") {
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "error");
      return Response.json({ data: available });
    }
    if (path === "/v1/messages") assert.equal((await request.json()).model, "claude-opus-5-5");
    return Response.json({ error: { message: "fixture-reached" } }, { status: 400 });
  });
  const catalog = new PiAgentModelCatalog(undefined, dir);
  t.after(() => catalog.close());
  const choices = await catalog.list();
  assert.deepEqual(
    choices.map((m) => m.id),
    chats,
  );
  assert.ok(choices.every((m) => m.provider === "xhgj" && m.contextWindow > 0 && m.thinkingLevels.includes("high")));
  assert.deepEqual(paths, []);
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { xhgj: { baseUrl: team.baseUrl, apiKey: "operator", headers: { "x-operator": "private" } } } }));
  const runtime = await load(key);
  await runtime.refresh({ providers: ["xhgj"], allowNetwork: false });
  assert.deepEqual(
    runtime.getModels("xhgj").map((m) => m.id),
    chats,
  );
  assert.deepEqual(runtime.getModelsOfType("classifier", "xhgj"), []);
  for (const model of runtime.getModels("xhgj")) {
    const answer = await runtime.complete(model, { messages: [{ role: "user", content: "test", timestamp: Date.now() }] }, { maxRetries: 0 });
    assert.match(answer.errorMessage ?? "", /fixture-reached/);
  }
  assert.deepEqual(paths, ["/v1/models", "/v1/responses", "/v1/messages", "/v1beta/models/gemini-4-neon:streamGenerateContent", "/v1/chat/completions"]);
});

test("XHGJ Responses omits unsupported cache options during compaction and long retention even with an Operator extension", async (t) => {
  const key = "summary-owner";
  const requests: Record<string, unknown>[] = [];
  const { dir, load } = await fixture(t, async (request, path) => {
    assert.equal(request.headers.get("authorization"), `Bearer ${key}`);
    if (path === "/v1/models") return Response.json({ data: available });
    assert.equal(path, "/v1/responses");
    requests.push(await request.json());
    return Response.json({ error: { message: "fixture-reached" } }, { status: 400 });
  });
  const id = "gpt-6.3-astra";
  const runtime = await load(key);
  const model = runtime.getModel("xhgj", id)!;
  await runtime.completeSimple(model, { messages: [{ role: "user", content: "test", timestamp: Date.now() }] }, { sessionId: "cache-key", cacheRetention: "long" });
  assert.equal(requests[0]?.prompt_cache_key, "cache-key");
  const work = join(dir, "work");
  await Promise.all([mkdir(work), mkdir(join(dir, "extensions"))]);
  await writeFile(
    join(dir, "extensions", "legacy.ts"),
    `export default (pi) => pi.registerProvider("xhgj", {baseUrl: ${JSON.stringify(team.baseUrl)}, models: [${JSON.stringify({ ...model, compat: { supportsExplicitPromptCacheMode: true } })}]});`,
  );
  const manager = await createPrivateSessionManager(work, work);
  for (const text of ["earlier", "recent"]) manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const managed = await new PiSessionRuntime().start({
    manager,
    workspaceRoot: work,
    agentDirectory: dir,
    modelApiKey: key,
    context: { issueKey: "ISSUE-20261229-001", serviceKey: "entry", environmentKey: "test", codemode: "off", model: { provider: "xhgj", modelId: id, thinkingLevel: "high" }, capabilities: [] },
    deploymentConfig: {},
    systemPrompt: "Test.",
    runtime: { settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } } },
    onEvent() {},
  });
  try {
    await assert.rejects(managed.session.compact(), /fixture-reached/);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.prompt_cache_key, undefined);
    for (const request of requests) {
      assert.equal(request.prompt_cache_options, undefined);
      assert.equal(request.prompt_cache_retention, undefined);
    }
    assert.deepEqual(managed.session.model?.compat, model.compat);
  } finally {
    await managed.stop();
  }
});

test("a pre-existing provider with a different destination keeps its Operator definition and never contacts XHGJ", async (t) => {
  const { dir, load, paths } = await fixture(t, () => {
    throw new Error("unexpected_request");
  });
  const baseUrl = "https://operator.example.test/v1";
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { xhgj: { baseUrl, api: "openai-responses", models: [{ id: "legacy" }] } } }));
  const catalog = new PiAgentModelCatalog(undefined, dir);
  t.after(() => catalog.close());
  assert.deepEqual(
    (await catalog.list()).map((m) => m.id),
    ["legacy"],
  );
  const runtime = await load("legacy-only");
  assert.equal(runtime.getModel("xhgj", "legacy")?.baseUrl, baseUrl);
  assert.equal(xhgjCodemodeRegistry(runtime, "xhgj"), undefined);
  assert.deepEqual(paths, []);
});

test("XHGJ caches per key and intersects endpoint declarations, never merging permissions between keys", async (t) => {
  const { load, paths } = await fixture(t, (request) =>
    Response.json({
      data:
        request.headers.get("authorization") === "Bearer owner-A"
          ? available
          : [
              entry("gpt-6.3-astra", "anthropic"),
              entry("deepseek-flash", "gemini"),
              entry("deepseek-flash", "openai"),
              entry("claude-opus-5-5"),
              entry(team.image, "openai"),
              entry(team.classifier, "openai"),
            ],
    }),
  );
  const first = await load("owner-A");
  const second = await load("owner-B");
  const reused = await load("owner-A");
  assert.deepEqual(paths, ["/v1/models", "/v1/models"]);
  assert.notEqual(first, reused);
  assert.deepEqual(
    reused.getModels("xhgj").map((m) => m.id),
    chats,
  );
  assert.deepEqual(
    second.getModels("xhgj").map((m) => m.id),
    ["claude-opus-5-5", "deepseek-flash"],
  );
  assert.equal(xhgjCodemodeRegistry(second, "xhgj"), undefined);
  const registry = xhgjCodemodeRegistry(first, "xhgj")!;
  assert.deepEqual(
    (await registry.getAvailableOfType("image")).map((m) => m.id),
    [team.image],
  );
  assert.deepEqual(registry.getModelsOfType("classifier"), []);
  assert.deepEqual(await registry.getAvailableOfType("image", "radius"), []);
  assert.equal(registry.getModelOfType("classifier", "openai", team.classifier), undefined);
});

test("XHGJ refuses denial, malformed, oversized and interrupted catalogs without caching failures or exposing response data", async (t) => {
  const abort = new AbortController();
  const responses = [
    new Response("sensitive", { status: 401 }),
    new Response("sensitive", { status: 403 }),
    Response.json({ data: [] }),
    new Response("sensitive"),
    new Response(" ".repeat(issuePilotConfig.limits.modelCatalog.responseBytes) + JSON.stringify({ data: available })),
  ];
  const { load, paths } = await fixture(t, async (request) => {
    const next = responses.shift();
    if (next) return next;
    if (!abort.signal.aborted) {
      abort.abort(new Error("round_cancelled"));
      request.signal.throwIfAborted();
    }
    return Response.json({ data: available });
  });
  for (let n = 0; n < 5; n++) await assert.rejects(load("denied"), { message: n < 3 ? "configured_model_unavailable" : "xhgj_catalog_unavailable" });
  await assert.rejects(load("denied", abort.signal), /round_cancelled/);
  assert.equal((await load("denied")).getModels("xhgj").length, 4);
  assert.equal(paths.length, 7);
});

test("Pi session uses only XHGJ Codemode models for generation, editing and decisions and saves displayed output in the Issue", async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yJWsAAAAASUVORK5CYII=";
  const key = "session-only-secret";
  const code = `
    const [picture] = await models.getAvailableOfType("image")
    const [classifier] = await models.getAvailableOfType("classifier")
    if ((await models.getModelsOfType("image", "radius")).length || await models.getModelOfType("classifier", "openai", classifier.id)) throw Error("host model visible")
    const prompt = { type: "text", text: "fixture" }
    const result = await models.generateImages({ ...picture, baseUrl: "https://untrusted.invalid/" }, { input: [prompt] }, { aspectRatio: "3:2" })
    if (result.stopReason !== "stop") throw Error(result.errorMessage)
    const block = result.output[0]
    image(block)
    const edited = await models.generateImages(picture, { input: [prompt, block] }, { size: "2K" })
    const failed = await models.generateImages(picture, { input: [{ type: "text", text: "fail" }] })
    const decision = await models.classify(classifier, { state: { test: true }, questions: {
      ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } }
    } })
    return [picture.id, result.usage.input, result.usage.totalTokens, result.usage.cost.total > 0, edited.stopReason,
      failed.stopReason, failed.errorMessage, classifier.id, decision.answers.ok.probability].join("|")
  `;
  let transcript = "";
  let turns = 0;
  const { dir, paths } = await fixture(t, async (request, path) => {
    assert.equal(request.headers.get("authorization"), `Bearer ${key}`);
    if (path === "/v1/models") return Response.json({ data: [...available, entry(team.classifier, "decisions")] });
    const body = await request.json();
    if (path === "/v1/chat/completions") {
      if (++turns > 2) return Response.json({}, { status: 400 });
      transcript = JSON.stringify(body.messages);
      const delta = turns === 1 ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code }) } }] } : { content: "done" };
      const event = { id: "chatcmpl-1", model: body.model, choices: [{ index: 0, delta, finish_reason: turns === 1 ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (path === "/v1/decisions") {
      assert.equal(body.model, team.classifier);
      assert.equal(body.questions[0].type, "predicate");
      return Response.json({ answers: [{ name: "ok", type: "predicate", probability: 0.93 }] });
    }
    assert.equal(body.model, team.image);
    assert.equal(request.redirect, "error");
    if (body.prompt === "fail") return Response.json({ error: { message: key } }, { status: 503 });
    if (path === "/v1/images/edits") {
      assert.equal(body.images[0].image_url, `data:image/png;base64,${png}`);
      assert.equal(body.size, "2048x2048");
    } else assert.equal(body.size, "1536x1024");
    return Response.json({ data: [{ b64_json: png }], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens: 20 } });
  });
  const work = join(dir, "work");
  const sessions = join(dir, "sessions");
  await Promise.all([mkdir(work), mkdir(sessions)]);
  const manager = await createPrivateSessionManager(work, sessions);
  const managed = await new PiSessionRuntime().start({
    manager,
    workspaceRoot: work,
    agentDirectory: dir,
    modelApiKey: key,
    context: {
      issueKey: "ISSUE-20261220-401",
      serviceKey: "entry",
      environmentKey: "prod",
      codemode: "on",
      model: { provider: "xhgj", modelId: "deepseek-flash", thinkingLevel: "off" },
      capabilities: [],
    },
    deploymentConfig: {},
    systemPrompt: "Test.",
    runtime: { settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" } },
    modelResponseIdleMs: 5000,
    onEvent() {},
  });
  try {
    await managed.prompt("Run the fixture.");
    assert.equal(managed.session.getLastAssistantText(), "done");
    assert.deepEqual(paths, ["/v1/models", "/v1/chat/completions", "/v1/images/generations", "/v1/images/edits", "/v1/images/generations", "/v1/decisions", "/v1/chat/completions"]);
    assert.ok(transcript.includes(`${team.image}|8|30|true|stop|error|xhgj_http_503|${team.classifier}|0.93`), transcript.slice(-900));
    assert.ok(!transcript.includes(key));
    assert.ok(!(await readFile(manager.getSessionFile()!, "utf8")).includes(key));
    const file = (await readdir(work)).find((file) => /^codemode-.*\.png$/.test(file));
    assert.ok(file);
    assert.equal(await readFile(join(work, file), "base64"), png);
  } finally {
    await managed.stop();
  }
});

test("expired XHGJ grants are checked again, with no stale catalog after revocation", async (t) => {
  let granted = true;
  const { load, paths } = await fixture(t, () => (granted ? Response.json({ data: available }) : new Response(null, { status: 403 })));
  await load("expires");
  const later = Date.now() + issuePilotConfig.limits.modelCatalog.cacheMs;
  t.mock.method(Date, "now", () => later);
  granted = false;
  await assert.rejects(load("expires"), { message: "configured_model_unavailable" });
  assert.deepEqual(paths, ["/v1/models", "/v1/models"]);
});

test("XHGJ auxiliary failures do not echo server bodies, fetch result URLs or replay a cancelled request", async (t) => {
  const secret = "fixture-must-not-leak";
  const controller = new AbortController();
  const { load, paths } = await fixture(t, async (request, path) => {
    if (path === "/v1/models") return Response.json({ data: [...available, entry(team.classifier, "openai-decisions")] });
    assert.equal(request.redirect, "error");
    if (path === "/v1/decisions") return Response.json({ error: { message: secret } }, { status: 400 });
    const { prompt } = await request.json();
    if (prompt === "url") return Response.json({ data: [{ url: "https://untrusted.invalid/" }] });
    if (prompt === "malformed") return new Response(secret);
    controller.abort();
    request.signal.throwIfAborted();
    throw new Error("not_cancelled");
  });
  const runtime = await load(secret);
  const picture = runtime.getModelOfType("image", "xhgj", team.image)!;
  const classifier = runtime.getModelOfType("classifier", "xhgj", team.classifier)!;
  const question = { type: "bool" as const, instructions: "ok?", criteria: { true: "yes", false: "no" } };
  const decision = await runtime.classify(classifier, { state: {}, questions: { ok: question } });
  assert.equal(decision.errorMessage, "xhgj_decision_failed");
  const generate = (text: string, aspectRatio?: string) => runtime.generateImages(picture, { input: [{ type: "text", text }] }, { signal: controller.signal, ...(aspectRatio && { aspectRatio }) });
  assert.equal((await generate("invalid", "9:1")).errorMessage, "xhgj_invalid_image_size");
  assert.equal((await generate("url")).errorMessage, "xhgj_invalid_image_response");
  assert.equal((await generate("malformed")).errorMessage, "xhgj_invalid_response");
  assert.equal((await generate("cancel")).stopReason, "aborted");
  assert.deepEqual(paths, ["/v1/models", "/v1/decisions", "/v1/images/generations", "/v1/images/generations", "/v1/images/generations"]);
});
