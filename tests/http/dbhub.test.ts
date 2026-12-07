import { loadMcpConnections } from "../../src/configuration/service-mcp.ts";
import { dbHubConnections } from "../../src/configuration/dbhub.ts";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { DBHUB_DATABASES } from "../../src/domain/contracts.ts";
import { dbHubDsn, parseDbHubTargets } from "../../src/configuration/dbhub.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { mcpServices, serviceDeployments, services } from "../../src/db/schema.ts";
import { createApiFixture, createService, servicePayload } from "./fixture.ts";
const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const target = { type: "postgres" as const, host: "db.example.test", port: 5432, username: "reader@example", password: " p@ss:/?#% ", database: "orders" };

test("DBHub types, default ports and connection secrets are parsed without placing secrets in argv", async () => {
  for (const database of DBHUB_DATABASES) {
    const [parsed] = parseDbHubTargets([{ ...target, type: database.value, port: undefined }]);
    assert.equal(parsed!.port, database.port);
    const url = new URL(dbHubDsn(parsed!));
    assert.equal(decodeURIComponent(url.password), target.password);
    assert.equal(decodeURIComponent(url.username), target.username);
  }
  for (const change of [{ type: "sqlite" }, { type: "unknown" }, { port: 0 }, { host: "db/user" }, { host: "user@db" }, { password: "\0" }])
    assert.throws(() => parseDbHubTargets([{ ...target, ...change }]));
  assert.throws(() => parseDbHubTargets([target, target]), /duplicate_dbhub_target/);
  // An omitted password keeps the stored value for the same target identity only.
  assert.equal(parseDbHubTargets([{ ...target, password: "" }], [target])[0]!.password, target.password);
  assert.throws(() => parseDbHubTargets([{ ...target, password: "" }]), /invalid_dbhub_password/);
  assert.throws(() => parseDbHubTargets([{ ...target, host: "other.example.test", password: "" }], [target]), /invalid_dbhub_password/);
});

test("DBHub connections derive from authoritative deployment targets without duplicate writes", async () => {
  const f = await createApiFixture();
  const database = await openApplicationDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Database", ["prod", "dev"]);
    const input = servicePayload("Database", ["prod", "dev"]);
    const withTargets = {
      ...input,
      deployments: input.deployments.map((row) => ({ ...row, ...(row.environmentKey === "prod" ? { dbhub: [target, { ...target, type: "mysql", port: 3306 }] } : {}) })),
    };
    const save = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 1, ...withTargets } });
    assert.equal(save.statusCode, 200, save.body);
    const publicConfig = await f.app.inject({ method: "GET", url: "/api/config" });
    assert.doesNotMatch(publicConfig.body, /p@ss|DBHUB_DSN/);
    const projected = publicConfig
      .json()
      .services.find((row: { key: string }) => row.key === service.key)
      .deployments.find((row: { environmentKey: string }) => row.environmentKey === "prod");
    // Editing needs the identity only, which this projection carries; the password never leaves the server and an omitted value keeps it.
    assert.equal(projected.dbhub[0].password, undefined);
    assert.equal(projected.dbhub[0].passwordConfigured, true);
    const connections = await loadMcpConnections(database.db);
    assert.equal(connections.length, 2);
    assert.deepEqual(await database.db.select().from(mcpServices), []);
    for (const connection of connections) {
      assert.ok(connection.deploymentId);
      assert.match(connection.name, /^DBHub-/);
      assert.equal(connection.stdio!.command, process.execPath);
      assert.match(connection.stdio!.args[0]!, /@bytebase\/dbhub\/dist\/index\.js$/);
      assert.deepEqual(connection.stdio!.args.slice(1, 4), ["--transport", "stdio", "--config"]);
      assert.doesNotMatch(JSON.stringify(connection.stdio!.args), /p@ss|reader|DBHUB_DSN/);
      assert.equal(decodeURIComponent(new URL(connection.stdio!.env.DBHUB_DSN!).password), target.password);
      const config = await readFile(connection.stdio!.args[4]!, "utf8");
      assert.match(config, /readonly = true/);
      assert.match(config, /max_rows = 1000/);
      assert.equal((await f.app.inject({ method: "DELETE", url: `/api/mcp-services/${connection.id}`, headers })).statusCode, 409);
    }
    const conflicting = await f.app.inject({
      method: "POST",
      url: "/api/mcp-services",
      headers,
      payload: { name: connections[0]!.name, url: "https://fixture.test/mcp", transport: "streamable_http", credentialUpdate: { mode: "clear" }, enabled: true },
    });
    assert.equal(conflicting.statusCode, 409, conflicting.body);
    assert.deepEqual(await database.db.select().from(mcpServices), []);
    assert.deepEqual(await loadMcpConnections(database.db), connections);
    const invalid = structuredClone(withTargets);
    invalid.deployments.find((row) => row.environmentKey === "prod")!.dbhub!.push(target);
    assert.equal((await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 2, ...invalid } })).statusCode, 400);
    assert.deepEqual(await loadMcpConnections(database.db), connections);
    const repeated = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 2, ...withTargets } });
    assert.equal(repeated.statusCode, 200, repeated.body);
    const deploymentsBeforeFailure = await database.db.select().from(serviceDeployments);
    const repeatedConnections = await loadMcpConnections(database.db);
    assert.deepEqual(
      repeatedConnections,
      connections.map((connection) => ({ ...connection, updatedAt: deploymentsBeforeFailure.find(({ id }) => id === connection.deploymentId)!.updatedAt })),
    );
    database.client.exec("CREATE TRIGGER fail_dbhub_insert BEFORE UPDATE ON service_deployments BEGIN SELECT RAISE(ABORT, 'fixture_failure'); END");
    const changed = structuredClone(withTargets);
    changed.deployments.find((row) => row.environmentKey === "prod")!.dbhub![0]!.port = 5433;
    const failed = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 3, ...changed } });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(await loadMcpConnections(database.db), repeatedConnections);
    assert.deepEqual(await database.db.select().from(serviceDeployments), deploymentsBeforeFailure);
    database.client.exec("DROP TRIGGER fail_dbhub_insert");
    const cleared = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 3, ...input } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal((await loadMcpConnections(database.db)).length, 0);
    assert.ok((await database.db.select().from(serviceDeployments)).every((row) => !row.config.dbhub));
  } finally {
    database.close();
    await f.cleanup();
  }
});

