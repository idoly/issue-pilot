import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { failsWith } from "../helpers/sqlite.ts";

for (const scenario of ["same", "conflict", "incomplete", "empty"])
  test(`shared DMS migration: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-shared-dms-migration-"));
    const db = openDatabase(path.join(root, "issues.db"));
    try {
      await migrateBefore(db, path.join(root, "migrations"), "0065_shared_dms_credentials");
      db.client.exec("INSERT INTO services(id,key,name,created_at,updated_at) VALUES ('s1','one','One',1,2),('s2','two','Two',1,2)");
      db.client.exec("INSERT INTO environments(id,key,name,kind,created_at,updated_at) VALUES ('test','test','Test','test',1,1),('prod','prod','Prod','prod',1,1)");
      const configs = [0, 1].map((index) => ({
        dms: {
          url: "https://dms.example.test/sse",
          authorization: scenario === "conflict" && index ? "Bearer other" : scenario === "incomplete" && index ? "" : "Bearer literal-token",
          databases: [{ instanceAlias: `alias-${index}`, schemaName: `schema-${index}`, instanceId: "1", instanceHost: "db", instancePort: "3306", databaseId: String(index + 1) }],
        },
        sls: { region: "cn-test", project: "project", logstores: ["*"] },
      }));
      if (scenario !== "empty")
        for (let i = 0; i < configs.length; i++)
          db.client
            .prepare("INSERT INTO service_deployments(id,service_id,environment_id,config,created_at,updated_at) VALUES (?,?,?,?,1,2)")
            .run(`d${i}`, `s${i + 1}`, i ? "prod" : "test", JSON.stringify(configs[i]));
      const before = db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all();
      const run = () => migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
      if (scenario === "conflict" || scenario === "incomplete") {
        assert.throws(run, failsWith(/CHECK constraint/));
        assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(), before);
        assert.ok(
          !db.client
            .prepare("PRAGMA table_info(application_settings)")
            .all()
            .some((row) => row.name === "shared_dms_credentials"),
        );
        configs[1]!.dms.authorization = "Bearer literal-token";
        db.client.prepare("UPDATE service_deployments SET config=? WHERE id='d1'").run(JSON.stringify(configs[1]));
      }
      run();
      const shared = db.client.prepare("SELECT shared_dms_credentials,shared_dms_revision FROM application_settings WHERE id=1").get();
      if (scenario === "empty") assert.equal(shared, undefined);
      else {
        assert.deepEqual(JSON.parse(String(shared!.shared_dms_credentials)), { url: "https://dms.example.test/sse", authorization: "Bearer literal-token" });
        assert.equal(shared!.shared_dms_revision, 0);
        const after = db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all();
        after.forEach((row, index) => {
          assert.deepEqual(JSON.parse(String(row.config)), { ...configs[index], dms: { databases: configs[index]!.dms.databases } });
          assert.equal(row.created_at, 1);
          assert.equal(row.updated_at, 2);
        });
        assert.deepEqual(
          db.client
            .prepare("SELECT revision FROM services ORDER BY id")
            .all()
            .map((row) => row.revision),
          [1, 1],
        );
        run();
        assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(), after);
      }
      assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.deepEqual(db.client.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
