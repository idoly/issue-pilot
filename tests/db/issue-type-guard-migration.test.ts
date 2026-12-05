import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { failsWith } from "../helpers/sqlite.ts";
import { environments, serviceDeployments, services, subjects } from "../../src/db/schema.ts";

test("enforces the Issue type enum without rebuilding the table or trusting the retired default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-type-guard-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0070_issue_type_guard");
    await db.db.insert(subjects).values({ subject: "owner" });
    const [environment] = await db.db.insert(environments).values({ key: "prod", name: "Prod", kind: "prod" }).returning();
    const [service] = await db.db.insert(services).values({ key: "orders", name: "Orders", description: "" }).returning();
    await db.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: environment!.id, config: {} });
    // A pre-migration row written with the retired table default must block the upgrade instead of being coerced.
    db.client
      .prepare("INSERT INTO issues (id,key,title,type,service_id,environment_id,reporter_subject,created_at,updated_at) VALUES ('i1','ISSUE-20261105-001','Legacy','request',?,?,'owner',0,0)")
      .run(service!.id, environment!.id);
    assert.throws(() => migrate(db.db, { migrationsFolder: path.resolve("drizzle") }), failsWith(/CHECK constraint failed/));

    db.client.exec("UPDATE issues SET type = 'smart_analysis' WHERE id = 'i1'");
    db.client.exec("INSERT INTO issue_workspaces (issue_id,status,created_at,updated_at) VALUES ('i1','not_created',0,0)");
    migrate(db.db, { migrationsFolder: path.resolve("drizzle") });
    assert.throws(
      () =>
        db.client
          .prepare("INSERT INTO issues (id,key,title,type,service_id,environment_id,reporter_subject,created_at,updated_at) VALUES ('i2','ISSUE-20261105-002','Invalid','request',?,?,'owner',0,0)")
          .run(service!.id, environment!.id),
      /invalid_issue_type/,
    );
    // The table default is still the retired value, so an insert that omits the type now fails loudly.
    assert.throws(
      () =>
        db.client
          .prepare("INSERT INTO issues (id,key,title,service_id,environment_id,reporter_subject,created_at,updated_at) VALUES ('i3','ISSUE-20261105-003','Defaulted',?,?,'owner',0,0)")
          .run(service!.id, environment!.id),
      /invalid_issue_type/,
    );
    assert.throws(() => db.client.exec("UPDATE issues SET type = 'request' WHERE id = 'i1'"), /invalid_issue_type/);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
