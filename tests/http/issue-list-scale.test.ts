import assert from "node:assert/strict";
import { test } from "node:test";
import { StatementSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { openDatabase } from "../../src/db/client.ts";
import { environments, services } from "../../src/db/schema.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";
import { writeBatch } from "../helpers/sqlite.ts";

for (const endpoint of ["list", "detail"] as const) {
  test(`${endpoint} reads Issue and Workspace status from the same committed state`, async (t) => {
    const fixture = await createApiFixture();
    const database = openDatabase(fixture.databaseFile);
    try {
      await createService(fixture.app, "Snapshot", ["test"]);
      const created = await createIssue(fixture.app, "snapshot");
      let committed = false;
      // Commit a state transition on another connection as soon as the first Issue query reads its result.
      for (const method of ["all", "get"] as const) {
        const read = StatementSync.prototype[method];
        t.mock.method(StatementSync.prototype, method, function (this: StatementSync, ...parameters: unknown[]) {
          const result: unknown = Reflect.apply(read, this, parameters);
          if (!committed && /\bfrom "issues"/i.test(this.sourceSQL)) {
            committed = true;
            writeBatch(database.client, ["UPDATE issues SET status = 'resolved', resolved_at = unixepoch()", "UPDATE issue_workspaces SET status = 'stopped'"]);
          }
          return result;
        });
      }

      type IssueState = { status: string; workspaceStatus: string; workspace?: { status: string } };
      const url = endpoint === "list" ? "/api/issues" : `/api/issues/${created.id}`;
      const readState = async () => {
        const response = await fixture.app.inject({ method: "GET", url });
        assert.equal(response.statusCode, 200, response.body);
        const issue = endpoint === "list" ? response.json<IssueState[]>()[0]! : response.json<IssueState>();
        if (endpoint === "detail") assert.equal(issue.workspace?.status, issue.workspaceStatus);
        return [issue.status, issue.workspaceStatus];
      };
      assert.deepEqual(await readState(), ["open", "not_created"]);
      assert.equal(committed, true);
      assert.deepEqual(await readState(), ["resolved", "stopped"]);
    } finally {
      t.mock.restoreAll();
      database.close();
      await fixture.cleanup();
    }
  });
}

test("lists more Issues than SQLite permits in one parameter list", async () => {
  const fixture = await createApiFixture();
  const database = openDatabase(fixture.databaseFile);
  try {
    assert.deepEqual((await fixture.app.inject({ method: "GET", url: "/api/issues" })).json(), []);
    await createService(fixture.app, "Scale", ["test"]);
    const [service] = await database.db.select().from(services).where(eq(services.key, "scale"));
    const [environment] = await database.db.select().from(environments).where(eq(environments.kind, "test"));
    const count = 33000;
    database.client
      .prepare(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n < ${count})
      INSERT INTO issues(id,key,title,description,status,priority,type,service_id,environment_id,reporter_subject,created_at,updated_at)
      SELECT 'scale-'||n,'ISSUE-20261020-'||printf('%05d',n),'Fixture '||n,'','open','p2','smart_analysis',?,?,?,unixepoch(),unixepoch() FROM sequence`)
      .run(service!.id, environment!.id, issuePilotConfig.bootstrapUser.subject);
    database.client.exec("INSERT INTO issue_workspaces(issue_id,status,runtime_ready,created_at,updated_at) SELECT id,'not_created',0,unixepoch(),unixepoch() FROM issues");
    database.client
      .prepare("INSERT INTO issue_repositories(id,issue_id,url,base_branch,created_at,updated_at) SELECT id,id,'https://example.test/scale.git','main',unixepoch(),unixepoch() FROM issues")
      .run();
    const response = await fixture.app.inject({ method: "GET", url: "/api/issues" });
    assert.equal(response.statusCode, 200, response.body.slice(0, 200));
    const listed = response.json<Array<{ id: string }>>();
    assert.equal(listed.length, count);
    assert.equal(new Set(listed.map((row) => row.id)).size, count);
    assert.equal(listed[0]!.id, "ISSUE-20261020-33000");
    assert.equal(listed.at(-1)!.id, "ISSUE-20261020-00001");

    assert.deepEqual(database.client.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    await database.close();
    await fixture.cleanup();
  }
});
