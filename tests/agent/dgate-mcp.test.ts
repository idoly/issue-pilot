// Alibaba Cloud Agent Data Gateway (Dgate) is an ordinary MCP connection that a user or a service deployment
// adds. The application gives its official host no special treatment: every listed tool registers, and calls pass
// through unchanged, so the token's own Dgate permissions decide what the Agent can do. The fake server below answers
// through a mocked fetch.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { createPrivateSessionManager, PiSessionRuntime, type ManagedPiSession, type StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { agentSystemPrompt } from "../../src/agent/prompts.ts";
import { loadRoundInputs } from "../../src/agent/round-inputs.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { environments, globalAgentConfiguration, issues, mcpServices, serviceDeployments, services, subjects } from "../../src/db/schema.ts";
import { waitFor } from "../helpers/async.ts";

const token = "fixture-dgate-token";
// An official-looking Dgate host, which the mocked fetch answers.
const fakeEndpoint = "https://dgate-mcp-cn-fixture.aliyuncs.com/mcp/dgate";
const regionalEndpoints = ["cn-hangzhou", "cn-shanghai", "cn-beijing", "cn-shenzhen"].map((region) => `https://dgate-mcp-${region}.aliyuncs.com/mcp/dgate`);
const schema = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
// What a read-only probe listed: read-only tools (gateway_describe among them), exec_sql and write tools.
const probedReadOnly = [
  "acl_whoami",
  "acl_my_roles",
  "acl_my_permissions",
  "datasource_list",
  "meta_catalog_list",
  "meta_catalog_search",
  "meta_catalog_get",
  "meta_database_list",
  "meta_database_search",
  "meta_database_get",
  "meta_table_list",
  "meta_table_columns",
  "meta_table_indexes",
  "wiki_ask",
  "wiki_search",
  "wiki_get",
  "wiki_list",
  "workflow_get",
  "workflow_list",
  "workflow_pending_list",
  "workflow_approval_get",
  "gateway_describe",
];
const execSql = {
  name: "exec_sql",
  annotations: { destructiveHint: true },
  inputSchema: schema(
    Object.fromEntries(
      [
        ["databaseUuid", "string"],
        ["catalogUuid", "string"],
        ["catalogName", "string"],
        ["qualifiedName", "string"],
        ["statement", "string"],
        ["timeout", "integer"],
        ["maxRows", "integer"],
        ["columnTruncate", "integer"],
        ["confirm", "boolean"],
        ["waitSeconds", "integer"],
      ].map(([name, type]) => [name, { type }]),
    ),
    ["statement"],
  ),
};
const probedTools = [
  ...probedReadOnly.map((name) => ({ name, annotations: { readOnlyHint: true }, inputSchema: schema() })),
  execSql,
  ...["gateway_call", "workflow_approval_action", "workflow_permission_apply_action", "wiki_edit", "wiki_feedback"].map((name) => ({
    name,
    annotations: { destructiveHint: true },
    inputSchema: schema(),
  })),
];
const expectedTools = probedTools.map(({ name }) => `mcp__dgate__${name}`).sort();

