import assert from "node:assert/strict";
import fs, { readdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { applicationSettings, userPreferences, dingtalkIssueImports, issues, mcpServices, serviceDeployments, subjects } from "../../src/db/schema.ts";
import type { McpConfiguration, McpConnector } from "../../src/mcp/client.ts";
import type { DingtalkRecord } from "../../src/mcp/dingtalk-contracts.ts";
import { createApiFixture, createService } from "./fixture.ts";

const recordUrl = "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table&rowId=one&viewId=ignored&token=fixture-private";
const fields = [
  ["title", "工单标题"],
  ["description", "工单描述"],
  ["owner", "开发人员（归档字段）"],
  ["status", "状态（归档字段）"],
  ["module", "对应模块"],
  ["number", "序号"],
  ["attachments", "附件"],
].map(([fieldId, fieldName]) => ({ fieldId, fieldName, type: fieldId === "number" ? "autoNumber" : fieldId === "attachments" ? "attachment" : "text" }));
async function fixture() {
  const state = {
    row: { recordId: "one", cells: { title: "Task", description: "Description", owner: "Other Person", status: { name: "待处理" }, module: "Orders", number: "EXT-one" } } as DingtalkRecord,
    fields,
    stats: undefined as unknown,
    beforeStats: undefined as (() => void) | undefined,
    calls: [] as Array<{ name: string; input: Record<string, unknown> }>,
    configurations: [] as McpConfiguration[],
    closed: 0,
    closeError: false,
    failConnection: false,
    beforeRecords: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
  };
  const connector: McpConnector = async (configuration, signal) => {
    state.configurations.push(configuration);
    if (state.failConnection) throw new Error("fixture-private-connection");
    return {
      list: async () => [],
      close: async () => {
        state.closed++;
        if (state.closeError) throw Object.assign(new Error("fixture-private-close"), { code: "EIO" });
      },
      call: async (name, input) => {
        state.calls.push({ name, input });
        if (name === "query_stats") {
          state.beforeStats?.();
          return { structuredContent: state.stats };
        }
        assert.ok(["get_tables", "query_records"].includes(name));
        if (name === "get_tables") return { structuredContent: { status: "success", data: { tables: [{ tableId: "table", fields: state.fields }] } } };
        await state.beforeRecords?.(signal);
        return { structuredContent: { status: "success", data: { records: (input.recordIds as string[]).includes(state.row.recordId) ? [structuredClone(state.row)] : [], nextCursor: "" } } };
      },
    };
  };
  const f = await createApiFixture({ dingtalkConnector: connector }),
    database = await openApplicationDatabase(f.databaseFile);
  const user = (await f.app.inject({ method: "GET", url: "/api/me" })).json();
  await database.db
    .insert(mcpServices)
    .values({ name: "dingtalk", transport: "streamable_http", url: "https://gateway.example.test/mcp?key=fixture-shared", authorization: "fixture-shared-header", enabled: true });
  const service = await createService(f.app, "Orders", ["prod", "dev"]);
  const payload = { url: recordUrl, serviceKey: service.key, workMode: "production_analysis", priority: "p2", startAgent: false };
  const submit = (overrides = {}, headers = { "x-issue-pilot-subject": user.subject }) => f.app.inject({ method: "POST", url: "/api/dingtalk/import", headers, payload: { ...payload, ...overrides } });
  return {
    ...f,
    state,
    database,
    user,
    payload,
    submit,
    async cleanup() {
      database.close();
      await f.cleanup();
    },
  };
}

test("direct record import includes the reporter note, ignores personnel and uses only the requested record", async () => {
  const f = await fixture();
  try {
    f.state.fields = [...fields, { fieldId: "note", fieldName: "提单人备注", type: "text" }];
    f.state.row.cells.note = [{ text: "仅在批量审批时出现" }, { text: "请核对审批记录" }];
    assert.equal((await f.app.inject({ method: "POST", url: "/api/dingtalk/preview", payload: {} })).statusCode, 404);
    const result = await f.submit();
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().status, "created");
    assert.equal(f.state.calls.filter((call) => call.name === "query_records").length, 1);
    const recordInput = f.state.calls.find((call) => call.name === "query_records")!.input;
    assert.deepEqual(recordInput.recordIds, ["one"]);
    assert.ok((recordInput.fieldIds as string[]).includes("note"));
    const [issue] = await f.database.db.select().from(issues);
    assert.equal(issue!.title, "EXT-one");
    assert.equal(issue!.assigneeSubject, f.user.subject);
    assert.match(issue!.description, /^Description\n\n### 提单人备注\n\n仅在批量审批时出现\n请核对审批记录\n\n钉钉来源：/);
    assert.doesNotMatch(issue!.description, /viewId|fixture-private/);
    assert.equal(f.engine.enqueued.length, 0);
    assert.equal(f.state.closed, 1);
  } finally {
    await f.cleanup();
  }
});

test("imports plain text from 提单人备注 without selecting other notes or rewriting a duplicate Issue", async () => {
  const f = await fixture();
  try {
    f.state.fields = [...fields, { fieldId: "reporter", fieldName: "提单人备注", type: "text" }, { fieldId: "developer", fieldName: "开发备注", type: "richText" }];
    Object.assign(f.state.row.cells, { reporter: "补充的复现条件", developer: "另一列的备注" });
    const first = await f.submit();
    assert.equal(first.json().status, "created");
    const ids = f.state.calls.find((call) => call.name === "query_records")!.input.fieldIds as string[];
    assert.ok(ids.includes("reporter"));
    assert.ok(!ids.includes("developer"));
    const [issue] = await f.database.db.select({ description: issues.description }).from(issues);
    assert.match(issue!.description, /### 提单人备注\n\n补充的复现条件\n\n钉钉来源：/);
    assert.doesNotMatch(issue!.description, /另一列的备注/);
    f.state.row.cells.reporter = "修改后的备注";
    const again = await f.submit();
    assert.equal(again.json().status, "existing");
    assert.equal(again.json().issueKey, first.json().issueKey);
    assert.deepEqual(await f.database.db.select({ description: issues.description }).from(issues), [issue]);
    assert.equal(f.state.calls.filter((call) => call.name === "query_records").length, 1);
  } finally {
    await f.cleanup();
  }
});

test("MCP dingtalk_import dispatches the same single-record workflow and duplicate result", async () => {
  const f = await fixture(),
    client = new Client({ name: "dingtalk-import-fixture", version: "1" });
  try {
    f.state.row.cells.status = { name: "开发中" };
    f.state.row.cells.owner = "Other Person";
    const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/mcp`), { requestInit: { headers: { "X-Issue-Pilot-Subject": f.user.subject } } }));
    const { startAgent: _start, priority: _priority, ...args } = f.payload;
    for (const status of ["created", "existing"]) {
      const response = await client.callTool({ name: "dingtalk_import", arguments: args });
      assert.equal(response.isError, undefined, JSON.stringify(response));
      const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      assert.equal(result.status, status);
      assert.equal(result.user.subject, f.user.subject);
    }
    assert.equal((await f.database.db.select().from(issues)).length, 1);
    assert.equal(f.engine.enqueued.length, 0);
    const invalid = await client.callTool({ name: "dingtalk_import", arguments: { ...args, url: "https://alidocs.dingtalk.com/i/nodes/base?sheetId=table" } });
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid), /invalid_dingtalk_record_url/);
  } finally {
    await client.close();
    await f.cleanup();
  }
});

test("MCP imports select an active handler while preserving caller identity and duplicate assignment", async () => {
  const f = await fixture(),
    client = new Client({ name: "dingtalk-assignee-fixture", version: "1" });
  try {
    await f.database.db.insert(subjects).values({ subject: "handler", displayName: "Handler", role: "developer" });
    const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/mcp`), { requestInit: { headers: { "X-Issue-Pilot-Subject": f.user.subject } } }));
    const listed = await client.listTools();
    const schema = listed.tools.find((tool) => tool.name === "dingtalk_import")!.inputSchema;
    assert.ok(schema.properties?.assigneeSubject);
    for (const assigneeSubject of ["handler", f.user.subject]) {
      const response = await client.callTool({ name: "dingtalk_import", arguments: { ...f.payload, assigneeSubject, startAgent: true } });
      assert.equal(response.isError, undefined, JSON.stringify(response));
      const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      assert.equal(result.status, assigneeSubject === "handler" ? "created" : "existing");
      assert.equal(result.user.subject, f.user.subject);
    }
    const [issue] = await f.database.db.select().from(issues);
    assert.equal(issue!.assigneeSubject, "handler");
    assert.equal(issue!.reporterSubject, f.user.subject);
    const [binding] = await f.database.db.select().from(dingtalkIssueImports);
    assert.equal(binding!.importedBy, f.user.subject);
    assert.equal(f.engine.enqueued.length, 1);
  } finally {
    await client.close();
    await f.cleanup();
  }
});

