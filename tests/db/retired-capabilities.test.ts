import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { applyServiceConfiguration, prepareServiceConfiguration } from "../../src/configuration/service-deployments.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { openDatabase } from "../../src/db/client.ts";
import { environments, repositories, serviceDeployments, services } from "../../src/db/schema.ts";

test("retiring adapters preserves private history and active switches while disabling known Playwright MCP", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-retired-upgrade-"));
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    database.client.exec(
      "CREATE TABLE capability_switches (key text PRIMARY KEY,enabled integer NOT NULL,updated_at integer NOT NULL); CREATE TABLE mcp_services (id text PRIMARY KEY,name text,stdio text,enabled integer,updated_at integer); CREATE TABLE service_deployments (id text PRIMARY KEY,config text);",
    );
    for (const key of ["nacos", "db", "redis", "mq", "es", "dms", "sls"]) database.client.prepare("INSERT INTO capability_switches VALUES(?,?,100)").run(key, key === "dms" ? 0 : 1);
    database.client.prepare("INSERT INTO mcp_services VALUES('browser','Browser',?,1,100)").run(JSON.stringify({ command: "npx", args: ["-y", "@playwright/mcp@0.0.83"] }));
    database.client.prepare("INSERT INTO mcp_services VALUES('mysql','mysql',?,1,100)").run(JSON.stringify({ command: "npx", args: ["-y", "@benborla29/mcp-server-mysql@2.0.9"] }));
    const historical = JSON.stringify({ db: { databases: [{ url: "mysql://legacy.example.test:3306/orders", password: "fixture-private-history" }] } });
    database.client.prepare("INSERT INTO service_deployments VALUES('deployment',?)").run(historical);
    database.client.exec(await readFile(path.resolve("drizzle/20261021000000_0059_retire_native_adapters/migration.sql"), "utf8"));
    const switches = database.client.prepare("SELECT key,enabled,updated_at FROM capability_switches ORDER BY key").all();
    assert.deepEqual(
      switches.map((row) => [row.key, row.enabled, row.updated_at]),
      [
        ["dms", 0, 100],
        ["sls", 1, 100],
      ],
    );
    const connections = database.client.prepare("SELECT id,enabled,updated_at FROM mcp_services ORDER BY id").all();
    assert.equal(connections[0]!.enabled, 0);
    assert.equal(connections[1]!.enabled, 1);
    assert.equal(connections[1]!.updated_at, 100);
    assert.equal(database.client.prepare("SELECT config FROM service_deployments").get()!.config, historical);
    assert.throws(() => database.client.exec("INSERT INTO capability_switches VALUES('redis',1,100)"), /CHECK/);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("deployment writes drop retired capability and binding keys but keep archived development data", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-retired-deployment-write-"));
  const database = await openApplicationDatabase(path.join(root, "issues.db"));
  try {
    const [production] = await database.db.select().from(environments).where(eq(environments.key, "prod")).limit(1);
    const [development] = await database.db.select().from(environments).where(eq(environments.key, "dev")).limit(1);
    const url = "git@example.test:team/orders.git";
    await database.db.insert(repositories).values({ name: "orders", url });
    const [service] = await database.db.insert(services).values({ key: "orders", name: "Orders" }).returning();
    // Historical rows may still carry retired keys; the next write must not copy them forward.
    database.client.prepare("INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('deployment-prod', ?, ?, ?, unixepoch(), unixepoch())").run(
      service!.id,
      production!.id,
      JSON.stringify({
        dms: { databases: [] },
        nacos: { serverUrl: "https://nacos.example.test", password: "nacos-secret" },
        db: { databases: [{ url: "mysql://db.example.test/orders", password: "db-secret" }] },
        redis: { host: "redis.example.test", password: "redis-secret" },
        mq: { host: "mq.example.test", password: "mq-secret" },
        es: { url: "https://es.example.test", password: "es-secret" },
        mcpServices: ["old-binding"],
      }),
    );
    await database.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: development!.id, config: {} });

    const prepared = await prepareServiceConfiguration({
      executor: database.db,
      serviceId: service!.id,
      input: {
        repositories: [{ alias: "orders", url }],
        deployments: [
          { environmentKey: "prod", capabilities: [], repositoryBranches: [{ repositoryAlias: "orders", baseBranch: "main" }] },
          { environmentKey: "dev", capabilities: [], repositoryBranches: [] },
        ],
      },
    });
    await applyServiceConfiguration({ executor: database.db, serviceId: service!.id, prepared });

    const rows = await database.db.select().from(serviceDeployments).where(eq(serviceDeployments.serviceId, service!.id));
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.deepEqual(row.config, {});
      for (const key of ["nacos", "db", "redis", "mq", "es", "mcpServices"]) assert.equal(key in row.config, false, key);
    }
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
