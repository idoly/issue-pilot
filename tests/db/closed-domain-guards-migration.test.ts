import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

import { openDatabase } from "../../src/db/client.ts";
import { constraintFailure } from "../../src/db/constraints.ts";
import { migrateBefore } from "./migration-fixture.ts";
import { failsWith, writeBatch } from "../helpers/sqlite.ts";

test("guards closed Issue, Workspace and Environment domains and included-service deployments without coercing rows", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-closed-domains-"));
  const database = openDatabase(path.join(root, "issues.db"));
  const { client } = database;
  const current = () => migrate(database.db, { migrationsFolder: path.resolve("drizzle") });
  try {
    await migrateBefore(database, path.join(root, "before-closed-domains"), "0080_closed_domain_guards");
    writeBatch(client, [
      "INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('owner', 'developer', 1, 1, 1)",
      "INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('env', 'test', 'Test', 'test', 1, 1), ('other-env', 'dev', 'Dev', 'dev', 1, 1), ('prod-env', 'prod', 'Prod', 'prod', 1, 1)",
      "INSERT INTO services (id, key, name, created_at, updated_at) VALUES ('entry', 'orders', 'Orders', 1, 1), ('included', 'billing', 'Billing', 1, 1)",
      "INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('entry-test', 'entry', 'env', '{}', 1, 1), ('included-test', 'included', 'env', '{}', 1, 1), ('included-dev', 'included', 'other-env', '{}', 1, 1)",
      "INSERT INTO issues (id, key, title, type, service_id, environment_id, reporter_subject, created_at, updated_at) VALUES ('issue', 'ISSUE-20261117-001', 'Issue', 'smart_analysis', 'entry', 'env', 'owner', 1, 1)",
      "INSERT INTO issue_workspaces (issue_id, created_at, updated_at) VALUES ('issue', 1, 1)",
      "INSERT INTO issue_service_scopes (issue_id, service_id, created_at) VALUES ('issue', 'included', 1)",
    ]);

    // Each pre-existing out-of-domain value blocks the upgrade instead of being rewritten.
    for (const [corrupt, restore] of [
      ["UPDATE issues SET status = 'closed'", "UPDATE issues SET status = 'open'"],
      ["UPDATE issues SET priority = 'urgent'", "UPDATE issues SET priority = 'p2'"],
      ["UPDATE issue_workspaces SET status = 'archived'", "UPDATE issue_workspaces SET status = 'not_created'"],
      ["UPDATE environments SET kind = 'staging' WHERE id = 'other-env'", "UPDATE environments SET kind = 'dev' WHERE id = 'other-env'"],
    ] as const) {
      client.prepare(corrupt).run();
      assert.throws(current, failsWith(/CHECK constraint failed/), corrupt);
      client.prepare(restore).run();
    }
    current();
    client.exec("PRAGMA foreign_keys = ON");

    for (const [statement, code] of [
      ["UPDATE issues SET status = 'closed'", "invalid_issue_status"],
      ["UPDATE issues SET priority = 'urgent'", "invalid_issue_priority"],
      ["UPDATE issue_workspaces SET status = 'archived'", "invalid_workspace_status"],
      ["UPDATE environments SET kind = 'staging' WHERE id = 'other-env'", "invalid_environment_kind"],
      [
        "INSERT INTO issues (id, key, title, type, status, service_id, environment_id, reporter_subject, created_at, updated_at) VALUES ('bad', 'ISSUE-20261117-002', 'Bad', 'smart_analysis', 'closed', 'entry', 'env', 'owner', 1, 1)",
        "invalid_issue_status",
      ],
      [
        "INSERT INTO issues (id, key, title, type, priority, service_id, environment_id, reporter_subject, created_at, updated_at) VALUES ('bad', 'ISSUE-20261117-002', 'Bad', 'smart_analysis', 'p9', 'entry', 'env', 'owner', 1, 1)",
        "invalid_issue_priority",
      ],
      ["INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('stage', 'stage', 'Stage', 'staging', 1, 1)", "invalid_environment_kind"],
    ] as const)
      assert.throws(() => client.prepare(statement).run(), new RegExp(code), statement);
    assert.throws(() => client.exec("INSERT INTO issue_workspaces (issue_id, status, created_at, updated_at) VALUES ('missing', 'archived', 1, 1)"), /invalid_workspace_status/);

    // Values inside the closed sets, including the recovery transitions, still apply.
    writeBatch(client, [
      "UPDATE issues SET status = 'in_progress', priority = 'p0'",
      "UPDATE issue_workspaces SET status = 'running'",
      "UPDATE issue_workspaces SET status = 'failed'",
      "UPDATE issues SET status = 'pending'",
      "UPDATE environments SET kind = 'dev' WHERE id = 'other-env'",
    ]);

    // The included service's deployment in the Issue environment is protected; its other deployments are not.
    assert.throws(
      () => client.exec("DELETE FROM service_deployments WHERE id = 'included-test'"),
      (error: unknown) => constraintFailure(error)?.message === "deployment_is_used_by_issues",
    );
    assert.throws(() => client.exec("UPDATE service_deployments SET environment_id = 'prod-env' WHERE id = 'included-test'"), /deployment_is_used_by_issues/);
    client.exec("DELETE FROM service_deployments WHERE id = 'included-dev'");
    client.exec("DELETE FROM issue_service_scopes WHERE issue_id = 'issue'");
    client.exec("DELETE FROM service_deployments WHERE id = 'included-test'");

    assert.equal(client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
