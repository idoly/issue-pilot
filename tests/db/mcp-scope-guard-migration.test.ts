import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { openDatabase } from "../../src/db/client.ts";
import { constraintFailure } from "../../src/db/constraints.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";
import { failsWith } from "../helpers/sqlite.ts";

test("the MCP scope guard refuses rows owned twice or stdio outside the application scope and leaves existing rows alone", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-mcp-scope-guard-"));
  const database = openDatabase(path.join(root, "issues.db"));
  const { client } = database;
  const insert = (id: string, transport: string, deployment: string | null, owner: string | null) =>
    client
      .prepare("INSERT INTO mcp_services (id,name,url,transport,authorization,enabled,deployment_id,owner_subject,created_at,updated_at) VALUES (?,?,?,?,'',1,?,?,1,1)")
      .run(id, id, transport === "stdio" ? "" : `https://${id}.example.test/mcp`, transport, deployment, owner);
  try {
    await migrateBefore(database, path.join(root, "before"), "0087_mcp_scope_guard");
    client.exec(`
      INSERT INTO subjects (subject,created_at,updated_at) VALUES ('owner',1,1);
      INSERT INTO environments (id,key,name,kind,created_at,updated_at) VALUES ('env','prod','Prod','prod',1,1);
      INSERT INTO services (id,key,name,created_at,updated_at) VALUES ('service','orders','Orders',1,1);
      INSERT INTO service_deployments (id,service_id,environment_id,config,created_at,updated_at) VALUES ('deployment','service','env','{}',1,1);
    `);
    // A row written before the guard keeps its scope, however it was written.
    insert("legacy", "stdio", "deployment", null);
    await migrateThrough(database, path.join(root, "through"), "0087_mcp_scope_guard");

    for (const [id, transport, deployment, owner] of [
      ["both", "streamable_http", "deployment", "owner"],
      ["service-stdio", "stdio", "deployment", null],
      ["personal-stdio", "stdio", null, "owner"],
    ] as const) {
      assert.throws(() => insert(id, transport, deployment, owner), failsWith(/^mcp_scope_invalid$/), id);
    }
    insert("application-stdio", "stdio", null, null);
    insert("service", "sse", "deployment", null);
    insert("personal", "streamable_http", null, "owner");

    for (const statement of [
      "UPDATE mcp_services SET owner_subject = 'owner' WHERE id = 'service'",
      "UPDATE mcp_services SET deployment_id = 'deployment' WHERE id = 'personal'",
      "UPDATE mcp_services SET transport = 'stdio' WHERE id = 'personal'",
      "UPDATE mcp_services SET deployment_id = 'deployment' WHERE id = 'application-stdio'",
    ]) {
      const failure = (() => {
        try {
          client.exec(statement);
        } catch (error) {
          return error;
        }
      })();
      assert.ok(failsWith(/^mcp_scope_invalid$/)(failure), statement);
      // A scope violation is a defect in the writer, not a conflict the client can correct.
      assert.equal(constraintFailure(failure), undefined);
    }
    // Changing other columns leaves an existing row's scope to the routes that wrote it.
    client.exec("UPDATE mcp_services SET enabled = 0 WHERE id = 'legacy'");
    assert.deepEqual(
      client
        .prepare("SELECT id, transport, deployment_id, owner_subject, enabled FROM mcp_services ORDER BY id")
        .all()
        .map((row) => ({ ...row })),
      [
        { id: "application-stdio", transport: "stdio", deployment_id: null, owner_subject: null, enabled: 1 },
        { id: "legacy", transport: "stdio", deployment_id: "deployment", owner_subject: null, enabled: 0 },
        { id: "personal", transport: "streamable_http", deployment_id: null, owner_subject: "owner", enabled: 1 },
        { id: "service", transport: "sse", deployment_id: "deployment", owner_subject: null, enabled: 1 },
      ],
    );
    assert.equal(client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
