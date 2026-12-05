import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { writeBatch } from "../helpers/sqlite.ts";

test("upgrades existing Issue details and versions only committed changes to the owning Issue", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-detail-revision-"));
  const database = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(database, path.join(root, "before-detail-revision"), "0078_issue_detail_revision");
    database.client.exec("PRAGMA foreign_keys = ON");
    const initialComment = "INSERT INTO issue_comments (id, issue_id, author_subject, body, created_at) VALUES ('old', 'main', 'owner', 'Existing comment', 1)";
    writeBatch(database.client, [
      "INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('owner', 'developer', 1, 1, 1)",
      "INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('env', 'test', 'Test', 'test', 1, 1)",
      "INSERT INTO services (id, key, name, created_at, updated_at) VALUES ('service', 'orders', 'Orders', 1, 1), ('included', 'billing', 'Billing', 1, 1)",
      "INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('deployment', 'service', 'env', '{}', 1, 1), ('extra', 'included', 'env', '{}', 1, 1)",
      "INSERT INTO issues (id, key, title, description, type, service_id, environment_id, reporter_subject, created_at, updated_at) VALUES ('main', 'ISSUE-20261115-001', 'Issue', 'Existing description', 'smart_analysis', 'service', 'env', 'owner', 1, 1), ('other', 'ISSUE-20261115-002', 'Other', '', 'smart_analysis', 'service', 'env', 'owner', 1, 1)",
      "INSERT INTO issue_workspaces (issue_id, created_at, updated_at) VALUES ('main', 1, 1), ('other', 1, 1)",
      initialComment,
    ]);
    const { client } = database;
    // 0081 later drops issue_comments; this test covers the 0078 contract while comments still existed.
    await migrateBefore(database, path.join(root, "before-comment-removal"), "0081_drop_issue_comments");
    let revision = 0;
    const assertState = async () => {
      assert.deepEqual(
        client
          .prepare("SELECT id, detail_revision, updated_at FROM issues ORDER BY id")
          .all()
          .map((row) => ({ ...row })),
        [
          { id: "main", detail_revision: revision, updated_at: 1 },
          { id: "other", detail_revision: 0, updated_at: 1 },
        ],
      );
    };
    await assertState();
    assert.equal(client.prepare("SELECT description FROM issues WHERE id = 'main'").get()?.description, "Existing description");
    assert.equal(client.prepare("SELECT body FROM issue_comments WHERE id = 'old'").get()?.body, "Existing comment");

    const descriptionEdit = "UPDATE issues SET description = 'Edited' WHERE id = 'main'";
    const addAttachment =
      "INSERT INTO issue_attachments (id, issue_id, file_name, media_type, size, object_key, sha256, uploaded_by, created_at) VALUES ('attachment', 'main', 'sample.txt', 'text/plain', 1, '.attachment-sample', 'digest', 'owner', 1)";
    // The earlier changes and their version increments must roll back when a later statement fails.
    assert.throws(() => writeBatch(client, [descriptionEdit, addAttachment, initialComment]), /UNIQUE/);
    await assertState();
    assert.equal(client.prepare("SELECT description FROM issues WHERE id = 'main'").get()?.description, "Existing description");
    assert.equal(client.prepare("SELECT count(*) AS count FROM issue_attachments").get()?.count, 0);

    for (const change of [
      descriptionEdit,
      "INSERT INTO issue_comments (id, issue_id, author_subject, body, created_at) VALUES ('new', 'main', 'owner', 'New comment', 1)",
      addAttachment,
      "DELETE FROM issue_attachments WHERE id = 'attachment'",
      "INSERT INTO issue_relations (issue_id, related_issue_id, created_at) VALUES ('main', 'other', 1)",
      "DELETE FROM issue_relations WHERE issue_id = 'main'",
      "INSERT INTO issue_service_scopes (issue_id, service_id, created_at) VALUES ('main', 'included', 1)",
      "DELETE FROM issue_service_scopes WHERE issue_id = 'main'",
      "INSERT INTO issue_repositories (id, issue_id, url, base_branch, created_at, updated_at) VALUES ('repo', 'main', 'https://example.test/orders.git', 'main', 1, 1)",
      "UPDATE issue_repositories SET base_branch = 'develop' WHERE id = 'repo'",
      "DELETE FROM issue_repositories WHERE id = 'repo'",
      "INSERT INTO issue_scope_transitions (id, issue_id, actor_subject, action, from_service_key, from_service_name, from_work_mode, to_service_key, to_service_name, to_work_mode, plan_hash, repositories, created_at) VALUES ('change', 'main', 'owner', 'rebind_read_only', 'orders', 'Orders', 'test_analysis', 'billing', 'Billing', 'test_analysis', 'fixture', '{}', 1)",
      "INSERT INTO issue_pilot_sessions (issue_id, session_file, workspace_path, created_at, updated_at) VALUES ('main', '.session-1.jsonl', '.', 1, 1)",
      "UPDATE issue_pilot_sessions SET session_file = '.session-2.jsonl' WHERE issue_id = 'main'",
    ]) {
      client.prepare(change).run();
      revision++;
      await assertState();
    }
    client.prepare(descriptionEdit).run();
    await assertState();

    // A cascading deletion must not create a version or change the surviving Issue.
    client.exec("INSERT INTO issue_relations (issue_id, related_issue_id, created_at) VALUES ('main', 'other', 1)");
    client.exec("DELETE FROM issues WHERE id = 'main'");
    assert.deepEqual(
      client
        .prepare("SELECT id, detail_revision FROM issues")
        .all()
        .map((row) => ({ ...row })),
      [{ id: "other", detail_revision: 0 }],
    );
    assert.deepEqual(client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(client.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