test("DingTalk imports validate the requested handler with the Issue creation rules", async () => {
  const f = await fixture();
  try {
    await f.database.db.insert(subjects).values([
      { subject: "inactive-handler", displayName: "Inactive", role: "developer", active: false },
      { subject: "test-handler", displayName: "Tester", role: "test" },
    ]);
    for (const assigneeSubject of ["missing-handler", "inactive-handler"]) {
      const result = await f.submit({ assigneeSubject });
      assert.equal(result.statusCode, 400, result.body);
      assert.equal(result.json().error, "invalid_subject");
    }
    const wrongRole = await f.submit({ workMode: "development_fix", assigneeSubject: "test-handler" });
    assert.equal(wrongRole.statusCode, 400, wrongRole.body);
    assert.equal(wrongRole.json().error, "issue_developer_owner_required");
    for (const assigneeSubject of [42, "", {}, []]) {
      const result = await f.submit({ assigneeSubject });
      assert.equal(result.statusCode, 400, result.body);
    }
    assert.equal((await f.database.db.select().from(issues)).length, 0);
    assert.equal((await f.database.db.select().from(dingtalkIssueImports)).length, 0);
    assert.equal(f.engine.enqueued.length, 0);
    const unassigned = await f.submit({ assigneeSubject: null });
    assert.equal(unassigned.statusCode, 200, unassigned.body);
    const [issue] = await f.database.db.select().from(issues);
    assert.equal(issue!.assigneeSubject, null);
    assert.equal(issue!.reporterSubject, f.user.subject);
  } finally {
    await f.cleanup();
  }
});

