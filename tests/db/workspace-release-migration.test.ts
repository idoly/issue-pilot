import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";

test("backfills the release marker only for recorded development snapshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-release-migration-"));
  const folder = path.join(root, "migrations");
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, folder, "0077_workspace_release_state");

    database.client.exec("INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('owner', 'developer', 1, 1, 1)");
    database.client.exec("INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('env', 'dev', 'Dev', 'dev', 1, 1)");
    database.client.exec("INSERT INTO services (id, key, name, created_at, updated_at) VALUES ('service', 'orders', 'Orders', 1, 1)");
    database.client.exec("INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('deployment', 'service', 'env', '{}', 1, 1)");
    for (const [id, updatedAt] of [
      ["released", 111],
      ["active", 222],
      ["readonly", 333],
      ["running", 444],
    ] as const) {
      database.client
        .prepare(
          "INSERT INTO issues (id, key, title, type, service_id, environment_id, reporter_subject, status, resolved_at, created_at, updated_at) VALUES (?, ?, 'Release fixture', 'defect_fix', 'service', 'env', 'owner', 'resolved', ?, 1, ?)",
        )
        .run(id, `ISSUE-20261113-${String(updatedAt).slice(-3)}`, updatedAt, updatedAt);
    }
    for (const [issueId, status, updatedAt] of [
      ["released", "stopped", 111],
      ["active", "stopped", 222],
      ["readonly", "stopped", 333],
      ["running", "ready", 444],
    ] as const) {
      database.client.prepare("INSERT INTO issue_workspaces (issue_id, status, runtime_ready, created_at, updated_at) VALUES (?, ?, 0, 1, ?)").run(issueId, status, updatedAt);
    }
    for (const [issueId, url, localPath, workingBranch] of [
      ["released", "https://example.test/released.git", null, "hotfix-issue-20261113-111"],
      ["active", "https://example.test/active.git", "/state/workspaces/active/repo", "hotfix-issue-20261113-222"],
      ["readonly", "https://example.test/readonly.git", null, null],
      ["running", "https://example.test/running.git", null, "hotfix-issue-20261113-444"],
    ] as const) {
      database.client
        .prepare("INSERT INTO issue_repositories (id, issue_id, url, base_branch, working_branch, local_path, created_at, updated_at) VALUES (?, ?, ?, 'main', ?, ?, 1, 1)")
        .run(`repository-${issueId}`, issueId, url, workingBranch, localPath);
    }

    migrate(database.db, { migrationsFolder: path.resolve("drizzle") });
    const rows = database.client.prepare("SELECT issue_id, released_at FROM issue_workspaces ORDER BY issue_id").all();
    assert.deepEqual(
      rows.map((row) => [row.issue_id, row.released_at]),
      [
        ["active", null],
        ["readonly", null],
        ["released", 111],
        ["running", null],
      ],
    );
    assert.deepEqual(database.client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(database.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
