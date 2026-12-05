import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

test("adds stdio without changing HTTP MCP records or deployment references", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-mcp-migration-")),
    migrationRoot = path.join(root, "migrations");
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, migrationRoot, "0055_mcp_stdio");
    database.client
      .prepare("INSERT INTO mcp_services (id,name,url,transport,authorization,enabled,created_at,updated_at) VALUES ('mcp-1','Existing','https://example.test/mcp','sse','private-token',1,11,22)")
      .run();
    database.client.exec("INSERT INTO services (id,key,name,created_at,updated_at) VALUES ('service-1','test','Test',1,1)");
    database.client.exec("INSERT INTO environments (id,key,name,kind,created_at,updated_at) VALUES ('environment-1','test','Test','test',1,1)");
    database.client
      .prepare("INSERT INTO service_deployments (id,service_id,environment_id,config,created_at,updated_at) VALUES ('deployment-1','service-1','environment-1',?,1,1)")
      .run(JSON.stringify({ mcpServices: ["mcp-1"] }));
    const before = database.client.prepare("SELECT * FROM mcp_services").get()!;
    // Stop before 0082: this case verifies the 0055 deployment reference, and 0082 later removes the historical binding.
    await migrateThrough(database, path.join(root, "through-before-secret-retirement"), "0081_drop_issue_comments");
    const after = database.client.prepare("SELECT * FROM mcp_services").get()!;
    const { stdio, deployment_id, ...retained } = after;
    assert.equal(stdio, null);
    assert.equal(deployment_id, null);
    assert.deepEqual(retained, { ...before });
    assert.deepEqual(JSON.parse(String(database.client.prepare("SELECT config FROM service_deployments").get()!.config)).mcpServices, ["mcp-1"]);
    database.client
      .prepare("INSERT INTO mcp_services (id,name,url,transport,stdio,created_at,updated_at) VALUES ('stdio-1','Local','','stdio',?,1,1)")
      .run(JSON.stringify({ command: "node", args: [], env: {} }));
    assert.throws(() => database.client.exec("UPDATE mcp_services SET transport='invalid'"), /CHECK constraint/);
    assert.throws(() => database.client.exec("UPDATE mcp_services SET name='Existing' WHERE id='stdio-1'"), /UNIQUE constraint/);
    assert.equal(database.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(database.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