test("handler changes during DingTalk reads are checked again before Issue creation", async () => {
  const f = await fixture();
  try {
    await f.database.db.insert(subjects).values({ subject: "handler", role: "developer" });
    f.state.beforeRecords = async () => {
      await f.database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, "handler"));
    };
    const result = await f.submit({ assigneeSubject: "handler" });
    assert.equal(result.statusCode, 400, result.body);
    assert.equal(result.json().error, "invalid_subject");
    assert.equal((await f.database.db.select().from(issues)).length, 0);
    assert.equal((await f.database.db.select().from(dingtalkIssueImports)).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("concurrent and repeated record imports return the existing Issue without replaying Agent startup", async () => {
  const f = await fixture();
  try {
    const results = await Promise.all([f.submit({ startAgent: true }), f.submit({ startAgent: true })]);
    for (const result of results) assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(results.map((result) => result.json().status).sort(), ["created", "existing"]);
    assert.equal((await f.database.db.select().from(issues)).length, 1);
    assert.equal((await f.database.db.select().from(dingtalkIssueImports)).length, 1);
    const calls = f.state.calls.length;
    const repeated = await f.submit();
    assert.equal(repeated.json().status, "existing");
    assert.equal(f.state.calls.length, calls);
    assert.equal(f.engine.enqueued.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("table links and client field mappings are rejected; all personnel and statuses can import", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.submit({ url: "https://alidocs.dingtalk.com/i/nodes/base?sheetId=table" })).json().error, "invalid_dingtalk_record_url");
    assert.equal((await f.submit({ columns: { title: "title" } })).json().error, "invalid_dingtalk_import");
    f.state.row.cells.status = { name: "开发中" };
    assert.equal((await f.submit()).json().status, "created");
    assert.equal((await f.submit({ url: recordUrl.replace("rowId=one", "rowId=missing") })).json().error, "dingtalk_record_not_found");
    assert.equal((await f.database.db.select().from(issues)).length, 1);
  } finally {
    await f.cleanup();
  }
});

test("field mappings come from shared and personal database settings and support exact names and IDs", async () => {
  const f = await fixture();
  try {
    f.state.fields = [...fields, { fieldId: "custom-title", fieldName: "自定义标题", type: "text" }, { fieldId: "runtime-status", fieldName: "研发任务状态", type: "text" }];
    f.state.row.cells["custom-title"] = "Configured title";
    f.state.row.cells["runtime-status"] = { value: ["A待安排"] };
    await f.database.db.insert(applicationSettings).values({ id: 1, dingtalkFields: { title: "自定义标题", attachments: "" } });
    await f.database.db.insert(userPreferences).values({ subject: f.user.subject, dingtalk: { fields: { number: "" } } });
    const response = await f.submit();
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await f.database.db.select().from(issues))[0]!.title, "Configured title");
    const query = f.state.calls.find((call) => call.name === "query_records")!;
    assert.ok((query.input.fieldIds as string[]).includes("custom-title"));
    assert.ok(!(query.input.fieldIds as string[]).includes("runtime-status"));
    assert.ok(!f.state.calls.some((entry) => entry.name === "query_stats"));
  } finally {
    await f.cleanup();
  }
});

