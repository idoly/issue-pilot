import { registerTestRepositories } from "../helpers/repositories.ts";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";
import { failsWith } from "../helpers/sqlite.ts";
import { environments, serviceDeploymentRepositories, serviceDeployments, serviceRepositories, services, subjects } from "../../src/db/schema.ts";
import { configuredCapabilities } from "../../src/domain/contracts.ts";

test("preserves issue, CC, and session data when removing unused metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const migrationSource = resolve("drizzle");
  // Folder names start with a UTC timestamp followed by the historical tag, so name order is migration order.
  const migrationTags = (await readdir(migrationSource, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
    .map((name) => name.replace(/^\d{14}_/, ""));
  assert.deepEqual(migrationTags.slice(31), [
    "0031_remove_unused_issue_metadata",
    "0032_remove_redundant_pi_session_id",
    "0033_repository_deployment_branches",
    "0034_issue_repository_workspace_names",
    "0035_issue_deployment_scope",
    "0036_issue_status_resolution",
    "0037_managed_users",
    "0038_global_agent_configuration",
    "0039_dms_database_targets",
    "0040_dms_schema_selector",
    "0041_related_issues",
    "0042_issue_pins",
    "0043_issue_scope_transitions",
    "0044_db_database_targets",
    "0045_user_roles_credentials",
    "0046_user_git_ssh_only",
    "0047_repository_catalog",
    "0048_capability_switches",
    "0049_mcp_services",
    "0050_resource_catalog",
    "0051_issue_service_scopes",
    "0052_deployment_capabilities",
    "0053_inline_capability_credentials",
    "0054_personal_production_credentials",
    "0055_mcp_stdio",
    "0056_agent_codemode",
    "0057_agent_runtime",
    "0058_management_role",
    "0059_retire_native_adapters",
    "0060_dingtalk_issue_imports",
    "0061_flat_issue_attachment_names",
    "0062_retire_production_data",
    "0063_page_configuration",
    "0064_shared_sls_credentials",
    "0065_shared_dms_credentials",
    "0066_shared_agent_api_key",
    "0067_personal_model_credentials",
    "0068_dbhub_targets",
    "0069_application_parameters",
    "0070_issue_type_guard",
    "0071_repository_groups",
    "0072_sls_scope_identity",
    "0073_index_issue_recovery",
    "0074_issue_search_configuration",
    "0075_derive_dbhub_connections",
    "0076_issue_data_publication",
    "0077_workspace_release_state",
    "0078_issue_detail_revision",
    "0079_global_agent_revision",
    "0080_closed_domain_guards",
    "0081_drop_issue_comments",
    "0082_retire_private_secrets",
    "0083_redundant_trigger_cleanup",
    "0084_issue_versions",
    "0085_dgate",
    "0086_personal_mcp",
    "0087_mcp_scope_guard",
    "0088_retire_issue_versions",
    "0089_ticketops_import",
  ]);
  const database = openDatabase(file);
  const { db, client, close } = database;
  try {
    await migrateBefore(database, migrations, "0031_remove_unused_issue_metadata");
    const applied = client.prepare("select count(*) count from __drizzle_migrations").get()!.count;
    client.exec("pragma foreign_keys = on");
    const now = Date.now();
    for (const statement of [
      "insert into subjects (subject, display_name, created_at, updated_at) values ('reporter', 'Reporter', 1, 1), ('recipient', 'Recipient', 1, 1)",
      "insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)",
      "insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)",
      "insert into service_repositories (id, service_id, url, created_at, updated_at) values ('orders-api', 'service', 'git@example.test:team/orders-api.git', 1, 1), ('orders-web', 'service', 'https://example.test/team/orders-web.git', 1, 1)",
      'insert into service_deployments (id, service_id, environment_id, base_branch, config, created_at, updated_at) values (\'test-deployment\', \'service\', \'environment\', \'develop\', \'{"agent":{"provider":"enterprise-ai","model":"engineering-model","thinkingLevel":"high"}}\', 1, 1)',
      `insert into issues (id, key, title, type, service_id, environment_id, reporter_subject, version, created_at, updated_at) values ('issue', 'ISSUE-20260809-001', 'Preserved', 'smart_analysis', 'service', 'environment', 'reporter', 7, ${now}, ${now})`,
      "insert into issue_repositories (id, issue_id, url, base_branch, working_branch, local_path, commit_before, created_at, updated_at) values ('issue-repository', 'issue', 'git@example.test:team/orders-api.git', 'develop', 'hotfix-issue-20260809-001', '/state/workspaces/issue-20260809-001/orders-api', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 1)",
      "insert into issue_cc_recipients (issue_id, subject, created_at) values ('issue', 'recipient', 2)",
      "insert into issue_history (id, issue_id, actor_subject, action, changes, created_at) values ('history', 'issue', 'reporter', 'created', '{}', 3)",
      "insert into issue_pilot_sessions (issue_id, pi_session_id, session_file, workspace_path, created_at, updated_at) values ('issue', 'pi-session', '/sessions/issue.jsonl', '/workspaces/issue', 4, 4)",
    ])
      client.prepare(statement).run();

    assert.throws(() => migrate(db, { migrationsFolder: migrationSource }), failsWith(/issue_recovery_state_invalid/));
    assert.equal(client.prepare("select count(*) count from __drizzle_migrations").get()!.count, applied);
    client.exec("insert into issue_workspaces (issue_id, status, created_at, updated_at) values ('issue', 'failed', 1, 1)");
    client.exec("update issues set status = 'pending' where id = 'issue'");
    await migrateBefore(database, join(root, "before-ticketops"), "0089_ticketops_import");
    client.exec("insert into dingtalk_issue_imports values ('base','table','row','issue','original','reporter',17)");
    client.exec("insert into user_credentials (subject,git_private_key,revision,updated_at) values ('reporter','fixture',4,17)");
    migrate(db, { migrationsFolder: migrationSource });
    assert.deepEqual(
      { ...client.prepare("select * from issue_imports").get() },
      { provider: "dingtalk", namespace: "base", collection: "table", record_id: "row", issue_id: "issue", source_url: "original", imported_by: "reporter", created_at: 17 },
    );
    assert.deepEqual(
      { ...client.prepare("select ticketops,revision,git_private_key from user_credentials where subject='reporter'").get() },
      { ticketops: null, revision: 4, git_private_key: "fixture" },
    );
    assert.deepEqual(client.prepare("pragma foreign_key_check").all(), []);

    assert.deepEqual(
      client
        .prepare("select key, title, status from issues")
        .all()
        .map((row) => ({ ...row })),
      [{ key: "ISSUE-20260809-001", title: "Preserved", status: "open" }],
    );
    assert.deepEqual(
      client
        .prepare("select day, last_value from issue_key_sequences")
        .all()
        .map((row) => ({ ...row })),
      [{ day: "20260809", last_value: 1 }],
    );
    assert.deepEqual(
      client
        .prepare("select issue_id, subject from issue_cc_recipients")
        .all()
        .map((row) => ({ ...row })),
      [{ issue_id: "issue", subject: "recipient" }],
    );
    assert.deepEqual(
      client
        .prepare("select issue_id, session_file from issue_pilot_sessions")
        .all()
        .map((row) => ({ ...row })),
      [{ issue_id: "issue", session_file: "/sessions/issue.jsonl" }],
    );
    assert.deepEqual(
      client
        .prepare("select id, workspace_name from issue_repositories")
        .all()
        .map((row) => ({ ...row })),
      [{ id: "issue-repository", workspace_name: "orders-api" }],
    );
    assert.throws(() =>
      client.exec(
        "insert into issue_repositories (id, issue_id, url, base_branch, working_branch, local_path, workspace_name, commit_before, created_at, updated_at) values ('duplicate-workspace', 'issue', 'git@example.test:team/other.git', 'develop', 'hotfix-other', '/state/workspaces/issue-20260809-001/orders-api', 'orders-api', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1)",
      ),
    );
    assert.equal(client.prepare("select name from sqlite_master where type = 'table' and name = 'issue_history'").all().length, 0);
    assert.equal(
      client
        .prepare("pragma table_info('issues')")
        .all()
        .some((column) => column.name === "version"),
      false,
    );
    assert.equal(
      client
        .prepare("pragma table_info('issue_cc_recipients')")
        .all()
        .some((column) => column.name === "created_at"),
      false,
    );
    assert.equal(
      client
        .prepare("pragma table_info('issue_pilot_sessions')")
        .all()
        .some((column) => column.name === "pi_session_id"),
      false,
    );
    assert.equal(
      client
        .prepare("pragma table_info('service_deployments')")
        .all()
        .some((column) => column.name === "base_branch"),
      false,
    );
    assert.deepEqual(
      client
        .prepare("select provider, model, thinking_level from global_agent_configuration")
        .all()
        .map((row) => ({ ...row })),
      [{ provider: "enterprise-ai", model: "engineering-model", thinking_level: "high" }],
    );
    assert.deepEqual(
      client
        .prepare("select config from service_deployments")
        .all()
        .map((row) => ({ ...row })),
      [{ config: "{}" }],
    );
    assert.deepEqual(
      client
        .prepare("select name from sqlite_master where type = 'trigger' and name like '%deployment%' order by name")
        .all()
        .map((row) => row.name),
      [
        "issues_deployment_required_insert",
        "issues_deployment_required_update",
        "service_deployments_included_issues_restrict_delete",
        "service_deployments_included_issues_restrict_update",
        "service_deployments_issues_restrict_delete",
        "service_deployments_issues_restrict_update",
      ],
    );
    assert.deepEqual(
      client
        .prepare("select name from sqlite_master where type = 'trigger' and name like '%resolution_state%' order by name")
        .all()
        .map((row) => row.name),
      ["issues_resolution_state_insert", "issues_resolution_state_update"],
    );
    assert.deepEqual(
      client
        .prepare("select id, alias from service_repositories order by id")
        .all()
        .map((row) => ({ ...row })),
      [
        { id: "orders-api", alias: "orders-api" },
        { id: "orders-web", alias: "orders-web" },
      ],
    );
    assert.deepEqual(
      client
        .prepare("select deployment_id, repository_id, base_branch from service_deployment_repositories order by repository_id")
        .all()
        .map((row) => ({ ...row })),
      [
        { deployment_id: "test-deployment", repository_id: "orders-api", base_branch: "develop" },
        { deployment_id: "test-deployment", repository_id: "orders-web", base_branch: "develop" },
      ],
    );
    assert.throws(() => client.exec("insert into issue_cc_recipients (issue_id, subject) values ('issue', 'recipient')"));
    assert.throws(() => client.exec("insert into issue_cc_recipients (issue_id, subject) values ('missing', 'recipient')"));
    assert.equal(client.prepare("pragma foreign_key_check").all().length, 0);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("migrates each configured DMS database into the explicit target collection", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-dms-target-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const migrationSource = resolve("drizzle");
  const database = openDatabase(file);
  const { db, client, close } = database;
  try {
    await migrateBefore(database, migrations, "0039_dms_database_targets");
    client.exec("insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)");
    client.exec("insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)");
    const previousDms = {
      url: "https://dms.example.test/sse",
      authorization: "Bearer token",
      instanceId: "456",
      instanceHost: "db.example.test",
      instancePort: "3306",
      instanceLabel: "ORDERS-PROD · db.example.test:3306 · mysql/product",
      databaseId: "123",
      databaseLabel: "orders",
    };
    client
      .prepare("insert into service_deployments (id, service_id, environment_id, config, created_at, updated_at) values ('deployment', 'service', 'environment', ?, 1, 1)")
      .run(JSON.stringify({ dms: previousDms }));
    migrate(db, { migrationsFolder: migrationSource });
    const [row] = client.prepare("select config from service_deployments where id = 'deployment'").all();
    const stored = JSON.parse(String(row!.config));
    assert.equal(stored.dms.authorization, undefined);
    assert.equal(stored.dms.url, undefined);
    const shared = client.prepare("SELECT shared_dms_credentials FROM application_settings WHERE id=1").get()!;
    assert.deepEqual(JSON.parse(String(shared.shared_dms_credentials)), { url: previousDms.url, authorization: previousDms.authorization });
    assert.ok(!("connectionId" in stored.dms));
    const target = stored.dms.databases[0];
    assert.deepEqual(target, { instanceAlias: "ORDERS-PROD", schemaName: "orders", instanceId: "456", instanceHost: "db.example.test", instancePort: "3306", databaseId: "123" });
    assert.equal(client.prepare("select count(*) count from sqlite_master where name = '_dms_database_targets_guard'").get()!.count, 0);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to guess an incomplete DMS database scope during migration", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-invalid-dms-target-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const migrationSource = resolve("drizzle");
  const database = openDatabase(file);
  const { db, client, close } = database;
  try {
    await migrateBefore(database, migrations, "0039_dms_database_targets");
    const applied = client.prepare("select count(*) count from __drizzle_migrations").get()!.count;
    client.exec("insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)");
    client.exec("insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)");
    client
      .prepare("insert into service_deployments (id, service_id, environment_id, config, created_at, updated_at) values ('deployment', 'service', 'environment', ?, 1, 1)")
      .run(JSON.stringify({ dms: { url: "https://dms.example.test/sse", authorization: "Bearer token" } }));
    assert.throws(() => migrate(db, { migrationsFolder: migrationSource }), failsWith(/CHECK constraint failed/));
    assert.equal(client.prepare("select count(*) count from __drizzle_migrations").get()!.count, applied);
    assert.deepEqual(JSON.parse(String(client.prepare("select config from service_deployments").get()!.config)), {
      dms: { url: "https://dms.example.test/sse", authorization: "Bearer token" },
    });
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("migrates each native MySQL configuration into an explicit target collection", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-db-target-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const database = openDatabase(file);
  const { client, close } = database;
  try {
    await migrateBefore(database, migrations, "0044_db_database_targets");
    client.exec("insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)");
    client.exec("insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)");
    const previousDb = { url: "mysql://db.example.test:3306/orders", username: "reader", password: "db-secret" };
    client
      .prepare("insert into service_deployments (id, service_id, environment_id, config, created_at, updated_at) values ('deployment', 'service', 'environment', ?, 1, 1)")
      .run(JSON.stringify({ db: previousDb }));
    // Stop before 0082: this case verifies the 0044 conversion, and 0082 later removes the retired db key.
    await migrateThrough(database, join(root, "through-before-secret-retirement"), "0081_drop_issue_comments");
    const [row] = client.prepare("select config from service_deployments where id = 'deployment'").all();
    assert.deepEqual(JSON.parse(String(row!.config)), { db: { databases: [previousDb] } });
    assert.equal(client.prepare("select count(*) count from sqlite_master where name = '_db_database_targets_guard'").get()!.count, 0);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to migrate an incomplete native MySQL configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-invalid-db-target-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const migrationSource = resolve("drizzle");
  const database = openDatabase(file);
  const { db, client, close } = database;
  try {
    await migrateBefore(database, migrations, "0044_db_database_targets");
    const applied = client.prepare("select count(*) count from __drizzle_migrations").get()!.count;
    client.exec("insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)");
    client.exec("insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)");
    client
      .prepare("insert into service_deployments (id, service_id, environment_id, config, created_at, updated_at) values ('deployment', 'service', 'environment', ?, 1, 1)")
      .run(JSON.stringify({ db: { url: "mysql://db.example.test:3306/orders", username: "reader" } }));
    assert.throws(() => migrate(db, { migrationsFolder: migrationSource }), failsWith(/CHECK constraint failed/));
    assert.equal(client.prepare("select count(*) count from __drizzle_migrations").get()!.count, applied);
    assert.deepEqual(JSON.parse(String(client.prepare("select config from service_deployments").get()!.config)), { db: { url: "mysql://db.example.test:3306/orders", username: "reader" } });
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to install resolution triggers over inconsistent Issue state", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-resolution-migration-"));
  const file = join(root, "issues.db");
  const migrations = join(root, "migrations");
  const migrationSource = resolve("drizzle");
  const database = openDatabase(file);
  const { db, client, close } = database;
  try {
    await migrateBefore(database, migrations, "0036_issue_status_resolution");
    const applied = client.prepare("select count(*) count from __drizzle_migrations").get()!.count;
    client.exec("insert into subjects (subject, display_name, created_at, updated_at) values ('reporter', 'Reporter', 1, 1)");
    client.exec("insert into environments (id, key, name, kind, created_at, updated_at) values ('environment', 'test', 'Test', 'test', 1, 1)");
    client.exec("insert into services (id, key, name, description, created_at, updated_at) values ('service', 'orders', 'Orders', '', 1, 1)");
    client.exec("insert into service_deployments (id, service_id, environment_id, config, created_at, updated_at) values ('deployment', 'service', 'environment', '{}', 1, 1)");
    client
      .prepare(
        "insert into issues (id, key, title, type, status, service_id, environment_id, reporter_subject, created_at, updated_at) values ('issue', 'ISSUE-20260809-002', 'Invalid resolution', 'smart_analysis', 'resolved', 'service', 'environment', 'reporter', 1, 1)",
      )
      .run();

    assert.throws(() => migrate(db, { migrationsFolder: migrationSource }), failsWith(/issue_resolution_state_invalid/));
    assert.equal(client.prepare("select name from sqlite_master where type = 'trigger' and name like '%resolution_state%'").all().length, 0);
    assert.equal(client.prepare("select name from sqlite_temp_master where name like '_issue_resolution_state_check%'").all().length, 0);
    assert.equal(client.prepare("select count(*) count from __drizzle_migrations").get()!.count, applied);

    client.exec("update issues set resolved_at = 1 where id = 'issue'");
    client.exec("insert into issue_workspaces (issue_id, status, created_at, updated_at) values ('issue', 'ready', 1, 1)");
    migrate(db, { migrationsFolder: migrationSource });
    assert.deepEqual(
      client
        .prepare("select name from sqlite_master where type = 'trigger' and name like '%resolution_state%' order by name")
        .all()
        .map((row) => row.name),
      ["issues_resolution_state_insert", "issues_resolution_state_update"],
    );
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("creates a private SQLite database with JSON, dates, transactions, and foreign keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-sqlite-"));
  const file = join(root, "issues.db");
  const { db, client, close } = openDatabase(file);
  try {
    migrate(db, { migrationsFolder: resolve("drizzle") });
    assert.deepEqual(
      client
        .prepare("pragma busy_timeout")
        .all()
        .map((row) => ({ ...row })),
      [{ timeout: 5_000 }],
    );
    db.transaction((transaction) => {
      transaction.insert(subjects).values({ subject: "demo-owner", displayName: "Owner", email: "owner@example.com" }).run();
      transaction.insert(environments).values({ key: "test", name: "Test", kind: "test" }).run();
    });
    assert.deepEqual(
      client
        .prepare("pragma busy_timeout")
        .all()
        .map((row) => ({ ...row })),
      [{ timeout: 5_000 }],
    );
    const [environment] = await db.select().from(environments);
    assert.ok(environment?.createdAt instanceof Date);
    const [prod] = await db.insert(environments).values({ key: "prod", name: "Prod", kind: "prod" }).returning();
    const [service] = await db.insert(services).values({ key: "orders", name: "Orders", description: "" }).returning();
    await registerTestRepositories(db, ["git@example.test:orders.git", "git@example.test:second.git", "git@example.test:third.git"]);
    const [repository] = await db.insert(serviceRepositories).values({ serviceId: service!.id, alias: "orders", url: "git@example.test:orders.git" }).returning();
    const [testDeployment] = await db
      .insert(serviceDeployments)
      .values({
        serviceId: service!.id,
        environmentId: environment!.id,
        config: {},
      })
      .returning();
    assert.throws(
      () =>
        client
          .prepare("insert into issues (id, key, title, type, reporter_subject, environment_id, created_at, updated_at) values (?, ?, ?, 'smart_analysis', ?, ?, ?, ?)")
          .run("invalid-scope", "ISSUE-20260805-001", "Invalid scope", "demo-owner", environment!.id, Date.now(), Date.now()),
      /issue_scope_required/,
    );
    client
      .prepare("insert into issues (id, key, title, type, reporter_subject, service_id, environment_id, created_at, updated_at) values (?, ?, ?, 'smart_analysis', ?, ?, ?, ?, ?)")
      .run("valid-scope", "ISSUE-20260805-002", "Valid scope", "demo-owner", service!.id, environment!.id, Date.now(), Date.now());
    assert.throws(
      () =>
        client
          .prepare(
            "insert into issues (id, key, title, type, status, reporter_subject, service_id, environment_id, created_at, updated_at) values (?, ?, ?, 'smart_analysis', 'resolved', ?, ?, ?, ?, ?)",
          )
          .run("invalid-resolution", "ISSUE-20260805-004", "Invalid resolution", "demo-owner", service!.id, environment!.id, Date.now(), Date.now()),
      /issue_resolution_state_invalid/,
    );
    assert.throws(() => client.prepare("update issues set status = 'resolved' where id = ?").run("valid-scope"), /issue_resolution_state_invalid/);
    client.prepare("update issues set status = 'resolved', resolved_at = ? where id = ?").run(Date.now(), "valid-scope");
    assert.throws(() => client.prepare("update issues set status = 'open' where id = ?").run("valid-scope"), /issue_resolution_state_invalid/);
    client.prepare("update issues set status = 'open', resolved_at = null where id = ?").run("valid-scope");
    assert.throws(() => client.prepare("update issues set service_id = null where id = ?").run("valid-scope"), /issue_scope_required/);
    assert.throws(
      () =>
        client
          .prepare("insert into issues (id, key, title, type, reporter_subject, service_id, environment_id, created_at, updated_at) values (?, ?, ?, 'smart_analysis', ?, ?, ?, ?, ?)")
          .run("missing-deployment", "ISSUE-20260805-003", "Missing deployment", "demo-owner", service!.id, prod!.id, Date.now(), Date.now()),
      /issue_deployment_required/,
    );
    assert.throws(() => client.prepare("update issues set environment_id = ? where id = ?").run(prod!.id, "valid-scope"), /issue_deployment_required/);
    const deploymentIsUsed = (error: unknown) => {
      let cause = error;
      while (cause && typeof cause === "object") {
        if (cause instanceof Error && cause.message.includes("deployment_is_used_by_issues")) return true;
        cause = "cause" in cause ? cause.cause : undefined;
      }
      return false;
    };
    await assert.rejects(db.update(serviceDeployments).set({ environmentId: prod!.id }).where(eq(serviceDeployments.id, testDeployment!.id)), deploymentIsUsed);
    await assert.rejects(db.delete(serviceDeployments).where(eq(serviceDeployments.id, testDeployment!.id)), deploymentIsUsed);
    const [prodDeployment] = await db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: prod!.id, config: {} }).returning();
    const deployments = [testDeployment!, prodDeployment!];
    await db.insert(serviceDeploymentRepositories).values([
      { deploymentId: testDeployment!.id, repositoryId: repository!.id, baseBranch: "develop" },
      { deploymentId: prodDeployment!.id, repositoryId: repository!.id, baseBranch: "release" },
    ]);
    assert.deepEqual(
      deployments.map(({ config }) => configuredCapabilities(config)),
      [[], []],
    );
    assert.deepEqual((await db.select().from(serviceDeploymentRepositories)).map((branch) => branch.baseBranch).sort(), ["develop", "release"]);
    await assert.rejects(db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: environment!.id, config: {} }));
    await db.insert(serviceRepositories).values({ serviceId: service!.id, alias: "second", url: "git@example.test:second.git" });
    await assert.rejects(db.insert(serviceRepositories).values({ serviceId: service!.id, alias: "second", url: "git@example.test:third.git" }));
    assert.equal((await db.select().from(serviceRepositories)).length, 2);
    assert.equal(client.prepare("pragma foreign_key_check").all().length, 0);
    const applicationTables = client.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__drizzle_migrations' order by name").all();
    assert.deepEqual(
      applicationTables.map((row) => row.name),
      [
        "application_settings",
        "capability_switches",
        "environments",
        "global_agent_configuration",
        "issue_attachments",
        "issue_cc_recipients",
        "issue_imports",
        "issue_key_sequences",
        "issue_pilot_sessions",
        "issue_pins",
        "issue_relations",
        "issue_repositories",
        "issue_scope_transitions",
        "issue_service_scopes",
        "issue_workspaces",
        "issues",
        "mcp_services",
        "repositories",
        "retired_issue_attachments",
        "retired_issue_versions",
        "service_deployment_repositories",
        "service_deployments",
        "service_repositories",
        "services",
        "subjects",
        "user_credentials",
        "user_preferences",
      ],
    );
    const issueColumns = client.prepare("pragma table_info('issues')").all();
    assert.deepEqual(
      issueColumns.map((column) => column.name),
      [
        "id",
        "key",
        "title",
        "description",
        "status",
        "priority",
        "type",
        "service_id",
        "environment_id",
        "reporter_subject",
        "assignee_subject",
        "resolved_at",
        "created_at",
        "updated_at",
        "detail_revision",
      ],
    );
    const subjectColumns = client.prepare("pragma table_info('subjects')").all();
    assert.deepEqual(
      subjectColumns.map((column) => column.name),
      ["subject", "display_name", "email", "created_at", "updated_at", "active", "role", "is_admin", "revision"],
    );
    assert.equal((await db.select().from(subjects).where(eq(subjects.subject, "demo-owner")))[0]!.active, true);
    const serviceRepositoryColumns = client.prepare("pragma table_info('service_repositories')").all();
    assert.deepEqual(
      serviceRepositoryColumns.map((column) => column.name),
      ["id", "service_id", "alias", "url", "created_at", "updated_at"],
    );
    const deploymentColumns = client.prepare("pragma table_info('service_deployments')").all();
    assert.deepEqual(
      deploymentColumns.map((column) => column.name),
      ["id", "service_id", "environment_id", "config", "created_at", "updated_at"],
    );
    const deploymentRepositoryColumns = client.prepare("pragma table_info('service_deployment_repositories')").all();
    assert.deepEqual(
      deploymentRepositoryColumns.map((column) => column.name),
      ["deployment_id", "repository_id", "base_branch", "created_at", "updated_at"],
    );
    const repositoryColumns = client.prepare("pragma table_info('issue_repositories')").all();
    assert.deepEqual(
      repositoryColumns.map((column) => column.name),
      ["id", "issue_id", "url", "base_branch", "working_branch", "local_path", "commit_before", "created_at", "updated_at", "workspace_name"],
    );
    const relationColumns = client.prepare("pragma table_info('issue_relations')").all();
    assert.deepEqual(
      relationColumns.map((column) => column.name),
      ["issue_id", "related_issue_id", "created_at"],
    );
    const pinColumns = client.prepare("pragma table_info('issue_pins')").all();
    assert.deepEqual(
      pinColumns.map((column) => column.name),
      ["subject", "issue_id", "created_at"],
    );
    const transitionColumns = client.prepare("pragma table_info('issue_scope_transitions')").all();
    assert.deepEqual(
      transitionColumns.map((column) => column.name),
      [
        "id",
        "issue_id",
        "actor_subject",
        "action",
        "from_service_key",
        "from_service_name",
        "from_work_mode",
        "to_service_key",
        "to_service_name",
        "to_work_mode",
        "plan_hash",
        "repositories",
        "created_at",
      ],
    );
    const workspaceColumns = client.prepare("pragma table_info('issue_workspaces')").all();
    assert.deepEqual(
      workspaceColumns.map((column) => column.name),
      ["issue_id", "status", "runtime_ready", "last_error", "created_at", "updated_at", "released_at"],
    );
    const sessionColumns = client.prepare("pragma table_info('issue_pilot_sessions')").all();
    assert.deepEqual(
      sessionColumns.map((column) => column.name),
      ["issue_id", "session_file", "created_at", "updated_at"],
    );
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});
