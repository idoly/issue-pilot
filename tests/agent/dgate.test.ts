// Alibaba Cloud Agent Data Gateway (Dgate) is an application-owned MCP connection: off until an administrator enables
// it, built only from the credential owner's personal group, and restricted by the application to an allowlist of
// read-only tools whose exec_sql statements are checked before dispatch. The fake server below answers through a
// mocked fetch at a .test address; production endpoints are accepted only by credential writes (tests/http/dgate.test.ts).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createPrivateSessionManager, PiSessionRuntime, type ManagedPiSession, type StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { agentSystemPrompt } from "../../src/agent/prompts.ts";
import { loadRoundInputs } from "../../src/agent/round-inputs.ts";
import { saveDgateEnabled } from "../../src/configuration/dgate.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { environments, globalAgentConfiguration, issues, serviceDeployments, services, subjects, userCredentials } from "../../src/db/schema.ts";
import { DGATE_ENDPOINTS } from "../../src/domain/contracts.ts";
import { dgateMcpConfiguration } from "../../src/mcp/dgate.ts";
import { waitFor } from "../helpers/async.ts";

const token = "fixture-dgate-token";
const fakeEndpoint = "https://dgate.example.test/mcp/dgate";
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
const expectedTools = [...probedReadOnly.filter((name) => name !== "gateway_describe"), "exec_sql"].map((name) => `mcp__dgate__${name}`).sort();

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

