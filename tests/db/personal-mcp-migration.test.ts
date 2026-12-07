import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

test("the personal MCP migration turns complete Dgate groups into enabled personal rows and drops retired columns", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-personal-mcp-migration-"));
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, path.join(root, "before"), "0086_personal_mcp");
    db.client.exec(`
      INSERT INTO subjects (subject,created_at,updated_at) VALUES ('owner',1,1),('partial',1,1),('none',1,1);
      INSERT INTO user_credentials (subject,revision,dgate_endpoint,dgate_token,updated_at) VALUES
        ('owner',4,'https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate','fixture-token',1),
        ('partial',2,'https://dgate-mcp-cn-beijing.aliyuncs.com/mcp/dgate','',1),
        ('none',1,'','',1);
      INSERT INTO application_settings (id,dgate_enabled) VALUES (1,0);
      INSERT INTO mcp_services (id,name,url,transport,authorization,enabled,created_at,updated_at) VALUES ('global','dgate','https://mcp.example.test/dingtalk','streamable_http','',1,1,1);
    `);
    await migrateThrough(db, path.join(root, "through"), "0086_personal_mcp");

    const rows = db.client.prepare("SELECT owner_subject, name, url, transport, authorization, enabled, deployment_id FROM mcp_services ORDER BY id = 'global' DESC").all();
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { owner_subject: null, name: "dgate", url: "https://mcp.example.test/dingtalk", transport: "streamable_http", authorization: "", enabled: 1, deployment_id: null },
        {
          owner_subject: "owner",
          name: "dgate",
          url: "https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate",
          transport: "streamable_http",
          authorization: "Bearer fixture-token",
          enabled: 1,
          deployment_id: null,
        },
      ],
      "a global row and a personal row may share a name; incomplete groups are dropped",
    );
    const columns = (table: string) =>
      db.client
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => String(column.name));
    assert.equal(
      columns("user_credentials").some((name) => name.startsWith("dgate")),
      false,
    );
    assert.equal(columns("application_settings").includes("dgate_enabled"), false);
    assert.equal(columns("issue_pilot_sessions").includes("workspace_path"), false);
    assert.equal(columns("issue_attachments").includes("working_file_name"), false);
    assert.equal(db.client.prepare("SELECT revision FROM user_credentials WHERE subject = 'owner'").get()!.revision, 4);
    // Names stay unique per owner, and personal rows go with their owner.
    assert.throws(
      () =>
        db.client.exec(
          "INSERT INTO mcp_services (id,owner_subject,name,url,transport,authorization,enabled,created_at,updated_at) VALUES ('x','owner','dgate','https://a.example.test','sse','',1,1,1)",
        ),
      /UNIQUE/,
    );
    db.client.exec("PRAGMA foreign_keys=ON; DELETE FROM subjects WHERE subject = 'owner'");
    assert.equal(db.client.prepare("SELECT count(*) AS count FROM mcp_services WHERE owner_subject IS NOT NULL").get()!.count, 0);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
