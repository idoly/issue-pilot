import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createCapabilityTools } from "../../src/agent/service-query-tool.ts";
import { connectDatabase, queryDatabase, type ConnectDatabase, type DatabaseConnection } from "../../src/capabilities/database.ts";
import { applicationParameters, installApplicationParameters } from "../../src/configuration/parameters.ts";
import type { DatabaseTarget } from "../../src/domain/contracts.ts";
import { IssueWorkFileStore } from "../../src/workspace/work-files.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";

const orders: DatabaseTarget = { type: "mysql", host: "db.example.test", port: 3306, username: "reader", password: "fixture-secret", database: "orders" };
const billing: DatabaseTarget = { type: "postgres", host: "pg.example.test", port: 5432, username: "reader", password: "fixture-secret", database: "billing" };

/** A scripted connection: rows are delivered synchronously, as the drivers deliver parsed rows, unless the script waits. */
function fakeConnect(script: (sql: string, onColumns: (columns: string[]) => void, onRow: (row: unknown[]) => void, closed: Promise<void>) => Promise<void> | void) {
  const log: Array<{ target: DatabaseTarget; budget: { connectMs: number; statementMs: number }; sql?: string; ended?: "close" | "destroy" }> = [];
  const connect: ConnectDatabase = async (target, budget) => {
    const entry: (typeof log)[number] = { target, budget };
    log.push(entry);
    const ended = Promise.withResolvers<void>();
    const connection: DatabaseConnection = {
      async stream(sql, onColumns, onRow) {
        entry.sql = sql;
        await script(sql, onColumns, onRow, ended.promise);
      },
      close() {
        entry.ended ??= "close";
        ended.resolve();
      },
      destroy() {
        entry.ended ??= "destroy";
        ended.resolve();
      },
    };
    return connection;
  };
  return { connect, log };
}
const rejection = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

test("a read-only statement returns columns and rows inline and closes its own connection", async () => {
  const { connect, log } = fakeConnect((_sql, onColumns, onRow) => {
    onColumns(["id", "payload", "amount", "note"]);
    onRow([1, Buffer.from([0xca, 0xfe]), 12345678901234567890n, null]);
    onRow([2, Buffer.from("ok"), "3.10", "a,b"]);
  });
  const result = await queryDatabase({ database: "orders", sql: "SELECT id, payload, amount, note FROM orders;" }, [orders, billing], undefined, undefined, connect);
  assert.deepEqual(JSON.parse(result.content[0]!.text), {
    database: "orders",
    engine: "mysql",
    columns: ["id", "payload", "amount", "note"],
    rows: [
      [1, "\\xcafe", "12345678901234567890", null],
      [2, "\\x6f6b", "3.10", "a,b"],
    ],
    rowCount: 2,
  });
  assert.deepEqual(result.details, { provider: "database", database: "orders", engine: "mysql" });
  assert.equal(log.length, 1);
  assert.equal(log[0]!.sql, "SELECT id, payload, amount, note FROM orders");
  assert.equal(log[0]!.ended, "close");
  assert.deepEqual(log[0]!.budget, { connectMs: applicationParameters().capabilityConnectionMs, statementMs: applicationParameters().databaseExecutionMs });
});

test("unconfigured databases and statements that are not read-only fail before any connection", async () => {
  const { connect, log } = fakeConnect(() => assert.fail("no statement may run"));
  await assert.rejects(queryDatabase({ database: "payments", sql: "SELECT 1" }, [orders], undefined, undefined, connect), /database_not_authorized/);
  for (const sql of ["UPDATE orders SET paid = 1", "SELECT 1; DROP TABLE orders", "SELECT * FROM orders FOR UPDATE", "SELECT 1 -- note", "SELECT pg_sleep(10)"])
    await assert.rejects(queryDatabase({ database: "orders", sql }, [orders], undefined, undefined, connect), /database_query/);
  await assert.rejects(
    queryDatabase({ database: "orders", sql: "SELECT 1", export: { fileName: "rows.txt" } }, [orders], undefined, new IssueWorkFileStore(tmpdir(), "ISSUE-20261209-001"), connect),
    /database_export_csv_or_json_required/,
  );
  assert.equal(log.length, 0);
  // Stored rows are read without reparsing, so the real connector repeats the host-control check before any socket opens.
  await assert.rejects(connectDatabase({ ...orders, host: "127.0.0.1" }, { connectMs: 10, statementMs: 10 }), /database_target_not_allowed/);
});

