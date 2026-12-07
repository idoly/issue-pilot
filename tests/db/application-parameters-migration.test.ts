import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { applicationParameterDefaults, loadApplicationParameterState } from "../../src/configuration/parameters.ts";

test("moves the saved Agent concurrency into validated parameters without losing other settings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-parameters-migration-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0069_application_parameters");
    db.client.exec('INSERT INTO application_settings (id,max_concurrent_issues,dingtalk_fields) VALUES (1,7,\'{"title":"序号"}\')');
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    const rows = db.client.prepare("SELECT id, parameters, parameters_revision, dingtalk_fields FROM application_settings").all();
    assert.deepEqual(JSON.parse(String(rows[0]!.parameters)), { maxConcurrentIssues: 7 });
    assert.equal(rows[0]!.parameters_revision, 1);
    assert.deepEqual(JSON.parse(String(rows[0]!.dingtalk_fields)), { title: "序号" });
    // 0082 drops the retired concurrency column after 0069 copied it into parameters.
    assert.equal(
      db.client
        .prepare("PRAGMA table_info('application_settings')")
        .all()
        .some((column) => column.name === "max_concurrent_issues"),
      false,
    );

    assert.equal((await loadApplicationParameterState(db.db)).values.maxConcurrentIssues, 7);
    assert.equal((await loadApplicationParameterState(db.db)).values.networkMode, "open");
    db.client.exec("UPDATE application_settings SET parameters = '{}' WHERE id = 1");
    assert.equal((await loadApplicationParameterState(db.db)).values.maxConcurrentIssues, applicationParameterDefaults.maxConcurrentIssues);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
