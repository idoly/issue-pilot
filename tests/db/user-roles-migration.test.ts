import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("migrates existing users to developers and defaults new users to product without creating credentials", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-role-migration-"));
  const migrationRoot = path.join(root, "migrations");
  const connection = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(connection, migrationRoot, "0045_user_roles_credentials");
    connection.client.exec("insert into subjects (subject, display_name, email, created_at, updated_at, active) values ('old', 'Old', 'old@example.test', 1, 1, 1)");
    migrate(connection.db, { migrationsFolder: path.resolve("drizzle") });
    assert.equal(connection.client.prepare("select role from subjects where subject='old'").get()!.role, "developer");
    connection.client.exec("insert into subjects (subject, created_at, updated_at) values ('new', 1, 1)");
    assert.equal(connection.client.prepare("select role from subjects where subject='new'").get()!.role, "product");
    assert.throws(() => connection.client.exec("update subjects set role='admin'"), /CHECK constraint/);
    assert.equal(connection.client.prepare("select count(*) count from user_credentials").get()!.count, 0);
    assert.equal(connection.client.prepare("pragma integrity_check").get()!.integrity_check, "ok");
    assert.equal(connection.client.prepare("pragma foreign_key_check").all().length, 0);
  } finally {
    connection.close();
    await rm(root, { recursive: true, force: true });
  }
});
