import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { applicationParameters, installApplicationParameters } from "../../src/configuration/parameters.ts";
import { buildApi } from "../../src/http/api.ts";
import { modelCatalog, TestAgentController } from "./fixture.ts";

const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };

async function withApi(run: (app: Awaited<ReturnType<typeof buildApi>>) => Promise<void>, sync?: () => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-operational-"));
  const databaseFile = path.join(root, "issues.db");
  const original = applicationParameters();
  const app = await buildApi({ stateRoot: root, databaseFile, engine: new TestAgentController(databaseFile), modelCatalog, logger: false, ...(sync ? { applyIssueSandboxNetwork: sync } : {}) });
  try {
    await run(app);
  } finally {
    await app.close();
    installApplicationParameters(original);
    await rm(root, { recursive: true, force: true });
  }
}

test("a sandbox network sync failure after the parameter commit reports the committed outcome", async () => {
  const syncs: string[][] = [];
  await withApi(
    async (app) => {
      const response = await app.inject({ method: "PUT", url: "/api/config/parameters", headers, payload: { expectedRevision: 0, overrides: { networkAllowedDomains: ["registry.example.test"] } } });
      assert.equal(response.statusCode, 500, response.body);
      assert.deepEqual(response.json(), { error: "issue_sandbox_network_sync_failed", outcome: "committed" });
      // The sync ran after the new values were installed, and the save is durable rather than rolled back.
      assert.deepEqual(syncs, [["registry.example.test"]]);
      const state = (await app.inject({ method: "GET", url: "/api/config/parameters" })).json();
      assert.equal(state.revision, 1);
      assert.deepEqual(state.overrides, { networkAllowedDomains: ["registry.example.test"] });
      assert.deepEqual(applicationParameters().networkAllowedDomains, ["registry.example.test"]);
      // Unchanged network lists do not retry the sync.
      const other = await app.inject({
        method: "PUT",
        url: "/api/config/parameters",
        headers,
        payload: { expectedRevision: 1, overrides: { networkAllowedDomains: ["registry.example.test"], maxConcurrentIssues: 2 } },
      });
      assert.equal(other.statusCode, 200, other.body);
      assert.equal(syncs.length, 1);
    },
    async () => {
      syncs.push([...applicationParameters().networkAllowedDomains]);
      throw new Error("sandbox_update_failed");
    },
  );
});

test("health probes the open database connection and reports 503 once it is closed", async () => {
  await withApi(async (app) => {
    const clients = new Set<DatabaseSync>();
    const prepare = DatabaseSync.prototype.prepare;
    const probe = mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
      clients.add(this);
      return prepare.apply(this, args);
    });
    try {
      const healthy = await app.inject({ method: "GET", url: "/health" });
      assert.equal(healthy.statusCode, 200);
      assert.deepEqual(healthy.json(), { ok: true });
    } finally {
      probe.mock.restore();
    }
    // Only the application's connection served the probe; close it as a failed or shut-down connection would be.
    assert.equal(clients.size, 1);
    for (const client of clients) client.close();
    const unhealthy = await app.inject({ method: "GET", url: "/health" });
    assert.equal(unhealthy.statusCode, 503);
    assert.deepEqual(unhealthy.json(), { ok: false, error: "database_unavailable" });
    // Reopen so the application's own shutdown closes its connection once, as it would after a normal run.
    for (const client of clients) client.open();
  });
});

test("health activity reports only Agent counts and stays outside gateway identity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-activity-"));
  const databaseFile = path.join(root, "issues.db");
  const engine = new TestAgentController(databaseFile);
  const app = await buildApi({ stateRoot: root, databaseFile, engine, modelCatalog, logger: false, identity: "gateway" });
  try {
    const read = async () => {
      const response = await app.inject({ method: "GET", url: "/health/activity" });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers["cache-control"], undefined);
      return response.json();
    };
    assert.deepEqual(await read(), { running: 0, queued: 0 });
    for (const issueId of ["issue-running", "issue-queued", "issue-other"]) engine.running.add(issueId);
    engine.queued.add("issue-queued");
    const counts = await read();
    assert.deepEqual(counts, { running: 2, queued: 1 });
    assert.doesNotMatch(JSON.stringify(counts), /issue-/);
    // The gateway still guards every API route; only the health routes answer without an identity.
    assert.equal((await app.inject({ method: "GET", url: "/api/issues" })).statusCode, 401);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses browser-marked cross-site writes while reads and header-less clients stay available", async () => {
  await withApi(async (app) => {
    const blocked = await app.inject({ method: "POST", url: "/api/issues", headers: { ...headers, "sec-fetch-site": "cross-site" }, payload: {} });
    assert.equal(blocked.statusCode, 403);
    assert.deepEqual(blocked.json(), { error: "cross_site_request_refused" });
    for (const extra of [{ "sec-fetch-site": "same-site" }, { origin: "https://other.example.test" }, { origin: "null" }]) {
      const refused = await app.inject({ method: "POST", url: "/api/issues", headers: { ...headers, ...extra }, payload: {} });
      assert.equal(refused.statusCode, 403);
      assert.equal(refused.json().error, "cross_site_request_refused");
    }
    // A statistics refresh starts a full scan, so it is a write as well.
    const refreshFromElsewhere = await app.inject({ method: "POST", url: "/api/workspaces/stats/refresh", headers: { ...headers, "sec-fetch-site": "cross-site" } });
    assert.equal(refreshFromElsewhere.statusCode, 403);
    assert.equal(refreshFromElsewhere.json().error, "cross_site_request_refused");
    const sameOrigin = await app.inject({ method: "POST", url: "/api/issues", headers: { ...headers, "sec-fetch-site": "same-origin" }, payload: {} });
    assert.notEqual(sameOrigin.statusCode, 403);
    // Reads are not state-changing, and CLI/MCP clients send no Sec-Fetch-Site header.
    const read = await app.inject({ method: "GET", url: "/api/issues", headers: { ...headers, "sec-fetch-site": "cross-site" } });
    assert.equal(read.statusCode, 200);
    const headerless = await app.inject({ method: "POST", url: "/api/issues", headers, payload: {} });
    assert.notEqual(headerless.statusCode, 403);
  });
});