test("existing manual Issues are detected by exact title or external number", async () => {
  const f = await fixture();
  try {
    const existing = await f.app.inject({
      method: "POST",
      url: "/api/issues",
      payload: { title: "EXT-one", serviceKey: f.payload.serviceKey, workMode: "production_analysis", priority: "p2", description: "Manual", assigneeSubject: f.user.subject, ccSubjects: [] },
    });
    assert.equal(existing.statusCode, 201, existing.body);
    const response = await f.submit();
    assert.equal(response.json().status, "existing");
    assert.equal(response.json().issueKey, existing.json().id);
    assert.equal((await f.database.db.select().from(issues)).length, 1);
  } finally {
    await f.cleanup();
  }
});

test("manual matching stays within the requested service and environment", async () => {
  const f = await fixture();
  try {
    const otherService = await createService(f.app, "Inventory", ["prod"]);
    for (const [serviceKey, workMode] of [
      [otherService.key, "production_analysis"],
      [f.payload.serviceKey, "development_fix"],
    ] as const) {
      const manual = await f.app.inject({
        method: "POST",
        url: "/api/issues",
        payload: { title: "EXT-one", serviceKey, workMode, priority: "p2", description: "Manual", assigneeSubject: f.user.subject, ccSubjects: [] },
      });
      assert.equal(manual.statusCode, 201, manual.body);
    }
    const imported = await f.submit();
    assert.equal(imported.statusCode, 200, imported.body);
    assert.equal(imported.json().status, "created");
    assert.equal((await f.database.db.select().from(issues)).length, 3);
    f.state.row.recordId = "two";
    const invalid = await f.submit({ url: recordUrl.replace("rowId=one", "rowId=two"), serviceKey: "unknown" });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(invalid.json().error, "invalid_service_for_work_mode");
  } finally {
    await f.cleanup();
  }
});

