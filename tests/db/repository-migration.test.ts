import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("imports unique repository URLs and preserves binding IDs, branch rows and row order", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-repository-migration-"));
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, path.join(root, "migrations"), "0047_repository_catalog");
    db.client.exec("insert into services (id,key,name,description,created_at,updated_at) values ('s1','alpha','Alpha','',1,2),('s2','beta','Beta','',1,2)");
    db.client.exec("insert into environments (id,key,name,kind,created_at,updated_at) values ('test','test','Test','test',1,1)");
    db.client
      .prepare(
        "insert into service_repositories (id,service_id,alias,url,created_at,updated_at) values ('r1','s1','one','git@git.example.test:shared.git',1,2),('r2','s1','two','git@git.example.test:other.git',1,2),('r3','s2','three','git@git.example.test:shared.git',1,2)",
      )
      .run();
    db.client.exec("insert into service_deployments (id,service_id,environment_id,config,created_at,updated_at) values ('d1','s1','test','{}',1,2),('d2','s2','test','{}',1,2)");
    db.client
      .prepare(
        "insert into service_deployment_repositories (deployment_id,repository_id,base_branch,created_at,updated_at) values ('d1','r2','release',1,2),('d1','r1','main',1,2),('d2','r3','test',1,2)",
      )
      .run();
    const before = db.client.prepare("select rowid,* from service_repositories order by rowid").all();
    const branches = db.client.prepare("select rowid,* from service_deployment_repositories order by rowid").all();
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    // Migrations run with foreign keys off; the application enables them afterwards.
    db.client.exec("pragma foreign_keys = on");
    assert.deepEqual(db.client.prepare("select rowid,* from service_repositories order by rowid").all(), before);
    assert.deepEqual(db.client.prepare("select rowid,* from service_deployment_repositories order by rowid").all(), branches);
    assert.equal(db.client.prepare("select count(*) count from repositories").get()!.count, 2);
    db.client.exec("update repositories set url='git@git.example.test:new.git' where url='git@git.example.test:shared.git'");
    assert.equal(db.client.prepare("select count(*) count from service_repositories where url='git@git.example.test:new.git'").get()!.count, 2);
    assert.throws(() => db.client.exec("delete from repositories where url='git@git.example.test:new.git'"), /FOREIGN KEY/);
    assert.equal(db.client.prepare("pragma foreign_key_check").all().length, 0);
    assert.equal(db.client.prepare("pragma integrity_check").get()!.integrity_check, "ok");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