test("configuration reads queue behind an in-flight scope write, and shutdown waits for it before closing the database", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-operational-"));
  const databaseFile = path.join(root, "issues.db");
  const original = applicationParameters();
  const engine = new TestAgentController(databaseFile);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const engineClosed = Promise.withResolvers<void>();
  Object.assign(engine, { close: async () => engineClosed.resolve() });
  // A changed network allowlist synchronizes the sandbox inside the scope queue; hold the write there.
  const sync = async () => {
    entered.resolve();
    await gate.promise;
  };
  const app = await buildApi({ stateRoot: root, databaseFile, engine, modelCatalog, logger: false, applyIssueSandboxNetwork: sync });
  let stopped: Promise<unknown> | undefined;
  try {
    const write = app.inject({ method: "PUT", url: "/api/config/parameters", headers, payload: { expectedRevision: 0, overrides: { networkAllowedDomains: ["registry.example.test"] } } });
    await entered.promise;
    let readSettled = false;
    const read = app
      .inject({ method: "GET", url: "/api/config/parameters", headers })
      .then((response) => response.json<{ revision: number }>())
      .finally(() => {
        readSettled = true;
      });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(readSettled, false);
    // Shutdown closes the engine immediately before draining the scope queue, then closes the database.
    const settled: string[] = [];
    stopped = app.close().then(() => settled.push("closed"));
    const written = write.then((response) => {
      settled.push("write");
      return response;
    });
    await engineClosed.promise;
    assert.deepEqual(settled, []);
    gate.resolve();
    assert.equal((await written).statusCode, 200);
    assert.equal((await read).revision, 1);
    await stopped;
    assert.deepEqual(settled, ["write", "closed"]);
    const database = new DatabaseSync(databaseFile);
    try {
      assert.deepEqual({ ...database.prepare("SELECT parameters_revision AS revision FROM application_settings WHERE id = 1").get() }, { revision: 1 });
    } finally {
      database.close();
    }
  } finally {
    gate.resolve();
    await (stopped ?? app.close());
    installApplicationParameters(original);
    await rm(root, { recursive: true, force: true });
  }
});

test("request logging writes one line only for a failure status, a write or a slow non-stream read", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-request-log-"));
  const databaseFile = path.join(root, "issues.db");
  const lines: Array<Record<string, unknown>> = [];
  const stream = { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) };
  const app = await buildApi({ stateRoot: root, databaseFile, engine: new TestAgentController(databaseFile), modelCatalog, logger: { stream } });
  app.get("/fixture/slow", async () => {
    await delay(1000);
    return { ok: true };
  });
  const requestLines = () => lines.filter((line) => line.msg === "request completed" || line.msg === "request errored" || line.msg === "incoming request");
  try {
    assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
    assert.deepEqual(requestLines(), []);
    assert.equal((await app.inject({ url: "/api/missing?secret=1" })).statusCode, 404);
    const created = await app.inject({ method: "POST", url: "/api/repositories", headers, payload: { name: "logged", url: "https://example.test/logged.git", group: "other" } });
    assert.equal(created.statusCode, 201, created.body);
    // EventSource streams stay open for a page visit; only other slow reads are logged.
    await Promise.all([app.inject({ url: "/fixture/slow", headers: { accept: "text/event-stream" } }), app.inject({ url: "/fixture/slow" })]);
    const logged = requestLines().map(({ msg, method, route, statusCode, responseTime }) => ({ msg, method, route, statusCode, slow: typeof responseTime === "number" && responseTime >= 1000 }));
    assert.deepEqual(logged, [
      { msg: "request completed", method: "GET", route: "/api/missing", statusCode: 404, slow: false },
      { msg: "request completed", method: "POST", route: "/api/repositories", statusCode: 201, slow: false },
      { msg: "request completed", method: "GET", route: "/fixture/slow", statusCode: 200, slow: true },
    ]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