test("multiple manual matches in one service and environment require an explicit decision", async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 2; index++) {
      const created = await f.app.inject({
        method: "POST",
        url: "/api/issues",
        payload: { title: "EXT-one", serviceKey: f.payload.serviceKey, workMode: f.payload.workMode, priority: "p2", description: "Manual", assigneeSubject: f.user.subject, ccSubjects: [] },
      });
      assert.equal(created.statusCode, 201, created.body);
    }
    const response = await f.submit();
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error, "dingtalk_manual_match_ambiguous");
    assert.equal((await f.database.db.select().from(issues)).length, 2);
  } finally {
    await f.cleanup();
  }
});

test("MCP connection closure failure is visible after a committed import and does not duplicate it", async () => {
  const f = await fixture();
  try {
    f.state.closeError = true;
    const response = await f.submit();
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().status, "created");
    assert.equal(response.json().connectionCleanup, "failed");
    assert.doesNotMatch(response.body, /fixture-private/);
    assert.equal((await f.database.db.select().from(issues)).length, 1);
    const repeated = await f.submit();
    assert.equal(repeated.json().status, "existing");
    assert.equal(repeated.json().connectionCleanup, undefined);
    assert.equal((await f.database.db.select().from(issues)).length, 1);
  } finally {
    await f.cleanup();
  }
});

test("a post-commit enqueue failure keeps the imported key even if the connection also fails to close", async (t) => {
  const f = await fixture();
  try {
    f.state.closeError = true;
    t.mock.method(f.engine, "enqueue", () => {
      throw new Error("fixture-private-enqueue");
    });
    const response = await f.submit({ startAgent: true });
    assert.equal(response.statusCode, 500);
    const rows = await f.database.db.select({ key: issues.key }).from(issues);
    assert.equal(rows.length, 1);
    assert.deepEqual(response.json(), { error: "issue_created_enqueue_unconfirmed", outcome: "committed", issueKey: rows[0]!.key });
    const retry = await f.submit({ startAgent: true });
    assert.equal(retry.json().status, "existing");
    assert.equal(retry.json().issueKey, rows[0]!.key);
    assert.equal(f.engine.enqueued.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("import and MCP closure failures retain both causes without exposing private details", async () => {
  const f = await fixture();
  try {
    f.state.closeError = true;
    f.state.row.recordId = "different";
    const response = await f.submit();
    assert.equal(response.statusCode, 500, response.body);
    assert.equal(response.json().error, "dingtalk_connection_close_failed");
    assert.doesNotMatch(response.body, /fixture-private/);
    assert.equal((await f.database.db.select().from(issues)).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("a different record sharing a title with an imported Issue is imported separately", async () => {
  const f = await fixture();
  try {
    const first = await f.submit();
    assert.equal(first.json().status, "created", first.body);
    f.state.row = { ...structuredClone(f.state.row), recordId: "two" };
    const second = await f.submit({ url: recordUrl.replace("rowId=one", "rowId=two") });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().status, "created");
    assert.notEqual(second.json().issueKey, first.json().issueKey);
    assert.deepEqual((await f.database.db.select().from(dingtalkIssueImports)).map((row) => row.recordId).sort(), ["one", "two"]);
  } finally {
    await f.cleanup();
  }
});

test("DingTalk reports a file missing from the record without downloading statistics URLs or restarting a duplicate", async (t) => {
  const f = await fixture();
  const url = "https://alidocs2.oss-cn-zhangjiakou.aliyuncs.com/card.md";
  const download = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    assert.equal(String(input), url);
    return new Response("card");
  });
  try {
    f.state.row.cells.attachments = [{ resourceId: "card", filename: "card.md", size: 4, url }];
    const group = (resourceId: string, name: string, size: number) => ({
      groupKeys: [
        { fieldId: "attachments", recordCount: 1, value: { dataType: "OBJECT", value: { data: JSON.stringify([{ resourceId, name, size, url: "/core/api/resources/fixture-private/detail" }]) } } },
      ],
    });
    f.state.stats = { data: { results: [group("prototype", "demo.html", 321), group("card", "card.md", 4)] } };
    const response = await f.submit({ startAgent: true });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().attachmentWarning, { status: "incomplete", missing: ["demo.html"] });
    assert.doesNotMatch(response.body, /fixture-private|prototype|aliyuncs/);
    const stats = f.state.calls.find((entry) => entry.name === "query_stats")!.input;
    assert.deepEqual(stats.filters, { operator: "and", operands: [{ operator: "eq", operands: ["number", "EXT-one"] }] });
    assert.deepEqual(JSON.parse(String(stats.group)), [{ fieldId: "attachments", groupType: "FIELD" }]);
    const detail = (await f.app.inject({ method: "GET", url: "/api/issues/" + response.json().issueKey })).json();
    assert.deepEqual(
      detail.attachments.map((a: { fileName: string }) => a.fileName),
      ["card.md"],
    );
    const calls = f.state.calls.length;
    assert.equal((await f.submit({ startAgent: true })).json().status, "existing");
    assert.equal(f.state.calls.length, calls);
    assert.equal(download.mock.callCount(), 1);
    assert.equal(f.engine.enqueued.length, 1);
  } finally {
    download.mock.restore();
    await f.cleanup();
  }
});

test("a filename group with one representative keeps both distinct attachments from the selected row", async (t) => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const base = "https://alidocs2.oss-cn-zhangjiakou.aliyuncs.com/";
  const name = "image.png";
  f.state.row.cells.attachments = [
    { resourceId: "a", filename: name, size: 3, url: base + "one" },
    { resourceId: "b", filename: name, size: 5, url: base + "other" },
  ];
  const data = JSON.stringify([{ resourceId: "b", name, size: 5 }]);
  f.state.stats = { data: { results: [{ groupKeys: [{ fieldId: "attachments", recordCount: 2, value: { value: { identifier: name, data } } }] }] } };
  const download = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => new Response(String(input).slice(base.length)));
  const result = await f.submit();
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().attachmentWarning, undefined);
  const url = "/api/issues/" + result.json().issueKey;
  const { attachments } = (await f.app.inject({ url })).json();
  const contents = [];
  for (const file of attachments) {
    assert.equal(file.fileName, name);
    contents.push((await f.app.inject({ url: url + "/attachments/" + file.id })).body);
  }
  assert.deepEqual(contents.sort(), ["one", "other"]);
  assert.equal(download.mock.callCount(), 2);
});

test("an unavailable attachment inventory warns on creation without losing the connection cleanup receipt", async () => {
  const f = await fixture();
  try {
    f.state.closeError = true;
    f.state.beforeStats = () => {
      throw new Error("fixture-private-permission");
    };
    const result = await f.submit();
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().status, "created");
    assert.equal(result.json().connectionCleanup, "failed");
    assert.deepEqual(result.json().attachmentWarning, { status: "unverified" });
    assert.doesNotMatch(result.body, /fixture-private/);
  } finally {
    await f.cleanup();
  }
});

