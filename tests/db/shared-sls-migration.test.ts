import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { failsWith } from "../helpers/sqlite.ts";

for (const conflict of [false, true])
  test(`shared SLS migration ${conflict ? "preserves conflicting credentials for inspection and can retry" : "consolidates one group and preserves every scope"}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-shared-sls-migration-"));
    const db = openDatabase(path.join(root, "issues.db"));
    try {
      await migrateBefore(db, path.join(root, "migrations"), "0064_shared_sls_credentials");
      db.client.exec("INSERT INTO services(id,key,name,created_at,updated_at) VALUES ('s1','one','One',1,2),('s2','two','Two',1,2)");
      db.client.exec("INSERT INTO environments(id,key,name,kind,created_at,updated_at) VALUES ('test','test','Test','test',1,1),('prod','prod','Prod','prod',1,1)");
      const configs = [0, 1].map((index) => ({
        sls: {
          accessKeyId: "shared-id",
          accessKeySecret: conflict && index ? "other-secret" : "shared-secret",
          region: "cn-test",
          project: `project-${index}`,
          logstores: index ? ["*"] : ["application"],
          targets: [{ name: `target-${index}`, region: "cn-test", project: `project-${index}`, logstores: ["application"] }],
        },
        dbhub: [{ type: "postgres", host: "db", port: 5432, username: "u", password: "p", database: "d" }],
      }));
      for (let i = 0; i < configs.length; i++)
        db.client
          .prepare("INSERT INTO service_deployments(id,service_id,environment_id,config,created_at,updated_at) VALUES (?,?,?,?,1,2)")
          .run(`d${i}`, `s${i + 1}`, i ? "prod" : "test", JSON.stringify(configs[i]));
      const before = db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all();
      const run = () => migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
      if (conflict) {
        assert.throws(run, failsWith(/CHECK constraint/));
        assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(), before);
        assert.ok(
          !db.client
            .prepare("PRAGMA table_info(application_settings)")
            .all()
            .some((row) => row.name === "shared_sls_credentials"),
        );
        configs[1]!.sls.accessKeySecret = "shared-secret";
        db.client.prepare("UPDATE service_deployments SET config=? WHERE id='d1'").run(JSON.stringify(configs[1]));
      }
      run();
      const shared = db.client.prepare("SELECT shared_sls_credentials,shared_sls_revision FROM application_settings WHERE id=1").get()!;
      assert.deepEqual(JSON.parse(String(shared.shared_sls_credentials)), { accessKeyId: "shared-id", accessKeySecret: "shared-secret" });
      assert.equal(shared.shared_sls_revision, 0);
      const after = db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all();
      after.forEach((row, index) => {
        const { accessKeyId: _id, accessKeySecret: _secret, ...scope } = configs[index]!.sls;
        // 0072 removes custom target names after 0064 consolidated the shared credentials.
        const targets = scope.targets.map(({ name: _name, ...target }) => target);
        assert.deepEqual(JSON.parse(String(row.config)), { ...configs[index], sls: { ...scope, targets } });
        assert.equal(row.created_at, 1);
        assert.ok(Number(row.updated_at) >= 2);
      });
      assert.deepEqual(
        db.client
          .prepare("SELECT revision FROM services ORDER BY id")
          .all()
          .map((row) => row.revision),
        [2, 2],
      );
      run();
      assert.deepEqual(db.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(), after);
      assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.deepEqual(db.client.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
