import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("adds an empty runtime configuration without changing the global model or codemode selection", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-runtime-migration-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0057_agent_runtime");
    db.client
      .prepare("INSERT INTO global_agent_configuration (id,provider,model,thinking_level,codemode,created_at,updated_at) VALUES (1,'existing-provider','existing-model','high','only',11,22)")
      .run();
    const original = db.client.prepare("SELECT * FROM global_agent_configuration").get()!;
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    const { runtime, api_key: apiKey, revision, ...retained } = db.client.prepare("SELECT * FROM global_agent_configuration").get()!;
    assert.deepEqual(JSON.parse(String(runtime)), {});
    assert.equal(apiKey, "");
    assert.equal(revision, 0);
    assert.deepEqual(retained, { ...original });
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
