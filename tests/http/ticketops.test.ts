import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { issueCredentialOwner } from "../../src/configuration/user-credentials.ts";
import { openDatabase } from "../../src/db/client.ts";
import { issueImports, issues, subjects } from "../../src/db/schema.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

const site = "https://ticket.example.test";
const token = "fixture-private-token";
const identity = { account_id: 10, person_id: null, display_name: "Alice", source_system: "token", permissions: [], menu_keys: [] };
const ticket = {
  ticket_no: "T-42",
  title: "退货失败",
  status: "pending",
  project: "仓储",
  description: "复现条件",
  attachments: [
    { name: "截图.png", object_key: "one/a&b", size: 3, url: "https://outside.example.test/?secret=fixture-private" },
    { name: "截图.png", object_key: "two", size: 3 },
  ],
  handler_flow: "fixture-private",
};
const bug = {
  id: 65,
  bug_no: "BUG-42",
  ticket_no: "T-42",
  title: "退货失败",
  steps: "第一步",
  actual: "报错",
  expected: "成功",
  evidence: [{ id: 9, name: "证据.txt", size: 4 }],
  events: ["fixture-private"],
};

async function fixture(t: TestContext) {
  const f = await createApiFixture();
  const database = openDatabase(f.databaseFile);
  t.after(async () => {
    database.close();
    await f.cleanup();
  });
  const { app } = f;
  const user = (await app.inject("/api/me")).json();
  const service = await createService(app, "Orders", ["prod", "test", "dev"]);
  const requests: URL[] = [];
  const state = {
    current: () => Response.json(identity),
    detail: () => Response.json(ticket),
    evidence: async () => new Response("data"),
    second: () => new Response("two"),
  };
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return original(input, init);
    requests.push(url);
    assert.equal(url.origin, site);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + token);
    assert.equal(headers.get("x-ticketops-client"), "ticketops-collaboration/2026.12.15");
    assert.ok(init?.signal);
    switch (url.pathname) {
      case "/api/users/current":
        return state.current();
      case "/api/tickets/T-42":
        return state.detail();
      case "/api/tickets/attachments/content":
        assert.equal(url.searchParams.get("ticket_no"), "T-42");
        if (url.searchParams.get("object_key") === "two") return state.second();
        assert.equal(url.searchParams.get("object_key"), "one/a&b");
        return new Response("one", { headers: { "content-type": "image/png" } });
      case "/api/bugs":
        return Response.json({ items: [url.searchParams.get("page") === "1" ? { id: 64, bug_no: "BUG-420" } : { id: 65, bug_no: "BUG-42" }], total: 2, page_size: 1 });
      case "/api/bugs/65":
        return Response.json(bug);
      case "/api/bugs/evidence/9":
        return state.evidence();
      default:
        return new Response("fixture-private", { status: 404 });
    }
  });
  const save = (ticketops: Record<string, unknown> = { mode: "replace", baseUrl: site + "/", token }, expectedRevision = 0) =>
    app.inject({ method: "PUT", url: "/api/me/credentials", headers: { "x-issue-pilot-subject": user.subject }, payload: { expectedRevision, ticketops } });
  const submit = (url: string, overrides = {}, subject = user.subject) =>
    app.inject({
      method: "POST",
      url: "/api/ticketops/import",
      headers: { "x-issue-pilot-subject": subject },
      payload: { url, serviceKey: service.key, workMode: "production_analysis", priority: "p1", startAgent: true, ...overrides },
    });
  return { ...f, user, save, submit, requests, state, db: database.db };
}

