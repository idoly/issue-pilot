import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("0072 removes only current SLS target names, preserves exact scopes and private history, and runs once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-sls-scope-migration-"));
  const folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0072_sls_scope_identity");
    db.client.exec("INSERT INTO services(id,key,name,revision,created_at,updated_at) VALUES ('s','orders','Orders',4,1,2),('u','unchanged','Unchanged',7,1,2)");
    db.client.exec("INSERT INTO environments(id,key,name,kind,created_at,updated_at) VALUES ('test','test','Test','test',1,2),('prod','prod','Prod','prod',1,2)");
    const scope = { region: "cn-hangzhou", project: "orders-project", logstores: ["orders"] };
    const config = {
      sls: {
        ...scope,
        targets: [
          { name: "test", ...scope },
          { name: "target-1", ...scope, logstores: ["gateway"] },
        ],
      },
      dms: { databases: [{ instanceAlias: "ACTUAL-INSTANCE", schemaName: "orders" }] },
      archivedDevelopment: { sls: { targets: [{ name: "historical", ...scope }] } },
    };
    for (const [id, env, value] of [
      ["d1", "test", config],
      ["d2", "prod", config],
    ] as const) {
      db.client.prepare("INSERT INTO service_deployments(id,service_id,environment_id,config,created_at,updated_at) VALUES (?,'s',?,?,1,2)").run(id, env, JSON.stringify(value));
    }
    db.client.prepare("INSERT INTO service_deployments(id,service_id,environment_id,config,created_at,updated_at) VALUES ('flat','u','test',?,1,2)").run(JSON.stringify({ sls: scope }));
    const untouched = db.client.prepare("SELECT * FROM service_deployments WHERE id='flat'").all();
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    for (const row of db.client.prepare("SELECT config,created_at FROM service_deployments WHERE service_id='s' ORDER BY id").all()) {
      assert.deepEqual(JSON.parse(String(row.config)), { ...config, sls: { ...scope, targets: [scope, { ...scope, logstores: ["gateway"] }] } });
      assert.equal(row.created_at, 1);
    }
    assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments WHERE id='flat'").all(), untouched);
    assert.deepEqual(
      db.client
        .prepare("SELECT revision FROM services ORDER BY id")
        .all()
        .map((row) => row.revision),
      [5, 7],
    );
    const beforeRetry = db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all();
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(), beforeRetry);
    assert.deepEqual(
      db.client
        .prepare("SELECT revision FROM services ORDER BY id")
        .all()
        .map((row) => row.revision),
      [5, 7],
    );
    assert.deepEqual(db.client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