test("cancelling the inventory check cannot turn into an import with a warning", async (t) => {
  const f = await fixture();
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  try {
    f.state.beforeStats = () => controller.abort();
    const response = await f.submit({ startAgent: true });
    assert.equal(response.statusCode, 408);
    assert.equal(f.state.closed, 1);
    assert.equal(f.engine.enqueued.length, 0);
    assert.deepEqual(await f.database.db.select().from(issues), []);
  } finally {
    t.mock.restoreAll();
    await f.cleanup();
  }
});

test("mixed linked and binary attachments preserve the link and download only files", async (t) => {
  const f = await fixture();
  const calls: string[] = [];
  const download = t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response("data");
  });
  try {
    const url = "https://alidocs2.oss-cn-zhangjiakou.aliyuncs.com/image.png";
    f.state.row.cells.attachments = [
      { isLink: true, type: "link", filename: "设计文档", url: "https://docs.example.test/design" },
      { resourceId: "image-1", filename: "one.png", size: 4, url },
      { resourceId: "image-2", filename: "two.png", size: 4, url },
    ];
    const result = await f.submit();
    assert.equal(result.statusCode, 200, result.body);
    const detail = (await f.app.inject({ method: "GET", url: `/api/issues/${result.json().issueKey}` })).json();
    assert.equal(detail.attachments.length, 2);
    assert.match(detail.description, /\[设计文档\]\(<https:\/\/docs\.example\.test\/design>\)/);
    assert.deepEqual(calls, [url, url]);
    for (const file of detail.attachments) assert.equal((await f.app.inject({ method: "GET", url: `/api/issues/${result.json().issueKey}/attachments/${file.id}` })).body, "data");
    const repeated = await f.submit();
    assert.equal(repeated.json().status, "existing");
    assert.equal(calls.length, 2);
  } finally {
    download.mock.restore();
    await f.cleanup();
  }
});