test("rows beyond the inline budget stop the query and ask for export instead of truncating", async () => {
  let delivered = 0;
  const { connect, log } = fakeConnect((_sql, onColumns, onRow) => {
    onColumns(["value"]);
    for (let index = 0; index < 10_000; index += 1) {
      onRow(["x".repeat(1024)]);
      delivered += 1;
    }
  });
  await assert.rejects(queryDatabase({ database: "orders", sql: "SELECT value FROM events" }, [orders], undefined, undefined, connect), (error: Error) => {
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { error: "database_result_too_large_use_export" });
    return true;
  });
  assert.ok(delivered < 200, `stopped after ${delivered} rows`);
  assert.equal(log[0]!.ended, "destroy");
});

test("exports stream CSV and JSON into work files and a failed export keeps the previous file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-database-"));
  const key = "ISSUE-20261209-001";
  try {
    await claimIssueRoot(root, key);
    const files = new IssueWorkFileStore(root, key);
    const rows = [
      [1, 'say "hi"', null],
      [2, "line\nbreak", { nested: true }],
    ];
    const { connect } = fakeConnect((_sql, onColumns, onRow) => {
      onColumns(["id", "text", "extra"]);
      for (const row of rows) onRow(row);
    });
    const csv = await queryDatabase({ database: "orders", sql: "SELECT * FROM notes", export: { fileName: "notes.csv" } }, [orders], undefined, files, connect);
    const summary = JSON.parse(csv.content[0]!.text);
    assert.equal(summary.rowCount, 2);
    assert.equal(summary.export.format, "csv");
    assert.equal((csv.details as { fileName?: string }).fileName, "notes.csv");
    assert.equal(await readFile(path.join(issueRoot(root, key), "notes.csv"), "utf8"), 'id,text,extra\r\n1,"say ""hi""",\r\n2,"line\nbreak","{""nested"":true}"\r\n');
    await queryDatabase({ database: "orders", sql: "SELECT * FROM notes", export: { fileName: "notes.json" } }, [orders], undefined, files, connect);
    assert.deepEqual(JSON.parse(await readFile(path.join(issueRoot(root, key), "notes.json"), "utf8")), { columns: ["id", "text", "extra"], rows });

    await writeFile(path.join(issueRoot(root, key), "partial.csv"), "previous\n");
    const failing = fakeConnect((_sql, onColumns, onRow) => {
      onColumns(["id"]);
      onRow([1]);
      throw Object.assign(new Error("Unknown column 'missing' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", sqlState: "42S22" });
    });
    await assert.rejects(queryDatabase({ database: "orders", sql: "SELECT missing FROM notes", export: { fileName: "partial.csv" } }, [orders], undefined, files, failing.connect), (error: Error) => {
      assert.deepEqual(JSON.parse(JSON.stringify(error)), { error: "database_query_failed", sqlState: "42S22", message: "Unknown column 'missing' in 'field list'" });
      return true;
    });
    assert.equal(await readFile(path.join(issueRoot(root, key), "partial.csv"), "utf8"), "previous\n");
    assert.equal(failing.log[0]!.ended, "destroy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("driver failures become stable codes without credentials", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ code: "ER_ACCESS_DENIED_ERROR", sqlState: "28000", message: "Access denied for user 'reader'@'host' (using password: YES)" }, "database_authentication_failed"],
    [{ code: "28P01", severity: "FATAL", message: 'password authentication failed for user "reader"' }, "database_authentication_failed"],
    [{ code: "ECONNREFUSED", message: "connect ECONNREFUSED 10.0.0.1:3306" }, "database_connection_failed"],
    [{ code: "57014", severity: "ERROR", message: "canceling statement due to statement timeout" }, "database_query_timeout"],
    [{ code: "25006", severity: "ERROR", message: "cannot execute INSERT in a read-only transaction" }, "database_query_must_be_read_only"],
    [{ code: "42703", severity: "ERROR", message: 'column "missing" does not exist' }, "database_query_failed"],
  ];
  for (const [failure, code] of cases) {
    const { connect } = fakeConnect(() => {
      throw Object.assign(new Error(String(failure.message)), failure);
    });
    await assert.rejects(queryDatabase({ database: "billing", sql: "SELECT 1" }, [billing], undefined, undefined, connect), (error: Error) => {
      const body = JSON.parse(JSON.stringify(error));
      assert.equal(body.error, code);
      assert.doesNotMatch(JSON.stringify(body), /fixture-secret|using password|authentication failed for/);
      return true;
    });
  }
});

