import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("backfills the prior repository groups without changing existing bindings, branches or revisions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-repository-groups-"));
  const folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0071_repository_groups");

    const examples = [
      ["git@example.test:digital-biz-projects/oms/fronts/order.git", "oms"],
      ["git@example.test:/digital-biz-projects/srm/srm-server.git", "srm"],
      ["https://example.test/DIGITAL-BIZ-PROJECTS/XHGJ-MALL/servers/cart.git", "mall"],
      ["ssh://git@example.test:2222/digital-biz-projects/mdm/servers/data.git", "mdm"],
      ["git@example.test:digital-biz-projects/crm/crm.git", "crm"],
      ["https://example.test/digital-biz-projects/iqs/iqs.git", "iqs"],
      ["git@example.test:digital-biz-projects/mpm/mpm.git", "mpm"],
      ["git@example.test:other/digital-biz-projects/mdm/app.git", "other"],
      ["git@example.test://digital-biz-projects/mdm/app.git", "other"],
      ["git@example.test:digital-biz-projects/mdm//app.git", "other"],
      ["https://example.test/digital-biz-projects/mall/shop.git", "other"],
      ["https://example.test/digital-biz-projects/crm.git", "other"],
    ] as const;
    for (const [index, [url]] of examples.entries()) {
      db.client.prepare("INSERT INTO repositories (id, name, url, revision, created_at, updated_at) VALUES (?, ?, ?, 4, 10, 11)").run(`r${index}`, `Repo ${index}`, url);
    }
    db.client.exec("INSERT INTO services (id,key,name,description,created_at,updated_at) VALUES ('s','order','Order','',10,11)");
    db.client.exec("INSERT INTO environments (id,key,name,kind,created_at,updated_at) VALUES ('test','test','Test','test',10,11)");
    db.client.exec("INSERT INTO service_deployments (id,service_id,environment_id,config,created_at,updated_at) VALUES ('d','s','test','{}',10,11)");
    db.client.prepare("INSERT INTO service_repositories (id,service_id,alias,url,created_at,updated_at) VALUES ('b','s','order',?,10,11)").run(examples[0][0]);
    db.client.exec("INSERT INTO service_deployment_repositories (deployment_id,repository_id,base_branch,created_at,updated_at) VALUES ('d','b','release',10,11)");
    const unchangedQueries = ["SELECT id,name,url,revision,created_at,updated_at FROM repositories ORDER BY id", "SELECT * FROM service_repositories", "SELECT * FROM service_deployment_repositories"];
    const before = unchangedQueries.map((sql) => db.client.prepare(sql).all());
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    assert.deepEqual(
      unchangedQueries.map((sql) => db.client.prepare(sql).all()),
      before,
    );
    const rows = db.client.prepare("SELECT url, repository_group FROM repositories ORDER BY rowid").all();
    assert.deepEqual(
      rows.map((row) => [row.url, row.repository_group]),
      examples,
    );
    db.client.exec("UPDATE repositories SET repository_group = 'my team' WHERE id = 'r0'");
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    assert.equal(db.client.prepare("SELECT repository_group FROM repositories WHERE id = 'r0'").get()!.repository_group, "my team");
    assert.deepEqual(db.client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