test("TicketOps credentials verify before save, stay personal and reject fallback identities and unsafe sites", async (t) => {
  const f = await fixture(t);
  for (const baseUrl of ["http://example.test", site + "/api", site + "/%41pi", site + "/%2fapi", site + "/?token", site + "#", "https://user:password@ticket.example.test"])
    assert.equal((await f.save({ mode: "replace", baseUrl, token })).json().error, "invalid_ticketops_site");
  assert.equal((await f.save({ mode: "replace", baseUrl: site, token: "Bearer " + token })).json().error, "invalid_ticketops_token");
  assert.equal((await f.submit("T-42")).json().error, "ticketops_not_configured");
  assert.equal(f.requests.length, 0);
  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().ticketops, { baseUrl: site, token });
  const source = await f.app.inject({ url: "/api/ticketops/source", headers: { "x-issue-pilot-subject": f.user.subject } });
  assert.equal(source.json().connection.available, true);
  assert.doesNotMatch(source.body, /fixture-private/);
  await f.db.insert(subjects).values({ subject: "other", role: "product" });
  assert.equal((await f.submit("T-42", {}, "other")).json().error, "ticketops_not_configured");
  assert.equal((await f.submit("T-42", { workMode: "development_fix" }, "other")).statusCode, 403);
  for (const invalid of ["https://outside.example.test/tickets/T-42", site + "/bugs/0", site + "/tickets/..", site + "/tickets/a%2Fb", site + "/tickets/T-42/more", site + "/api/tickets/T-42"]) {
    assert.equal((await f.submit(invalid)).json().error, "invalid_ticketops_url");
  }
  assert.equal(f.requests.length, 1);
  for (const current of [
    () => Response.json({ ...identity, source_system: " Header_Fallback " }),
    () => Response.json({ ...identity, permissions: null }),
    () => new Response("fixture-private", { status: 401 }),
    () => Response.redirect("https://outside.example.test/"),
    () => new Response("x".repeat(256 * 1024 + 1)),
  ]) {
    f.state.current = current;
    const failed = await f.save(undefined, 1);
    assert.equal(failed.json().error, "ticketops_identity_failed");
    assert.doesNotMatch(failed.body, /fixture-private/);
    assert.equal((await f.submit("T-42")).json().error, "ticketops_identity_failed");
  }
  assert.equal((await f.app.inject({ url: "/api/me/credentials", headers: { "x-issue-pilot-subject": f.user.subject } })).json().revision, 1);
  assert.equal((await f.save({ mode: "clear" }, 0)).statusCode, 409);
  assert.equal((await f.save({ mode: "clear" }, 1)).statusCode, 200);
  assert.equal((await f.app.inject({ url: "/api/ticketops/source", headers: { "x-issue-pilot-subject": f.user.subject } })).json().connection.available, false);
  assert.ok(f.requests.every((u) => u.pathname === "/api/users/current"));
});

test("TicketOps link and number create once under contention and preserve both same-name originals", async (t) => {
  const f = await fixture(t);
  await f.save();
  const results = await Promise.all([f.submit(site + "/tickets/T-42?from=fixture-private#attachments"), f.submit("T-42")]);
  assert.deepEqual(results.map((r) => r.json().status).sort(), ["created", "existing"]);
  const [issue] = f.db.select().from(issues).all();
  assert.equal(issue!.assigneeSubject, f.user.subject);
  assert.equal(issue!.title, "T-42 退货失败");
  assert.ok(!Object.hasOwn(issueCredentialOwner(f.db, issue!).credentials!, "ticketops"));
  assert.equal(issue!.priority, "p1");
  assert.match(issue!.description, /复现条件/);
  assert.ok(issue!.description.endsWith(site + "/tickets/T-42"));
  assert.doesNotMatch(issue!.description, /fixture-private/);
  const before = f.requests.filter((u) => u.pathname.endsWith("/content")).length;
  const duplicate = await f.submit("T-42", { assigneeSubject: null, workMode: "test_analysis" });
  assert.equal(duplicate.json().issueKey, issue!.key);
  assert.equal(duplicate.json().assignee.subject, f.user.subject);
  assert.equal(f.engine.enqueued.length, 1);
  assert.equal(f.requests.filter((u) => u.pathname.endsWith("/content")).length, before);
  const detail = (await f.app.inject("/api/issues/" + issue!.key)).json();
  const bodies = await Promise.all(detail.attachments.map(async (file: { id: string }) => (await f.app.inject("/api/issues/" + issue!.key + "/attachments/" + file.id)).body));
  assert.deepEqual(bodies.sort(), ["one", "two"]);
  assert.deepEqual(
    (await readdir(path.join(f.root, "control"))).filter((name) => name.startsWith("attachment-upload-")),
    [],
  );
});