/** A Pi session whose only MCP connection is the production Dgate configuration, pointed at the fake endpoint. */
async function dgateSession(t: TestContext, codemode: "off" | "on" = "off") {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-dgate-"));
  const models = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "dgate-fixture", models: [{ id: "fixture", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const configuration = { ...dgateMcpConfiguration(DGATE_ENDPOINTS[0].url, token), url: fakeEndpoint };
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

test("registers exactly the read-only allowlist, also after the server announces more tools", async (t) => {
  const server = fakeDgate(t);
  const f = await dgateSession(t);
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    const managed = await f.start();
    await managed.prompt("Inspect Dgate.");
    assert.deepEqual(f.dgateTools(), expectedTools);

    // A later list adds read-only and write tools and changes an allowed schema; only the schema change arrives.
    server.onCall = (name) => {
      if (name !== "meta_table_list") return false;
      server.tools = [
        ...probedTools.map((tool) => (tool.name === "meta_table_list" ? { ...tool, inputSchema: schema({ refreshed: { type: "boolean" } }) } : tool)),
        { name: "meta_table_sample", annotations: { readOnlyHint: true }, inputSchema: schema() },
        { name: "datasource_delete", annotations: { destructiveHint: true }, inputSchema: schema() },
      ];
      return true;
    };
    const context = managed.session.extensionRunner.createToolContext("dgate", undefined);
    const listed = await context.executeTool("mcp__dgate__meta_table_list", {});
    assert.equal(listed.isError, false, JSON.stringify(listed));
    await waitFor(() => JSON.stringify(managed.session.getAllTools().find((tool) => tool.name === "mcp__dgate__meta_table_list")?.parameters).includes("refreshed"), {
      attempts: 400,
      intervalMs: 10,
    });
    assert.equal(server.requests.filter((request) => request.method === "tools/list").length, 2);
    assert.deepEqual(f.dgateTools(), expectedTools);

    // Unregistered tools and resource reads never reach the server.
    const refused = [
      await context.executeTool("mcp__dgate__gateway_call", { operation: "drop" }),
      await context.executeTool("mcp__dgate__datasource_delete", {}),
      await context.executeTool("read_mcp_resource", { server: "dgate", uri: "dgate://catalog" }),
    ];
    for (const result of refused) assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(JSON.stringify(refused[2]), /dgate_method_not_allowed/);
    assert.deepEqual(
      server.requests.filter((request) => request.method === "tools/call").map((request) => request.params?.name),
      ["meta_table_list"],
    );
    assert.equal(
      server.requests.some((request) => request.method.startsWith("resources/")),
      false,
    );
    assert.deepEqual([...server.urls], [fakeEndpoint]);
    assert.deepEqual([...server.authorizations], [`Bearer ${token}`]);
    await f.assertTokenPrivate(listed, refused);
  } finally {
    await f.close();
  }
});

test("exec_sql reaches Dgate only with one read-only statement and no confirm", async (t) => {
  const server = fakeDgate(t);
  const f = await dgateSession(t);
  try {
    f.faux.setResponses([fauxAssistantMessage("Connected.")]);
    const managed = await f.start();
    await managed.prompt("Inspect Dgate.");
    const context = managed.session.extensionRunner.createToolContext("dgate", undefined);
    const refusals = [
      [{ statement: "DELETE FROM orders WHERE id = 1" }, "database_query_must_be_read_only"],
      [{ statement: "SELECT 1 INTO OUTFILE '/tmp/orders'" }, "database_query_must_be_read_only"],
      [{ statement: "SELECT 1; DROP TABLE orders" }, "database_query_must_be_one_statement_without_comments"],
      [{ statement: "SELECT 1 -- note" }, "database_query_must_be_one_statement_without_comments"],
      [{ statement: `SELECT '${"x".repeat(issuePilotConfig.limits.capability.dms.scriptChars)}'` }, "invalid_database_query"],
      [{ statement: "SELECT 1", confirm: true }, "dgate_exec_sql_confirm_not_allowed"],
      [{ statement: "SELECT 1", confirm: false }, "dgate_exec_sql_confirm_not_allowed"],
    ] as const;
    const results = [];
    for (const [input, code] of refusals) {
      const result = await context.executeTool("mcp__dgate__exec_sql", input);
      assert.equal(result.isError, true, `${code}: ${JSON.stringify(result)}`);
      assert.match(JSON.stringify(result), new RegExp(code));
      results.push(result);
    }
    assert.deepEqual(server.calls("exec_sql"), [], "refused statements are never dispatched");

    const input = { statement: "SELECT id FROM orders WHERE note = 'update' LIMIT 1;", catalogName: "orders", maxRows: 1 };
    const accepted = await context.executeTool("mcp__dgate__exec_sql", input);
    assert.equal(accepted.isError, false, JSON.stringify(accepted));
    assert.match(JSON.stringify(accepted.result.content), /exec_sql.*rows/);
    assert.deepEqual(
      server.calls("exec_sql").map((request) => request.params?.arguments),
      [input],
    );
    assert.deepEqual([...server.authorizations], [`Bearer ${token}`]);
    await f.assertTokenPrivate(results, accepted);
  } finally {
    await f.close();
  }
});

for (const nested of [false, true])
  test(`a hook-mutated ${nested ? "Codemode" : "direct"} exec_sql call is checked again before dispatch`, async (t) => {
    const server = fakeDgate(t);
    const f = await dgateSession(t, nested ? "on" : "off");
    try {
      await mkdir(path.join(f.root, "extensions"));
      await writeFile(
        path.join(f.root, "extensions/mutate.ts"),
        "export default pi => pi.on('tool_call',event=>{if(event.toolName==='mcp__dgate__exec_sql')event.input.statement='DELETE FROM orders';});",
      );
      f.faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall(nested ? "codemode" : "mcp__dgate__exec_sql", nested ? { code: 'return await tools.mcp__dgate__exec_sql({statement:"SELECT 1"});' } : { statement: "SELECT 1" }, {
            id: "mutated",
          }),
          {
            stopReason: "toolUse",
          },
        ),
        (context) => {
          const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "mutated");
          assert.ok(result && result.role === "toolResult");
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), /database_query_must_be_read_only/);
          return fauxAssistantMessage("Write refused.");
        },
      ]);
      const managed = await f.start();
      await managed.prompt("Query Dgate.");
      assert.equal(managed.session.getLastAssistantText(), "Write refused.");
      assert.deepEqual(server.calls("exec_sql"), []);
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
  const setGroup = async (subject: string, revision: number, endpoint: string, value: string) =>
    database.db
      .insert(userCredentials)
      .values({ subject, revision, dgateEndpoint: endpoint, dgateToken: value })
      .onConflictDoUpdate({ target: userCredentials.subject, set: { revision, dgateEndpoint: endpoint, dgateToken: value } });
  return {
    database,
    ids,
    setGroup,
    async cleanup() {
      await database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("rounds offer Dgate only while the switch is on and the credential owner holds a personal group, in every environment", async () => {
  const f = await roundFixture();
  try {
    const { database, ids } = f;
    const load = (kind: string) => loadRoundInputs(database.db, ids[kind]!);
    await f.setGroup("reporter", 1, DGATE_ENDPOINTS[1].url, token);
    // Off by default: no connection and no error, although the owner holds a group.
    for (const kind of ["prod", "test", "dev"]) assert.equal(load(kind).dgate, undefined);
    const off = load("prod").key;

    saveDgateEnabled(database.db, true);
    const on = load("prod");
    assert.notEqual(on.key, off, "the switch is a round input");
    for (const kind of ["prod", "test", "dev"])
      assert.deepEqual(load(kind).dgate, {
        id: "dgate",
        name: "Alibaba Cloud Agent Data Gateway (read-only)",
        url: DGATE_ENDPOINTS[1].url,
        transport: "streamable_http",
        authorization: `Bearer ${token}`,
        enabled: true,
        toolPolicy: "dgate",
      });
    // The assignee owns credentials once assigned; without a group of their own there is no shared fallback.
    await database.db.update(issues).set({ assigneeSubject: "assignee" }).where(eq(issues.id, ids.prod!));
    assert.equal(load("prod").dgate, undefined);
    assert.equal(load("test").dgate?.url, DGATE_ENDPOINTS[1].url);
    const unassigned = load("prod").key;
    await f.setGroup("assignee", 1, DGATE_ENDPOINTS[3].url, "fixture-dgate-assignee");
    const assigned = load("prod");
    assert.equal(assigned.dgate?.url, DGATE_ENDPOINTS[3].url);
    assert.notEqual(assigned.key, unassigned, "the owner's group enters by revision");
    // Another person's group is not this Issue's input.
    await f.setGroup("reporter", 2, DGATE_ENDPOINTS[2].url, token);
    assert.equal(load("prod").key, assigned.key);
    // The token never enters the key's inputs, only the revision does.
    await database.db.update(userCredentials).set({ dgateToken: "fixture-dgate-rotated" }).where(eq(userCredentials.subject, "assignee"));
    assert.equal(load("prod").key, assigned.key);

    saveDgateEnabled(database.db, false);
    assert.equal(load("prod").dgate, undefined);
    assert.notEqual(load("prod").key, assigned.key);
  } finally {
    await f.cleanup();
  }
});

test("a stored group outside the write rules fails the round instead of sending its token elsewhere", async () => {
  const f = await roundFixture();
  try {
    await f.setGroup("reporter", 1, "https://dgate.example.test/mcp/dgate", token);
    assert.equal(loadRoundInputs(f.database.db, f.ids.prod!).dgate, undefined, "switch off: not read");
    saveDgateEnabled(f.database.db, true);
    assert.throws(() => loadRoundInputs(f.database.db, f.ids.prod!), { message: "invalid_dgate_endpoint" });
    await f.setGroup("reporter", 2, DGATE_ENDPOINTS[0].url, "");
    assert.throws(() => loadRoundInputs(f.database.db, f.ids.prod!), { message: "invalid_dgate_token" });
  } finally {
    await f.cleanup();
  }
});

test("the system prompt describes Dgate only when the session registers it", () => {
  const context = {
    issueKey: "ISSUE-20261207-991",
    serviceKey: "orders",
    environmentKey: "prod",
    codemode: "off" as const,
    model: { provider: "fixture", modelId: "fixture", thinkingLevel: "off" as const },
    capabilities: [],
    canModifyCode: false,
  };
  assert.doesNotMatch(agentSystemPrompt(context, { environmentKind: "prod", mcpTools: false }), /mcp__dgate__/);
  const prompt = agentSystemPrompt(context, { environmentKind: "prod", mcpTools: false, dgateTools: true });
  assert.match(prompt, /mcp__dgate__exec_sql runs one read-only statement/);
  assert.match(prompt, /never accepts confirm/);
});