test("changing DBHub targets retains other deployments and rejects the retired MySQL input", async () => {
  const f = await createApiFixture();
  const database = await openApplicationDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Replacement", ["prod", "test"]);
    const base = servicePayload("Replacement", ["prod", "test"]);
    const mysql = { ...target, type: "mysql", port: 3306 };
    const old = { ...base, deployments: base.deployments.map((row) => ({ ...row, dbhub: [mysql] })) };
    assert.equal((await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 1, ...old } })).statusCode, 200);
    const before = await loadMcpConnections(database.db);
    const replacement = { ...base, deployments: base.deployments.map((row) => ({ ...row, ...(row.environmentKey === "prod" ? { dbhub: [target] } : { dbhub: [mysql] }) })) };
    assert.equal((await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 2, ...replacement } })).statusCode, 200);
    const after = await loadMcpConnections(database.db);
    assert.equal(after.length, 2);
    assert.equal(after.filter((row) => row.id.startsWith("dbhub-")).length, 2);
    const retained = after.find((row) => before.some((old) => old.id === row.id))!;
    assert.deepEqual(
      retained,
      before.find((row) => row.id === retained.id),
    );
    for (const value of [null, [], [mysql]]) {
      const retired = structuredClone(replacement);
      Object.assign(retired.deployments[0]!, { mysql: value });
      const response = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 3, ...retired } });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error, "invalid_service_deployment");
      assert.deepEqual(await loadMcpConnections(database.db), after);
    }
    assert.equal((await f.app.inject({ method: "GET", url: `/api/services/${service.key}/mysql-targets`, headers })).statusCode, 404);
  } finally {
    database.close();
    await f.cleanup();
  }
});

test("saving a service preserves deployment-owned MCP connections that DBHub does not generate", async () => {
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

test("DBHub migration removes generated copies and preserves explicit connection evidence", async () => {
  const f = await createApiFixture();
  const database = await openApplicationDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Migration", ["prod"]);
    const input = servicePayload("Migration", ["prod"]);
    const response = await f.app.inject({
      method: "PATCH",
      url: `/api/services/${service.key}`,
      headers,
      payload: { expectedRevision: 1, ...input, deployments: input.deployments.map((row) => ({ ...row, dbhub: [target] })) },
    });
    assert.equal(response.statusCode, 200, response.body);
    const deployments = await database.db.select().from(serviceDeployments);
    const generated = dbHubConnections(deployments);
    // Generated copies were persisted before migration 0087 refused deployment-owned stdio rows; recreate that state.
    database.client.exec("DROP TRIGGER mcp_services_scope_insert");
    await database.db.insert(mcpServices).values(generated);
    await database.db
      .insert(mcpServices)
      .values({ id: "dbhub-uncertain", name: "Explicit evidence", deploymentId: generated[0]!.deploymentId, transport: "streamable_http", url: "https://fixture.test/mcp", enabled: true });
    database.client.exec(await readFile(new URL("../../drizzle/20261112000000_0075_derive_dbhub_connections/migration.sql", import.meta.url), "utf8"));
    assert.deepEqual(
      (await database.db.select().from(mcpServices)).map(({ id }) => id),
      ["dbhub-uncertain"],
    );
    assert.deepEqual(await database.db.select().from(serviceDeployments), deployments);
    assert.deepEqual(
      (await loadMcpConnections(database.db)).filter(({ id }) => id !== "dbhub-uncertain"),
      generated,
    );
    // A stored remote row stays editable whatever its id; only the generated projection is managed by the service.
    const listed = (await f.app.inject({ method: "GET", url: "/api/mcp-services", headers })).json<Array<{ id: string; generated: boolean }>>();
    assert.deepEqual(Object.fromEntries(listed.map(({ id, generated }) => [id, generated])), Object.fromEntries([["dbhub-uncertain", false], ...generated.map(({ id }) => [id, true])]));
    const toggled = await f.app.inject({
      method: "PATCH",
      url: "/api/mcp-services/dbhub-uncertain",
      headers,
      payload: { name: "Explicit evidence", url: "https://fixture.test/mcp", transport: "streamable_http", enabled: false, credentialUpdate: { mode: "preserve" } },
    });
    assert.equal(toggled.statusCode, 200, toggled.body);
    const managed = await f.app.inject({
      method: "PATCH",
      url: `/api/mcp-services/${generated[0]!.id}`,
      headers,
      payload: { mcpServers: { [generated[0]!.name]: { url: "https://fixture.test/mcp" } } },
    });
    assert.equal(managed.json().error, "mcp_managed_by_service");
    assert.deepEqual(database.client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(database.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  } finally {
    database.close();
    await f.cleanup();
  }
});