test("the statement deadline and user cancellation both close the connection", async () => {
  const original = applicationParameters();
  installApplicationParameters({ ...original, capabilityConnectionMs: 10, databaseExecutionMs: 40 });
  try {
    const waiting = fakeConnect(async (_sql, onColumns, _onRow, closed) => {
      onColumns(["id"]);
      await closed;
      throw Object.assign(new Error("Connection lost"), { code: "PROTOCOL_CONNECTION_LOST" });
    });
    await assert.rejects(queryDatabase({ database: "orders", sql: "SELECT SLEEP_FREE_WAIT FROM orders" }, [orders], undefined, undefined, waiting.connect), /database_query_timeout/);
    assert.equal(waiting.log[0]!.ended, "destroy");

    installApplicationParameters({ ...original, databaseExecutionMs: 60_000 });
    const controller = new AbortController();
    const cancelled = queryDatabase({ database: "orders", sql: "SELECT id FROM orders" }, [orders], controller.signal, undefined, waiting.connect);
    setTimeout(() => controller.abort(new Error("user_cancelled")), 20);
    await assert.rejects(cancelled, /user_cancelled/);
    assert.equal(waiting.log[1]!.ended, "destroy");
  } finally {
    installApplicationParameters(original);
  }
});

test("at most four queries hold connections at once; queued queries wait without connecting", async () => {
  let active = 0;
  let peak = 0;
  const release = Promise.withResolvers<void>();
  const { connect, log } = fakeConnect(async (_sql, onColumns) => {
    active += 1;
    peak = Math.max(peak, active);
    onColumns(["id"]);
    await release.promise;
    active -= 1;
  });
  const queries = Array.from({ length: 6 }, () => queryDatabase({ database: "orders", sql: "SELECT id FROM orders" }, [orders], undefined, undefined, connect));
  await delay(20);
  assert.equal(log.length, 4);
  release.resolve();
  for (const result of await Promise.allSettled(queries)) assert.equal(result.status, "fulfilled", result.status === "rejected" ? rejection(result.reason).message : "");
  assert.equal(peak, 4);
  assert.equal(log.length, 6);
});

test("service_query offers configured databases by name and returns database errors as JSON for the model", async () => {
  const { connect } = fakeConnect((sql, onColumns, onRow) => {
    if (sql.includes("missing")) throw Object.assign(new Error('relation "missing" does not exist'), { code: "42P01", severity: "ERROR" });
    onColumns(["n"]);
    onRow([1]);
  });
  const [tool] = createCapabilityTools(
    { serviceKey: "orders", environmentKey: "test", capabilities: ["database"] },
    {},
    { connectDatabase: connect, serviceScopes: [{ environmentKey: "test", serviceKey: "orders", serviceName: "Orders", config: {}, databases: [orders, billing] }] },
  );
  assert.ok(tool);
  const schema = JSON.stringify(tool.parameters);
  assert.match(schema, /"billing"/);
  assert.doesNotMatch(schema, /fixture-secret|db\.example\.test/);
  const result = await tool.execute("call-1", { environment: "test", service: "orders", capability: "database", database: "billing", sql: "SELECT 1 AS n" }, undefined, undefined, undefined as never);
  assert.deepEqual(result.structuredContent, { database: "billing", engine: "postgres", columns: ["n"], rows: [[1]], rowCount: 1 });
  assert.deepEqual(result.details, { provider: "database", database: "billing", engine: "postgres", environment: "test", service: "orders" });
  await assert.rejects(
    tool.execute("call-2", { environment: "test", service: "orders", capability: "database", database: "billing", sql: "SELECT * FROM missing" }, undefined, undefined, undefined as never),
    (error: Error) => {
      assert.deepEqual(JSON.parse(error.message), { error: "database_query_failed", sqlState: "42P01", message: 'relation "missing" does not exist' });
      return true;
    },
  );
  await assert.rejects(
    tool.execute("call-3", { environment: "test", service: "orders", capability: "database", database: "payments", sql: "SELECT 1" }, undefined, undefined, undefined as never),
    /invalid_service_query_input/,
  );
  // Without database targets in scope there is no database variant to offer.
  assert.deepEqual(
    createCapabilityTools(
      { serviceKey: "orders", environmentKey: "test", capabilities: ["database"] },
      {},
      { serviceScopes: [{ environmentKey: "test", serviceKey: "orders", serviceName: "Orders", config: {} }] },
    ),
    [],
  );
});