test("Bug number uses exact paged results, canonicalizes the detail link and only downloads report evidence", async (t) => {
  const f = await fixture(t);
  await f.save();
  const imported = await f.submit("BUG-42");
  assert.equal(imported.statusCode, 200, imported.body);
  const duplicate = await f.submit(site + "/bugs/65?from=/bugs");
  assert.equal(duplicate.json().status, "existing");
  assert.equal(duplicate.json().issueKey, imported.json().issueKey);
  assert.equal(f.requests.filter((u) => u.pathname === "/api/bugs/evidence/9").length, 1);
  const issue = f.db.select().from(issues).get()!;
  assert.equal(issue.title, "BUG-42 退货失败");
  assert.match(issue.description, /第一步[\s\S]*报错[\s\S]*成功/);
  assert.doesNotMatch(issue.description, /fixture-private/);
  assert.equal(f.db.select().from(issueImports).get()!.sourceUrl, site + "/bugs/65");
  assert.equal((await f.submit("BUG-4")).json().error, "ticketops_record_not_found");
  // Identical business titles for distinct imported sources are not manual duplicates.
  assert.equal((await f.submit("T-42")).json().status, "created");
});

test("failed download rolls back staging, retry warns about external-only files without following their links", async (t) => {
  const f = await fixture(t);
  await f.save();
  f.state.second = () => new Response("truncated");
  assert.equal((await f.submit("T-42")).json().error, "ticketops_attachment_size_changed");
  assert.deepEqual(f.db.select().from(issues).all(), []);
  assert.deepEqual(f.db.select().from(issueImports).all(), []);
  assert.deepEqual(
    (await readdir(path.join(f.root, "control"))).filter((name) => name.startsWith("attachment-upload-")),
    [],
  );
  f.state.detail = () => Response.json({ ...ticket, attachments: [ticket.attachments[0], { name: "外部文档", url: "https://outside.example.test/" }] });
  const retry = await f.submit("T-42");
  assert.deepEqual(retry.json().attachmentWarning, { status: "incomplete", missing: ["外部文档"] });
  assert.equal(f.engine.enqueued.length, 1);
  assert.ok(f.requests.every((u) => u.origin === site));
});

test("cancelling between attachments rolls back every pending original", async (t) => {
  const f = await fixture(t);
  await f.save();
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  f.state.second = () => {
    controller.abort();
    return new Response("two");
  };
  const response = await f.submit("T-42");
  assert.equal(response.statusCode, 408, response.body);
  assert.deepEqual(f.db.select().from(issues).all(), []);
  assert.deepEqual(
    (await readdir(path.join(f.root, "control"))).filter((name) => name.startsWith("attachment-upload-")),
    [],
  );
  assert.deepEqual(f.engine.enqueued, []);
});

test("clearing the credential during evidence download prevents creation and cleans staging", async (t) => {
  const f = await fixture(t);
  await f.save();
  f.state.evidence = async () => {
    assert.equal((await f.save({ mode: "clear" }, 1)).statusCode, 200);
    return new Response("data");
  };
  assert.equal((await f.submit(site + "/bugs/65")).json().error, "configuration_changed");
  assert.deepEqual(f.db.select().from(issues).all(), []);
  assert.deepEqual(
    (await readdir(path.join(f.root, "control"))).filter((name) => name.startsWith("attachment-upload-")),
    [],
  );
});

test("TicketOps manual matching is local to the service and environment and never guesses among candidates", async (t) => {
  const f = await fixture(t);
  await f.save();
  await createIssue(f.app, "orders", "test", "T-42");
  const match = await createIssue(f.app, "orders", "prod", "退货失败");
  assert.equal((await f.submit("T-42")).json().issueKey, match.id);
  await createIssue(f.app, "orders", "prod", "T-42");
  assert.equal((await f.submit("T-42")).json().error, "ticketops_manual_match_ambiguous");
  assert.ok(!f.requests.some((u) => u.pathname.endsWith("/content")));
});

test("inbound MCP uses the same TicketOps import with its caller and no automatic Agent start", async (t) => {
  const f = await fixture(t);
  await f.save();
  const client = new Client({ name: "ticketops-fixture", version: "1" });
  const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(address + "/mcp")));
    const result = await client.callTool({ name: "ticketops_import", arguments: { url: "T-42", serviceKey: "orders", workMode: "production_analysis" } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
    assert.equal(f.db.select().from(issues).get()!.priority, "p2");
    assert.deepEqual(f.engine.enqueued, []);
  } finally {
    await client.close();
  }
});
