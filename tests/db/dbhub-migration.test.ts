import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { openDatabase, type DatabaseConnection } from "../../src/db/client.ts";
import { environments, serviceDeployments, services } from "../../src/db/schema.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

const target = { host: "db.example.test", port: 3306, username: "reader@example", password: " literal p@ss:/?#% ", database: "orders" };
const migrationOptions = { migrationsFolder: path.resolve("drizzle") };

async function withOldSchema(run: (database: DatabaseConnection, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-dbhub-migration-"));
  const folder = path.join(root, "migrations");
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, folder, "0068_dbhub_targets");
    database.client.exec("PRAGMA foreign_keys = ON");
    await database.db.insert(environments).values([
      { id: "prod", key: "prod", name: "Production", kind: "prod" },
      { id: "test", key: "test", name: "Test", kind: "test" },
      { id: "dev", key: "dev", name: "Development", kind: "dev" },
    ]);
    await database.db.insert(services).values({ id: "service", key: "service", name: "Service", revision: 3 });
    await run(database, root);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function insertDeployment(database: DatabaseConnection, environment: string, config: unknown): Promise<void> {
  await database.db.insert(serviceDeployments).values({ id: environment, serviceId: "service", environmentId: environment, config: {} });
  database.client.prepare("UPDATE service_deployments SET config = ? WHERE id = ?").run(JSON.stringify(config), environment);
}

function insertHistoricalConnection(database: DatabaseConnection, row: { id: string; name: string; stdio: unknown }) {
  database.client
    .prepare("INSERT INTO mcp_services (id, name, url, transport, stdio, authorization, enabled, deployment_id, created_at, updated_at) VALUES (?, ?, '', 'stdio', ?, '', 1, 'prod', 1, 1)")
    .run(row.id, row.name, JSON.stringify(row.stdio));
}

async function state(database: DatabaseConnection) {
  return {
    deployments: database.client.prepare("SELECT * FROM service_deployments ORDER BY id").all(),
    services: database.client.prepare("SELECT * FROM services ORDER BY id").all(),
    connections: database.client.prepare("SELECT * FROM mcp_services ORDER BY id").all(),
    migrations: database.client.prepare("SELECT * FROM __drizzle_migrations ORDER BY id").all(),
  };
}

test("DBHub migration preserves target order, literal credentials, unrelated data and existing connections; repeated migration is inert", async () => {
  await withOldSchema(async (database, root) => {
    const through = path.join(root, "through-before-secret-retirement");
    const targets = [target, { ...target, host: "2001:db8::1", database: "audit" }];
    const historical = { mysql: [{ ...target, password: "private archived evidence" }] };
    await insertDeployment(database, "prod", { mysql: targets, redis: { historical: true } });
    await insertDeployment(database, "test", { dbhub: [{ ...target, type: "postgres", port: 5432 }] });
    await insertDeployment(database, "dev", { archivedDevelopment: historical });
    // The historical schema predates later columns such as owner_subject, so write the row as that schema had it.
    insertHistoricalConnection(database, {
      id: "dbhub-existing",
      name: "Existing DBHub",
      stdio: { command: "/fixture/node", args: ["/fixture/dbhub.js"], env: { DBHUB_DSN: "fixture-connection" } },
    });
    const before = await state(database);
    // Stop before 0082: this case verifies 0068 and the historical redis key that 0082 later removes.
    await migrateThrough(database, through, "0081_drop_issue_comments");
    const after = await state(database);
    const configs = Object.fromEntries(after.deployments.map((row) => [String(row.id), JSON.parse(String(row.config))]));
    assert.deepEqual(configs.prod, { dbhub: targets.map((value) => ({ ...value, type: "mysql" })), redis: { historical: true } });
    for (const id of ["test", "dev"])
      assert.deepEqual(
        after.deployments.find((row) => row.id === id),
        before.deployments.find((row) => row.id === id),
      );
    assert.equal(after.services[0]!.revision, 4);
    assert.deepEqual(after.connections, before.connections);
    await migrateThrough(database, through, "0081_drop_issue_comments");
    assert.deepEqual(await state(database), after);
    assert.equal(database.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(database.client.prepare("PRAGMA foreign_key_check").all(), []);
  });
});

test("empty historical MySQL arrays are removed without creating an active development configuration", async () => {
  await withOldSchema(async (database) => {
    await insertDeployment(database, "dev", { mysql: [], archivedDevelopment: { branch: "historical" } });
    migrate(database.db, migrationOptions);
    const [row] = (await state(database)).deployments;
    assert.deepEqual(JSON.parse(String(row!.config)), { archivedDevelopment: { branch: "historical" } });
  });
});

const invalidConfigurations = [
  { mysql: null },
  { mysql: {} },
  { mysql: [target], dbhub: [] },
  { mysql: [null] },
  { mysql: ["not-an-object"] },
  { mysql: [{ ...target, host: "user@db" }] },
  { mysql: [{ ...target, port: "3306" }] },
  { mysql: [{ ...target, password: "" }] },
  { mysql: [{ ...target, password: "nul\0secret" }] },
  { mysql: [{ ...target, unexpected: "preserve unknown fields" }] },
  { mysql: [target, target] },
];
for (const [index, config] of invalidConfigurations.entries())
  test(`DBHub migration rejects invalid/conflicting historical configuration ${index} atomically and permits retry after explicit correction`, async () => {
    await withOldSchema(async (database) => {
      await insertDeployment(database, "prod", { mysql: [target] });
      await insertDeployment(database, "test", config);
      const before = await state(database);
      assert.throws(
        () => migrate(database.db, migrationOptions),
        (error) => {
          assert.doesNotMatch(String(error), /literal p@ss/);
          return true;
        },
      );
      assert.deepEqual(await state(database), before);
      assert.deepEqual(database.client.prepare("SELECT name FROM sqlite_master WHERE name = '__dbhub_migration_guard'").all(), []);
      database.client.prepare("UPDATE service_deployments SET config = ? WHERE id = 'test'").run(JSON.stringify({ mysql: [target] }));
      migrate(database.db, migrationOptions);
      assert.equal((await state(database)).services[0]!.revision, 4);
    });
  });

for (const cause of ["development-target", "historical-command"] as const)
  test(`DBHub migration preserves unsafe ${cause} for owner inspection`, async () => {
    await withOldSchema(async (database) => {
      await insertDeployment(database, cause === "development-target" ? "dev" : "prod", { mysql: [target] });
      if (cause === "historical-command") insertHistoricalConnection(database, { id: "mysql-historical", name: "Historical", stdio: { command: "/unknown/command", args: [], env: {} } });
      const before = await state(database);
      assert.throws(() => migrate(database.db, migrationOptions));
      assert.deepEqual(await state(database), before);
    });
  });
