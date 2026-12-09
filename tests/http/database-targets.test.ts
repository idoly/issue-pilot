import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { DATABASE_ENGINES } from "../../src/domain/contracts.ts";
import { parseDatabaseTargets } from "../../src/configuration/database-targets.ts";
import { loadMcpConnections } from "../../src/configuration/service-mcp.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { mcpServices, serviceDeployments, services } from "../../src/db/schema.ts";
import { createApiFixture, createService, servicePayload } from "./fixture.ts";
const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const target = { type: "postgres" as const, host: "db.example.test", port: 5432, username: "reader@example", password: " p@ss:/?#% ", database: "orders" };

test("database targets parse engines, default ports, unique names and retained passwords", () => {
  for (const engine of DATABASE_ENGINES) {
    const [parsed] = parseDatabaseTargets([{ ...target, type: engine.value, port: undefined }]);
    assert.equal(parsed!.port, engine.port);
    assert.equal(parsed!.password, target.password);
  }
  // Retired DBHub engines and host-control addresses are refused: the application connects from the host itself.
  for (const change of [
    { type: "sqlserver" },
    { type: "oracle" },
    { type: "unknown" },
    { port: 0 },
    { host: "db/user" },
    { host: "user@db" },
    { host: "localhost" },
    { host: "127.0.0.1" },
    { host: "169.254.169.254" },
    { password: "\0" },
  ])
    assert.throws(() => parseDatabaseTargets([{ ...target, ...change }]));
  // The Agent selects a target by database name, so a name appears once per deployment.
  assert.throws(() => parseDatabaseTargets([target, { ...target, host: "replica.example.test" }]), /duplicate_database_target/);
  assert.equal(parseDatabaseTargets([target, { ...target, database: "billing" }]).length, 2);
  // An omitted password keeps the stored value for the same target identity only.
  assert.equal(parseDatabaseTargets([{ ...target, password: "" }], [target])[0]!.password, target.password);
  assert.throws(() => parseDatabaseTargets([{ ...target, password: "" }]), /invalid_database_password/);
  assert.throws(() => parseDatabaseTargets([{ ...target, host: "other.example.test", password: "" }], [target]), /invalid_database_password/);
});

test("deployment database targets are stored once, project without passwords and generate no MCP connections", async () => {
  const f = await createApiFixture();
  const database = await openApplicationDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Database", ["prod", "test", "dev"]);
    const input = servicePayload("Database", ["prod", "test", "dev"]);
    const mysqlTarget = { ...target, type: "mysql", port: 3306, database: "billing" };
    const withTargets = {
      ...input,
      deployments: input.deployments.map((row) => ({ ...row, ...(row.environmentKey === "prod" ? { dbhub: [target, mysqlTarget] } : row.environmentKey === "test" ? { dbhub: [mysqlTarget] } : {}) })),
    };
    const save = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 1, ...withTargets } });
    assert.equal(save.statusCode, 200, save.body);
    const publicConfig = await f.app.inject({ method: "GET", url: "/api/config" });
    assert.doesNotMatch(publicConfig.body, /p@ss/);
    const projected = publicConfig
      .json()
      .services.find((row: { key: string }) => row.key === service.key)
      .deployments.find((row: { environmentKey: string }) => row.environmentKey === "prod");
    // Editing needs the identity only, which this projection carries; the password never leaves the server and an omitted value keeps it.
    assert.equal(projected.dbhub[0].password, undefined);
    assert.equal(projected.dbhub[0].passwordConfigured, true);
    assert.deepEqual(await loadMcpConnections(database.db), []);

    // Replacing one deployment's targets keeps the other deployment's stored passwords.
    const replaced = {
      ...input,
      deployments: input.deployments.map((row) => ({
        ...row,
        ...(row.environmentKey === "prod" ? { dbhub: [{ ...target, database: "orders_archive" }] } : row.environmentKey === "test" ? { dbhub: [{ ...mysqlTarget, password: "" }] } : {}),
      })),
    };
    const replace = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 2, ...replaced } });
    assert.equal(replace.statusCode, 200, replace.body);
    const stored = await database.db.select({ config: serviceDeployments.config }).from(serviceDeployments);
    assert.deepEqual(
      stored
        .flatMap((row) => row.config.dbhub ?? [])
        .map((row) => [row.database, row.password])
        .sort(),
      [
        ["billing", target.password],
        ["orders_archive", target.password],
      ],
    );

    // Development deployments inherit query capabilities and cannot carry their own targets.
    const development = { ...input, deployments: input.deployments.map((row) => ({ ...row, ...(row.environmentKey === "dev" ? { dbhub: [target] } : {}) })) };
    const refused = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 3, ...development } });
    assert.equal(refused.statusCode, 400, refused.body);
  } finally {
    database.close();
    await f.cleanup();
  }
});

test("saving a service preserves deployment-owned MCP connections", async () => {
  const f = await createApiFixture();
  const database = await openApplicationDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Manual MCP", ["prod"]);
    const [deployment] = await database.db
      .select({ id: serviceDeployments.id })
      .from(serviceDeployments)
      .innerJoin(services, eq(services.id, serviceDeployments.serviceId))
      .where(eq(services.key, String(service.key)));
    await database.db
      .insert(mcpServices)
      .values({ id: "service-owned", name: "Manual evidence", url: "https://manual.example.test/mcp", transport: "streamable_http", enabled: true, deploymentId: deployment!.id });
    const save = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 1, ...servicePayload("Manual MCP", ["prod"]) } });
    assert.equal(save.statusCode, 200, save.body);
    assert.deepEqual(
      (await loadMcpConnections(database.db)).map((row) => row.id),
      ["service-owned"],
    );
  } finally {
    database.close();
    await f.cleanup();
  }
});
