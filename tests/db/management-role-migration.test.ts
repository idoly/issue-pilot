import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("grants global management only to the specified user without changing business roles or credentials", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-management-migration-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0058_management_role");
    for (const subject of ["yx4821@xianhengguoji.com", "other@example.test"]) {
      db.client.prepare("INSERT INTO subjects (subject,display_name,role,active,created_at,updated_at) VALUES (?, '严欣', 'developer', 1, 11, 22)").run(subject);
      db.client.prepare("INSERT INTO user_credentials (subject,model_api_keys,git_private_key,updated_at) VALUES (?, '{\"fixture\":\"private-token\"}', 'private-key', 33)").run(subject);
    }
    const credentials = db.client
      .prepare("SELECT * FROM user_credentials ORDER BY subject")
      .all()
      .map(({ model_api_keys: _modelApiKeys, ...row }) => row);
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    const users = db.client.prepare("SELECT subject,role,is_admin,created_at,updated_at FROM subjects ORDER BY subject").all();
    assert.equal(users[0]!.role, "developer");
    assert.equal(users[0]!.is_admin, 0);
    assert.equal(users[0]!.updated_at, 22);
    assert.equal(users[1]!.role, "developer");
    assert.equal(users[1]!.is_admin, 1);
    assert.equal(users[1]!.created_at, 11);
    const migrated = db.client.prepare("SELECT * FROM user_credentials ORDER BY subject").all();
    // Later migrations add an empty personal model group without a global model to derive it from, 0082 removes the
    // retired per-provider keys after their offline export, and 0086 drops the personal Dgate columns that 0085 added.
    assert.ok(migrated.every((row) => row.model_credentials === null && row.ticketops === null && !("dgate_endpoint" in row) && !("dgate_token" in row)));
    assert.equal(
      migrated.some((row) => "model_api_keys" in row),
      false,
    );
    assert.deepEqual(
      migrated.map(({ revision: _revision, model_credentials: _model, ticketops: _ticketops, ...row }) => row),
      credentials,
    );
    assert.throws(() => db.client.exec("UPDATE subjects SET role='admin'"), /CHECK constraint/);
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    assert.deepEqual(db.client.prepare("SELECT subject,role,is_admin,created_at,updated_at FROM subjects ORDER BY subject").all(), users);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
