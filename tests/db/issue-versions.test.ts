import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";
import { writeBatch } from "../helpers/sqlite.ts";

const issue = (id: string, key: string, extra = "", values = "") =>
  `INSERT INTO issues (id, key, title, description, type, service_id, environment_id, reporter_subject, created_at, updated_at${extra}) VALUES ('${id}', '${key}', 'Title', '', 'feature_development', 'service', 'env', 'owner', 1, 1${values})`;

test("version columns upgrade existing rows and their guards keep membership consistent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-versions-"));
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, path.join(root, "before"), "0084_issue_versions");
    database.client.exec("PRAGMA foreign_keys = ON");
    writeBatch(database.client, [
      "INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('owner', 'developer', 1, 1, 1)",
      "INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('env', 'dev', 'Dev', 'dev', 1, 1)",
      "INSERT INTO services (id, key, name, created_at, updated_at) VALUES ('service', 'orders', 'Orders', 1, 1)",
      "INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('deployment', 'service', 'env', '{}', 1, 1)",
      issue("old", "ISSUE-20261201-001"),
      issue("referenced", "ISSUE-20261201-002"),
      "INSERT INTO issue_relations (issue_id, related_issue_id, created_at) VALUES ('old', 'referenced', 1)",
    ]);
    await migrateThrough(database, path.join(root, "through"), "0084_issue_versions");
    const { client } = database;
    assert.deepEqual(
      { ...client.prepare("SELECT version_name, parent_issue_id, content_revision, approved_content_revision FROM issues WHERE id = 'old'").get() },
      {
        version_name: null,
        parent_issue_id: null,
        content_revision: 0,
        approved_content_revision: null,
      },
    );
    assert.equal(client.prepare("SELECT kind FROM issue_relations").get()?.kind, "reference");

    // Content is the title, description and attachments; assignment and priority do not advance it.
    const revision = () => Number(client.prepare("SELECT content_revision FROM issues WHERE id = 'old'").get()?.content_revision);
    client.exec("UPDATE issues SET priority = 'p1', assignee_subject = 'owner' WHERE id = 'old'");
    client.exec("UPDATE issues SET title = 'Title', description = '' WHERE id = 'old'");
    assert.equal(revision(), 0);
    client.exec("UPDATE issues SET description = 'Changed' WHERE id = 'old'");
    assert.equal(revision(), 1);
    client.exec(
      "INSERT INTO issue_attachments (id, issue_id, file_name, media_type, size, object_key, sha256, uploaded_by, created_at) VALUES ('attachment', 'old', 'a.txt', 'text/plain', 1, '.attachment-a', 'digest', 'owner', 1)",
    );
    assert.equal(revision(), 2);
    client.exec("DELETE FROM issue_attachments WHERE id = 'attachment'");
    assert.equal(revision(), 3);

    assert.throws(() => client.exec("INSERT INTO issue_relations (issue_id, related_issue_id, kind, created_at) VALUES ('referenced', 'old', 'blocks', 1)"), /invalid_issue_relation_kind/);
    client.exec("INSERT INTO issue_relations (issue_id, related_issue_id, kind, created_at) VALUES ('referenced', 'old', 'depends_on', 1)");

    client.exec(issue("version", "ISSUE-20261201-003", ", version_name", ", 'v8.6.0'"));
    assert.throws(() => client.exec(issue("duplicate", "ISSUE-20261201-004", ", version_name", ", 'v8.6.0'")), /UNIQUE/);
    // A child needs an unresolved main Issue, and cannot be a version itself.
    assert.throws(() => client.exec(issue("orphan", "ISSUE-20261201-005", ", parent_issue_id", ", 'old'")), /version_parent_unavailable/);
    assert.throws(() => client.exec(issue("nested", "ISSUE-20261201-006", ", parent_issue_id, version_name", ", 'version', 'v9'")), /version_parent_unavailable/);
    client.exec(issue("child", "ISSUE-20261201-007", ", parent_issue_id", ", 'version'"));
    assert.throws(() => client.exec("UPDATE issues SET parent_issue_id = NULL WHERE id = 'child'"), /version_membership_immutable/);
    assert.throws(() => client.exec("UPDATE issues SET version_name = 'v8.6.1' WHERE id = 'version'"), /version_membership_immutable/);

    // The main Issue completes only after its children; a child reopens only under an open main Issue.
    const resolve = (id: string) => client.exec(`UPDATE issues SET status = 'resolved', resolved_at = 2 WHERE id = '${id}'`);
    const reopen = (id: string) => client.exec(`UPDATE issues SET status = 'open', resolved_at = NULL WHERE id = '${id}'`);
    assert.throws(() => resolve("version"), /version_has_unresolved_children/);
    resolve("child");
    resolve("version");
    assert.throws(() => client.exec(issue("late", "ISSUE-20261201-008", ", parent_issue_id", ", 'version'")), /version_parent_unavailable/);
    assert.throws(() => reopen("child"), /version_parent_resolved/);
    reopen("version");
    reopen("child");
    assert.deepEqual(client.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
