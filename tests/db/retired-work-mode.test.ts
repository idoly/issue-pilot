import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("retired production data Issues and both history directions become investigation while preserving bindings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-retired-mode-")),
    migrations = path.join(root, "migrations"),
    source = path.resolve("drizzle");
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, migrations, "0062_retire_production_data");
    database.client.exec(`
      PRAGMA foreign_keys=ON;
      INSERT INTO subjects(subject,display_name,role,created_at,updated_at) VALUES('owner','Owner','developer',1,1);
      INSERT INTO environments(id,key,name,kind,created_at,updated_at) VALUES('prod','prod','Production','prod',1,1);
      INSERT INTO services(id,key,name,description,created_at,updated_at) VALUES('service','service','Service','',1,1);
      INSERT INTO service_deployments(id,service_id,environment_id,config,created_at,updated_at) VALUES('deployment','service','prod','{}',1,1);
      INSERT INTO issues(id,key,title,type,service_id,environment_id,reporter_subject,created_at,updated_at) VALUES('issue','ISSUE-20261022-001','Report','data_processing','service','prod','owner',1,1);
      INSERT INTO issue_workspaces(issue_id,status,created_at,updated_at) VALUES('issue','ready',1,1);
      INSERT INTO issue_pilot_sessions(issue_id,session_file,workspace_path,created_at,updated_at) VALUES('issue','/state/session.jsonl','/state/work',1,1);
      INSERT INTO issue_scope_transitions(id,issue_id,actor_subject,action,from_service_key,from_service_name,from_work_mode,to_service_key,to_service_name,to_work_mode,plan_hash,repositories,created_at)
      VALUES('transition','issue','owner','rebind','service','Service','production_data','service','Service','production_data','unchanged-plan','[]',1);
    `);
    migrate(database.db, { migrationsFolder: source });
    assert.deepEqual(
      database.client
        .prepare("SELECT id,type,updated_at FROM issues")
        .all()
        .map((row) => ({ ...row })),
      [{ id: "issue", type: "smart_analysis", updated_at: 1 }],
    );
    assert.deepEqual(
      database.client
        .prepare("SELECT from_work_mode,to_work_mode,plan_hash FROM issue_scope_transitions")
        .all()
        .map((row) => ({ ...row })),
      [{ from_work_mode: "production_analysis", to_work_mode: "production_analysis", plan_hash: "unchanged-plan" }],
    );
    assert.deepEqual(
      database.client
        .prepare("SELECT session_file,workspace_path FROM issue_pilot_sessions")
        .all()
        .map((row) => ({ ...row })),
      [{ session_file: "/state/session.jsonl", workspace_path: "/state/work" }],
    );
    assert.throws(() => database.client.exec("UPDATE issues SET type='data_processing'"), /retired_issue_type|invalid_issue_type/);
    assert.throws(() => database.client.exec("UPDATE issue_scope_transitions SET to_work_mode='production_data'"), /invalid_issue_work_mode/);
    assert.throws(
      () =>
        database.client.exec(
          "INSERT INTO issues(id,key,title,type,service_id,environment_id,reporter_subject,created_at,updated_at) VALUES('other','ISSUE-20261022-002','Other','data_processing','service','prod','owner',1,1)",
        ),
      /retired_issue_type|invalid_issue_type/,
    );
    assert.equal(database.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(database.client.prepare("PRAGMA foreign_key_check").all(), []);
    migrate(database.db, { migrationsFolder: source });
    assert.equal(database.client.prepare("SELECT count(*) AS count FROM issue_scope_transitions").get()!.count, 1);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
