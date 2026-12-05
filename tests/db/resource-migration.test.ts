import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

for (const invalid of [false, true])
  test(`resource migration ${invalid ? "rolls back incomplete credentials" : "deduplicates shared connections and preserves targets, environments and service tags"}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-resource-migration-"));
    const folder = path.join(root, "migrations");
    const db = openDatabase(path.join(root, "issues.db"));
    try {
      await migrateBefore(db, folder, "0050_resource_catalog");
      db.client.exec("insert into services (id,key,name,description,created_at,updated_at) values ('s1','alpha','Alpha','',1,2),('s2','beta','Beta','',1,2)");
      db.client.exec("insert into environments (id,key,name,kind,created_at,updated_at) values ('test','test','Test','test',1,1),('prod','prod','Prod','prod',1,1)");
      const config = (authorization = "Bearer shared") => ({
        dms: {
          url: "https://dms.example.test/sse",
          authorization,
          databases: [{ instanceAlias: "shared", schemaName: "orders", instanceId: "i1", instanceHost: "db.example.test", instancePort: "3306", databaseId: "42" }],
        },
        sls: { accessKeyId: "fixture-id", accessKeySecret: "fixture-secret", region: "cn-hangzhou", project: "shared", logstores: ["orders", "gateway"] },
        redis: { host: "redis.example.test", port: 6379, database: 0 },
      });
      const values = [config(invalid ? "" : "Bearer shared"), config(), config(), config("Bearer separate")];
      for (let index = 0; index < values.length; index++)
        db.client
          .prepare("insert into service_deployments (id,service_id,environment_id,config,created_at,updated_at) values (?,?,?,?,1,2)")
          .run(`d${index}`, index % 2 ? "s2" : "s1", index < 2 ? "test" : "prod", JSON.stringify(values[index]));
      const before = db.client.prepare("select * from service_deployments order by id").all();
      if (invalid) {
        await assert.rejects(migrateThrough(db, folder, "0051_issue_service_scopes"));
        assert.deepEqual(db.client.prepare("select * from service_deployments order by id").all(), before);
        assert.equal(db.client.prepare("select name from sqlite_master where name='resource_connections'").all().length, 0);
        return;
      }
      await migrateThrough(db, folder, "0051_issue_service_scopes");
      assert.equal(db.client.prepare("select count(*) n from resource_connections").get()!.n, 3);
      assert.equal(db.client.prepare("select count(*) n from resources").get()!.n, 7);
      const projections = db.client
        .prepare(
          "select d.id,d.service_id,d.environment_id,r.config as target,c.kind,c.config as connection from service_deployments d join resource_services t on t.service_id=d.service_id join resources r on r.id=t.resource_id and r.environment_id=d.environment_id join resource_connections c on c.id=r.connection_id order by d.id,c.kind,r.config",
        )
        .all();
      for (let index = 0; index < values.length; index++) {
        const rows = projections.filter((row) => row.id === `d${index}`);
        assert.equal(rows.length, 3);
        const dms = rows.find((row) => row.kind === "dms")!;
        assert.deepEqual(JSON.parse(String(dms.connection)), { url: values[index]!.dms.url, authorization: values[index]!.dms.authorization });
        assert.deepEqual(JSON.parse(String(dms.target)), values[index]!.dms.databases[0]);
        assert.deepEqual(
          rows
            .filter((row) => row.kind === "sls")
            .map((row) => JSON.parse(String(row.target)).logstore)
            .sort(),
          ["gateway", "orders"],
        );
      }
      const after = db.client.prepare("select * from service_deployments order by id").all();
      assert.deepEqual(
        after.map((row) => ({ ...row, config: JSON.stringify(JSON.parse(String(row.config)).redis) })),
        before.map((row) => ({ ...row, config: JSON.stringify(JSON.parse(String(row.config)).redis) })),
      );
      assert.ok(after.every((row) => !JSON.parse(String(row.config)).dms && !JSON.parse(String(row.config)).sls));
      assert.equal(db.client.prepare("pragma integrity_check").get()!.integrity_check, "ok");
      assert.deepEqual(db.client.prepare("pragma foreign_key_check").all(), []);
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