test("record attachments are downloaded and saved atomically; failure leaves an explicit retry possible", async (t) => {
  const f = await fixture();
  const download = t.mock.method(globalThis, "fetch", async () => new Response("bad", { status: 403 }));
  try {
    f.state.row.cells.attachments = [{ resourceId: "resource", filename: "evidence.txt", size: 4, url: "https://alidocs2.oss-cn-zhangjiakou.aliyuncs.com/file?signature=fixture-private" }];
    const failed = await f.submit();
    assert.equal(failed.statusCode, 502, failed.body);
    assert.equal(failed.json().error, "dingtalk_attachment_download_failed");
    assert.deepEqual(await f.database.db.select().from(issues), []);
    download.mock.mockImplementation(async () => new Response("data"));
    const response = await f.submit();
    assert.equal(response.statusCode, 200, response.body);
    const key = response.json().issueKey,
      detail = (await f.app.inject({ method: "GET", url: `/api/issues/${key}` })).json();
    assert.equal(detail.attachments.length, 1);
    const file = await f.app.inject({ method: "GET", url: `/api/issues/${key}/attachments/${detail.attachments[0].id}` });
    assert.equal(file.body, "data");
    assert.doesNotMatch(response.body, /fixture-private|aliyuncs/);
  } finally {
    download.mock.restore();
    await f.cleanup();
  }
});

test("import cleanup failures take precedence over cancellation without exposing private diagnostics", async (context) => {
  const f = await fixture();
  const controller = new AbortController();
  let cancelled = 0;
  context.mock.method(AbortSignal, "timeout", () => controller.signal);
  context.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
            throw new Error("fixture-private-download-cleanup");
          },
        }),
      ),
  );
  context.mock.method(fs, "mkdtemp", async () => {
    controller.abort();
    throw new Error("fixture-private-staging");
  });
  syncBuiltinESMExports();
  try {
    f.state.row.cells.attachments = [{ resourceId: "resource", filename: "evidence.txt", size: 4, url: "https://alidocs2.oss-cn-zhangjiakou.aliyuncs.com/file" }];
    const response = await f.submit();
    assert.equal(response.statusCode, 500, response.body);
    assert.doesNotMatch(response.body, /fixture-private/);
    assert.equal(cancelled, 1);
    assert.equal(f.state.closed, 1);
    assert.deepEqual(await f.database.db.select().from(issues), []);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await f.cleanup();
  }
});

test("source binding failure rolls back Issue and files and permits retry", async () => {
  const f = await fixture();
  try {
    f.database.client.exec("CREATE TRIGGER fail_dingtalk_import BEFORE INSERT ON dingtalk_issue_imports BEGIN SELECT RAISE(ABORT, 'fixture-private-failure'); END");
    const failed = await f.submit();
    assert.equal(failed.statusCode, 500);
    assert.doesNotMatch(failed.body, /fixture-private-failure/);
    assert.deepEqual(await f.database.db.select().from(issues), []);
    assert.deepEqual(await readdir(path.join(f.root, "workspaces")), []);
    f.database.client.exec("DROP TRIGGER fail_dingtalk_import");
    assert.equal((await f.submit()).json().status, "created");
  } finally {
    await f.cleanup();
  }
});

