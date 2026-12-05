import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";

import { constraintFailure } from "../../src/db/constraints.ts";
import { DomainError } from "../../src/domain/errors.ts";
import { writeBatch } from "../helpers/sqlite.ts";

test("translates driver constraint failures once and ignores codes embedded in query parameters", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-constraints-"));
  const client = new DatabaseSync(path.join(root, "constraints.db"));
  const db = drizzle({ client });
  const failure = async (statement: ReturnType<typeof sql>) => {
    try {
      await db.run(statement);
    } catch (error) {
      return error;
    }
    assert.fail("statement must fail");
  };
  try {
    client.exec("PRAGMA foreign_keys = ON");
    writeBatch(client, [
      "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT UNIQUE)",
      "CREATE TABLE child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parent(id), note TEXT)",
      "CREATE TRIGGER known BEFORE INSERT ON child WHEN new.note = 'known' BEGIN SELECT RAISE(ABORT, 'deployment_is_used_by_issues'); END",
      "CREATE TRIGGER unknown BEFORE INSERT ON child WHEN new.note = 'unknown' BEGIN SELECT RAISE(ABORT, 'fixture_write_failed'); END",
      "INSERT INTO parent VALUES (1, 'taken')",
    ]);
    const cases: Array<[ReturnType<typeof sql>, string | undefined]> = [
      [sql`INSERT INTO parent VALUES (2, ${"taken"})`, "conflict"],
      [sql`INSERT INTO parent VALUES (1, ${"other"})`, "conflict"],
      [sql`INSERT INTO child VALUES (1, 99, ${"plain"})`, "resource_in_use"],
      [sql`INSERT INTO child VALUES (2, 1, ${"known"})`, "deployment_is_used_by_issues"],
      [sql`INSERT INTO child VALUES (3, 1, ${"unknown"})`, undefined],
      // A parameter that spells a trigger code must not be mistaken for the trigger itself.
      [sql`INSERT INTO child VALUES (4, 1, ${"unknown"}), (5, 1, ${"SQLITE_CONSTRAINT: issue_deployment_required"})`, undefined],
    ];
    for (const [statement, code] of cases) {
      const translated = constraintFailure(await failure(statement));
      if (code === undefined) assert.equal(translated, undefined);
      else {
        assert.ok(translated instanceof DomainError);
        assert.equal(translated.code, code);
        assert.equal(translated.statusCode, 409);
      }
    }
    assert.equal(constraintFailure(new Error("UNIQUE constraint failed: parent.name")), undefined, "message text alone is not a constraint failure");
  } finally {
    client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed cleanup cannot turn a constraint failure into a retryable conflict", () => {
  const primary = Object.assign(new Error("UNIQUE constraint failed: parent.name"), { code: "ERR_SQLITE_ERROR", errcode: 2067, errstr: "constraint failed" });
  const cleanup = new Error("fixture_cleanup_failed");
  assert.equal(constraintFailure(primary)?.statusCode, 409);
  for (const combined of [new AggregateError([primary, cleanup], "operation_cleanup_failed"), new SuppressedError(cleanup, primary, "operation_cleanup_failed")]) {
    assert.equal(constraintFailure(combined), undefined);
    assert.equal(constraintFailure(new Error("outer_failure", { cause: combined })), undefined);
  }
});