interface RecordedRequest {
  method: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

/** A Streamable HTTP Dgate stand-in. It records every request and can announce a changed tool list on a call. */
function fakeDgate(t: TestContext) {
  const state = {
    tools: probedTools as Array<{ name: string; annotations?: object; inputSchema: object }>,
    requests: [] as RecordedRequest[],
    urls: new Set<string>(),
    authorizations: new Set<string | null>(),
    /** Called for each tools/call; returning true sends tools/list_changed before the result. */
    onCall: (_name: string) => false,
    calls: (name: string) => state.requests.filter((request) => request.method === "tools/call" && request.params?.name === name),
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    state.urls.add(input instanceof Request ? input.url : String(input));
    state.authorizations.add(new Headers(init?.headers).get("authorization"));
    assert.equal(init?.redirect, "error");
    const method = init?.method ?? "GET";
    if (method === "GET") return new Response(null, { status: 405 });
    if (method === "DELETE") return new Response(null, { status: 200 });
    const request = JSON.parse(String(init?.body)) as RecordedRequest & { id?: number };
    state.requests.push({ method: request.method, ...(request.params ? { params: request.params } : {}) });
    if (request.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    let announce = false;
    if (request.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: true }, resources: {} }, serverInfo: { name: "dgate-mcp", version: "1" } };
    else if (request.method === "tools/list") result = { tools: state.tools };
    else if (request.method === "tools/call") {
      announce = state.onCall(request.params!.name!);
      result = { content: [{ type: "text", text: JSON.stringify({ tool: request.params!.name, rows: [{ id: 1 }] }) }] };
    } else return Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unsupported" } });
    const message = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
    if (!announce) return new Response(message, { headers: { "content-type": "application/json" } });
    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    return new Response(`event: message\ndata: ${notification}\n\nevent: message\ndata: ${message}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  return state;
}

/** A Pi session whose only MCP connection is a Dgate connection, pointed at the fake endpoint. */
async function dgateSession(t: TestContext, codemode: "off" | "on" = "off") {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-dgate-"));
  const models = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "dgate-fixture", models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const configuration = { id: "dgate", name: "dgate（个人 MCP）", url: fakeEndpoint, transport: "streamable_http" as const, authorization: `Bearer ${token}`, enabled: true };
  const options: StartPiSessionOptions = {
    agentDirectory: root,
    manager: await createPrivateSessionManager(root, root),
    workspaceRoot: root,
    context: {
      issueKey: "ISSUE-20261207-990",
      serviceKey: "entry",
      environmentKey: "prod",
      codemode,
      model: { provider: "dgate-fixture", modelId: "fixture", thinkingLevel: "off" },
      capabilities: [],
      canModifyCode: false,
    },
    deploymentConfig: {},
    modelApiKey: "fixture-key",
    systemPrompt: "Use Dgate.",
    onEvent() {},
    mcpConfigurations: [configuration],
  };
  // Connection diagnostics must not carry the token either.
  const logged: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) t.mock.method(console, method, (...args: unknown[]) => logged.push(args));
  let managed: ManagedPiSession | undefined;
  return {
    root,
    faux,
    options,
    logged,
    async start() {
      managed = await runtime.start(options);
      await waitFor(() => managed!.session.getCallableToolNames().includes("mcp__dgate__exec_sql"), { attempts: 400, intervalMs: 10 });
      return managed;
    },
    dgateTools: () =>
      managed!.session
        .getCallableToolNames()
        .filter((name) => name.startsWith("mcp__dgate__"))
        .sort(),
    async assertTokenPrivate(...results: unknown[]) {
      assert.doesNotMatch(await readFile(options.manager.getSessionFile()!, "utf8"), new RegExp(token));
      assert.doesNotMatch(JSON.stringify(managed!.session.getAllTools()), new RegExp(token));
      assert.doesNotMatch(JSON.stringify(results), new RegExp(token));
      assert.doesNotMatch(JSON.stringify(logged), new RegExp(token));
    },
    async close() {
      try {
        await managed?.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("an official Dgate host is an ordinary MCP connection: every tool registers and calls pass through unchanged", async (t) => {
  const server = fakeDgate(t);
  const f = await dgateSession(t);
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    const managed = await f.start();
    await managed.prompt("Inspect Dgate.");
    assert.deepEqual(f.dgateTools(), expectedTools);

    // A later list adds tools; they register like any server's tools.
    server.onCall = (name) => {
      if (name !== "meta_table_list") return false;
      server.tools = [...probedTools, { name: "datasource_delete", annotations: { destructiveHint: true }, inputSchema: schema() }];
      return true;
    };
    const context = managed.session.extensionRunner.createToolContext("dgate", undefined);
    const listed = await context.executeTool("mcp__dgate__meta_table_list", {});
    assert.equal(listed.isError, false, JSON.stringify(listed));
    await waitFor(() => f.dgateTools().includes("mcp__dgate__datasource_delete"), { attempts: 400, intervalMs: 10 });

    // Writes and confirmations reach Dgate as the model sent them; Dgate's permissions for the token decide.
    const write = { statement: "DELETE FROM orders WHERE id = 1", confirm: true };
    const results = [await context.executeTool("mcp__dgate__exec_sql", write), await context.executeTool("mcp__dgate__gateway_call", {})];
    for (const result of results) assert.equal(result.isError, false, JSON.stringify(result));
    assert.deepEqual(
      server.calls("exec_sql").map((request) => request.params?.arguments),
      [write],
    );
    assert.equal(server.calls("gateway_call").length, 1);
    assert.deepEqual([...server.urls], [fakeEndpoint]);
    assert.deepEqual([...server.authorizations], [`Bearer ${token}`]);
    await f.assertTokenPrivate(listed, results);
  } finally {
    await f.close();
  }
});

/** One Issue per environment kind, owned by a reporter and optionally assigned; Pi and Git are not involved. */
async function roundFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-dgate-round-"));
  const database = await openApplicationDatabase(path.join(root, "issues.db"));
  await database.db.insert(subjects).values([
    { subject: "reporter", displayName: "Reporter", email: "reporter@example.test", role: "product" },
    { subject: "assignee", displayName: "Assignee", email: "assignee@example.test", role: "developer" },
  ]);
  await database.db
    .insert(globalAgentConfiguration)
    .values({ id: 1, provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "high", codemode: "off", runtime: {}, apiKey: "shared-key" });
  const [service] = await database.db.insert(services).values({ key: "orders", name: "Orders" }).returning();
  const ids: Record<string, string> = {};
  for (const environment of await database.db.select().from(environments)) {
    await database.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: environment.id, config: {} });
    const [issue] = await database.db
      .insert(issues)
      .values({
        key: `ISSUE-20261207-${String(Object.keys(ids).length + 1).padStart(3, "0")}`,
        title: environment.kind,
        type: environment.kind === "dev" ? "defect_fix" : "smart_analysis",
        serviceId: service!.id,
        environmentId: environment.id,
        reporterSubject: "reporter",
      })
      .returning();
    ids[environment.kind] = issue!.id;
  }
  const deployments = Object.fromEntries((await database.db.select().from(serviceDeployments)).map((row) => [row.environmentId, row.id]));
  const prodDeployment = deployments[(await database.db.select().from(environments)).find((row) => row.kind === "prod")!.id]!;
  const addPersonal = async (ownerSubject: string, url: string, value: string, enabled = true) =>
    (
      await database.db
        .insert(mcpServices)
        .values({ ownerSubject, name: "dgate", url, transport: "streamable_http", authorization: `Bearer ${value}`, enabled })
        .returning()
    )[0]!;
  return {
    database,
    ids,
    prodDeployment,
    addPersonal,
    async cleanup() {
      await database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("rounds offer the credential owner's personal connections in every environment and service connections in scope", async () => {
  const f = await roundFixture();
  try {
    const { database, ids } = f;
    const load = (kind: string) => loadRoundInputs(database.db, ids[kind]!);
    for (const kind of ["prod", "test", "dev"]) assert.deepEqual(load(kind).mcpConfigurations, []);
    const none = load("prod").key;
    const reporterRow = await f.addPersonal("reporter", regionalEndpoints[1]!, token);
    const withPersonal = load("prod");
    assert.notEqual(withPersonal.key, none, "a personal connection is a round input");
    for (const kind of ["prod", "test", "dev"])
      assert.deepEqual(
        load(kind).mcpConfigurations.map(({ id, name, url, authorization, ownerSubject }) => ({ id, name, url, authorization, ownerSubject })),
        [{ id: "dgate", name: "dgate（个人 MCP）", url: regionalEndpoints[1]!, authorization: `Bearer ${token}`, ownerSubject: "reporter" }],
      );
    // The assignee owns credentials once assigned; another person's connections never join.
    await database.db.update(issues).set({ assigneeSubject: "assignee" }).where(eq(issues.id, ids.prod!));
    assert.deepEqual(load("prod").mcpConfigurations, []);
    assert.equal(load("test").mcpConfigurations.length, 1);
    await f.addPersonal("assignee", regionalEndpoints[3]!, "fixture-dgate-assignee");
    const assigned = load("prod");
    assert.equal(assigned.mcpConfigurations[0]?.url, regionalEndpoints[3]!);
    // Rotating a credential changes the key without the secret entering it as text.
    await database.db.update(mcpServices).set({ authorization: "Bearer fixture-dgate-rotated" }).where(eq(mcpServices.id, reporterRow.id));
    assert.equal(load("prod").key, assigned.key, "the reporter's rotation is not this Issue's input");
    assert.notEqual(load("test").key, withPersonal.key);
    assert.doesNotMatch(JSON.stringify(load("test").key), /rotated/);
    // A disabled connection does not join.
    await database.db.update(mcpServices).set({ enabled: false }).where(eq(mcpServices.id, reporterRow.id));
    assert.deepEqual(load("test").mcpConfigurations, []);
    // A service connection joins the Issues in that deployment's scope, beside the owner's personal ones.
    await database.db
      .insert(mcpServices)
      .values({ deploymentId: f.prodDeployment, name: "Orders Dgate", url: regionalEndpoints[0]!, transport: "streamable_http", authorization: "Bearer service", enabled: true });
    assert.deepEqual(
      load("prod").mcpConfigurations.map(({ id, name }) => ({ id, name })),
      [
        { id: "orders_dgate", name: "Orders Dgate（服务 Orders · prod）" },
        { id: "dgate", name: "dgate（个人 MCP）" },
      ],
    );
    assert.deepEqual(load("test").mcpConfigurations, []);
  } finally {
    await f.cleanup();
  }
});

test("the system prompt names no MCP vendor", () => {
  const context = {
    issueKey: "ISSUE-20261207-991",
    serviceKey: "orders",
    environmentKey: "prod",
    codemode: "off" as const,
    model: { provider: "fixture", modelId: "fixture", thinkingLevel: "off" as const },
    capabilities: [],
    canModifyCode: false,
  };
  assert.doesNotMatch(agentSystemPrompt(context, { environmentKind: "prod", mcpTools: true }), /Dgate|exec_sql/);
});