test("DingTalk reauthorizes work mode after the remote read", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  try {
    const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      resume = new Promise<void>((resolve) => {
        release = resolve;
      });
    f.state.beforeRecords = async () => {
      entered();
      await resume;
    };
    const pending = f.submit({ workMode: "development_fix" }).then((value) => value);
    await waiting;
    await f.database.db.update(subjects).set({ role: "product" }).where(eq(subjects.subject, f.user.subject));
    release();
    const response = await pending;
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().error, "developer_role_required");
    assert.deepEqual(await f.database.db.select().from(issues), []);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test("imports use the selected global DingTalk connection without falling back to another service", async () => {
  const f = await fixture();
  try {
    await f.database.db.insert(mcpServices).values({ name: "other-dingtalk", transport: "streamable_http", url: "https://other.example.test/mcp?key=other-fixture", enabled: true });
    const source = await f.app.inject({ method: "GET", url: "/api/dingtalk/source" });
    assert.equal(source.json().url, "");
    assert.equal("kind" in source.json().connection, false);
    assert.doesNotMatch(source.body, /other-fixture|fixture-shared/);
    f.state.failConnection = true;
    const response = await f.submit();
    assert.equal(response.json().error, "dingtalk_connection_failed");
    assert.equal(f.state.configurations.length, 1);
    assert.equal(new URL(f.state.configurations[0]!.url).searchParams.get("key"), "fixture-shared");
    assert.equal(f.state.configurations[0]!.authorization, "fixture-shared-header");
    f.state.failConnection = false;
    assert.equal((await f.submit()).json().status, "created");
    assert.equal(new URL(f.state.configurations[1]!.url).searchParams.get("key"), "fixture-shared");
  } finally {
    await f.cleanup();
  }
});

test("cancelling a record import closes the MCP session", { timeout: 10000 }, async () => {
  const f = await fixture();
  try {
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.state.beforeRecords = (signal) =>
      new Promise<void>((_resolve, reject) => {
        entered();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const address = await f.app.listen({ host: "127.0.0.1", port: 0 }),
      controller = new AbortController();
    const response = fetch(address + "/api/dingtalk/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-issue-pilot-subject": f.user.subject },
      body: JSON.stringify(f.payload),
      signal: controller.signal,
    });
    await waiting;
    controller.abort();
    await assert.rejects(response, (error) => error instanceof Error && error.name === "AbortError");
    await f.stop();
    assert.equal(f.state.closed, 1);
    assert.deepEqual(await f.database.db.select().from(issues), []);
  } finally {
    await f.cleanup();
  }
});

test("a deployment-owned connection is a service tool and never serves imports, even when a preference names it", async () => {
  const f = await fixture();
  try {
    const [deployment] = await f.database.db.select({ id: serviceDeployments.id }).from(serviceDeployments).limit(1);
    await f.database.db.delete(mcpServices).where(eq(mcpServices.name, "dingtalk"));
    await f.database.db.insert(mcpServices).values([
      { name: "dingtalk", transport: "streamable_http", url: "https://service.example.test/mcp?key=service-fixture", enabled: true, deploymentId: deployment!.id },
      { name: "service-import", transport: "streamable_http", url: "https://service.example.test/mcp?key=preferred-fixture", enabled: true, deploymentId: deployment!.id },
    ]);
    assert.deepEqual((await f.app.inject({ method: "GET", url: "/api/dingtalk/source" })).json().connection, { available: false, name: "dingtalk" });
    assert.equal((await f.submit()).json().error, "dingtalk_mcp_not_configured");
    await f.database.db.insert(userPreferences).values({ subject: f.user.subject, dingtalk: { source: { mcp: "service-import", url: recordUrl } } });
    assert.deepEqual((await f.app.inject({ method: "GET", url: "/api/dingtalk/source" })).json().connection, { available: false, name: "service-import" });
    assert.equal((await f.submit()).json().error, "dingtalk_mcp_not_configured");
    assert.deepEqual(f.state.configurations, []);
    assert.deepEqual(await f.database.db.select().from(issues), []);
  } finally {
    await f.cleanup();
  }
});
