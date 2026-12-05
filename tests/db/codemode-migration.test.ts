import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("adds enabled codemode to the global Agent without changing its existing model", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-codemode-migration-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0056_agent_codemode");
    db.client.exec("INSERT INTO global_agent_configuration (id,provider,model,thinking_level,created_at,updated_at) VALUES (1,'existing-provider','existing-model','high',11,22)");
    const original = db.client.prepare("SELECT * FROM global_agent_configuration").get()!;
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    const migrated = db.client.prepare("SELECT * FROM global_agent_configuration").get()!;
    const retained = Object.fromEntries(Object.keys(original).map((key) => [key, migrated[key]]));
    assert.equal(migrated.codemode, "on");
    assert.deepEqual(retained, { ...original });
    assert.throws(() => db.client.exec("UPDATE global_agent_configuration SET codemode='invalid'"), /CHECK constraint/);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
