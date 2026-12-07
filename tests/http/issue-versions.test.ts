import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyInstance } from "fastify";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { openDatabase } from "../../src/db/client.ts";
import { issues } from "../../src/db/schema.ts";
import { versionPromptContext } from "../../src/issues/version.ts";
import { eq } from "drizzle-orm";
import { createApiFixture, createService, editIssue, issueMetadataPayload } from "./fixture.ts";

const developer = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const product = { "x-issue-pilot-subject": "product@example.test" };
const tester = { "x-issue-pilot-subject": "tester@example.test" };

type Summary = { id: string; versionName: string | null; parentId: string | null; dependsOn: string[]; contentRevision: number; approval: { state: string; by: string | null } | null };

/** A version's main Issue plans from production; every other Issue here is a development feature. */
async function create(app: FastifyInstance, payload: Record<string, unknown>, headers: Record<string, string> = developer) {
  return app.inject({
    method: "POST",
    url: "/api/issues",
    headers,
    payload: { ...issueMetadataPayload(String(payload.title ?? "Issue")), serviceKey: "orders", workMode: payload.versionName ? "production_analysis" : "development_feature", ...payload },
  });
}

async function created(app: FastifyInstance, payload: Record<string, unknown>): Promise<Summary> {
  const response = await create(app, payload);
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}

async function summary(app: FastifyInstance, key: string): Promise<Summary> {
  const response = await app.inject({ url: `/api/issues/${key}` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

function sql(databaseFile: string, statement: string) {
  const database = openDatabase(databaseFile);
  try {
    database.client.exec(statement);
  } finally {
    database.close();
  }
}

test("a version's main and child Issues are created with their rules", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Orders", ["dev"]);
    await createService(f.app, "Billing", ["dev"]);
    for (const [payload, code] of [
      [{ versionName: "../v1" }, "invalid_version_name"],
      [{ versionName: "v1", workMode: "development_fix" }, "version_requires_production_analysis"],
      [{ versionName: "v1", parentIssueKey: "ISSUE-20260101-001" }, "invalid_version_input"],
    ] as const) {
      const response = await create(f.app, payload);
      assert.equal(response.json().error, code, response.body);
    }
    const main = await created(f.app, { title: "v8.6.0", versionName: "v8.6.0" });
    assert.equal(main.versionName, "v8.6.0");
    assert.equal(main.approval, null);
    // A version number is not a task: creating a version starts no Agent round.
    assert.deepEqual(f.engine.enqueued, []);
    assert.equal((await create(f.app, { versionName: "v8.6.0" })).json().error, "version_name_exists");

    const plain = await created(f.app, { title: "Not a version" });
    for (const [payload, code] of [
      [{ parentIssueKey: plain.id }, "version_parent_unavailable"],
      [{ parentIssueKey: "ISSUE-20260101-001" }, "version_parent_unavailable"],
    ] as const) {
      const response = await create(f.app, payload);
      assert.equal(response.json().error, code, response.body);
    }
    const child = await created(f.app, { title: "Batch audit", parentIssueKey: main.id, workMode: "development_fix" });
    assert.deepEqual([child.parentId, child.versionName, child.approval?.state], [main.id, null, "pending"]);
    // A child may work in any development service; the version's services are its children's.
    const billing = await created(f.app, { title: "Statements", parentIssueKey: main.id, serviceKey: "billing" });
    assert.equal(billing.parentId, main.id);
    // Children that have not committed anything have nothing to merge yet.
    assert.deepEqual((await f.app.inject({ url: `/api/issues/${main.id}` })).json().version.children, { [child.id]: "unchanged", [billing.id]: "unchanged" });

    // A completed version accepts no children, and completing it waits for its children.
    sql(f.databaseFile, `UPDATE issues SET status = 'pending' WHERE key IN ('${main.id}', '${child.id}', '${billing.id}')`);
    f.engine.running.clear();
    const early = await f.app.inject({ method: "PATCH", url: `/api/issues/${main.id}/status`, headers: developer, payload: { status: "resolved" } });
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error, "version_has_unresolved_children");
    const removal = await f.app.inject({ method: "DELETE", url: `/api/issues/${main.id}`, headers: developer });
    assert.equal(removal.json().error, "version_has_children", removal.body);
    const move = await f.app.inject({ method: "POST", url: `/api/issues/${child.id}/scope-transition/plan`, headers: developer, payload: { serviceKey: "billing", workMode: "development_fix" } });
    assert.equal(move.json().error, "version_issue_scope_fixed", move.body);
    for (const key of [child.id, billing.id])
      assert.equal((await f.app.inject({ method: "PATCH", url: `/api/issues/${key}/status`, headers: developer, payload: { status: "resolved" } })).statusCode, 200);
    assert.equal((await f.app.inject({ method: "PATCH", url: `/api/issues/${main.id}/status`, headers: developer, payload: { status: "resolved" } })).statusCode, 200);
    assert.equal((await create(f.app, { parentIssueKey: main.id })).json().error, "version_parent_unavailable");

    // A version that never ran a round completes from open once it has no unresolved child.
    const empty = await created(f.app, { title: "v8.7.0", versionName: "v8.7.0" });
    const completed = await f.app.inject({ method: "PATCH", url: `/api/issues/${empty.id}/status`, headers: developer, payload: { status: "resolved" } });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().status, "resolved");
  } finally {
    await f.cleanup();
  }
});

test("approval names the content revision and goes stale only when the content changes", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Orders", ["dev"]);
    sql(f.databaseFile, "INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('product@example.test', 'product', 1, 1, 1), ('tester@example.test', 'test', 1, 1, 1)");
    // The main Issue only analyses production, yet creating a version still needs the developer role.
    const refused = await create(f.app, { title: "v1", versionName: "v1" }, product);
    assert.equal(refused.json().error, "developer_role_required", refused.body);
    const main = await created(f.app, { title: "v1", versionName: "v1" });
    const child = await created(f.app, { title: "Requirement", parentIssueKey: main.id });
    f.engine.running.clear();
    const approve = (key: string, contentRevision: number, headers: Record<string, string> = product) =>
      f.app.inject({ method: "POST", url: `/api/issues/${key}/approval`, headers, payload: { contentRevision } });

    assert.equal((await approve(child.id, child.contentRevision, tester)).json().error, "version_approval_role_required");
    assert.equal((await approve(main.id, main.contentRevision)).json().error, "version_approval_not_allowed");
    const approved = await approve(child.id, child.contentRevision);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.deepEqual([approved.json().approval.state, approved.json().approval.by], ["approved", "product@example.test"]);
    assert.equal((await approve(child.id, child.contentRevision, developer)).statusCode, 200, "approving again is accepted");

    // Assignment is not content; the approval stays valid.
    assert.equal((await editIssue(f.app, child.id, { assigneeSubject: issuePilotConfig.bootstrapUser.subject })).statusCode, 200);
    f.engine.running.clear();
    assert.equal((await summary(f.app, child.id)).approval?.state, "approved");
    assert.equal((await editIssue(f.app, child.id, { description: "Raise the limit to 200" })).statusCode, 200);
    f.engine.running.clear();
    const stale = await summary(f.app, child.id);
    assert.equal(stale.approval?.state, "stale");
    assert.equal((await approve(child.id, child.contentRevision)).json().error, "issue_content_changed");
    assert.equal((await approve(child.id, stale.contentRevision)).json().approval.state, "approved");
  } finally {
    await f.cleanup();
  }
});

test("dependencies order siblings of one version without cycles", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Orders", ["dev"]);
    const main = await created(f.app, { title: "v1", versionName: "v1" });
    const a = await created(f.app, { title: "A", parentIssueKey: main.id });
    // Creating with a dependency reserves the sibling, which must not be running.
    f.engine.running.clear();
    const b = await created(f.app, { title: "B", parentIssueKey: main.id, dependencyIssueKeys: [a.id] });
    const outsider = await created(f.app, { title: "Outside" });
    assert.deepEqual(b.dependsOn, [a.id]);
    f.engine.running.clear();

    const cycle = await editIssue(f.app, a.id, { dependencyIssueKeys: [b.id] });
    assert.equal(cycle.json().error, "dependency_cycle", cycle.body);
    const foreign = await editIssue(f.app, a.id, { dependencyIssueKeys: [outsider.id] });
    assert.equal(foreign.json().error, "dependency_not_sibling", foreign.body);
    const both = await editIssue(f.app, b.id, { relatedIssueKeys: [a.id] });
    assert.equal(both.json().error, "dependency_also_related", both.body);
    assert.equal((await create(f.app, { title: "Orphan", dependencyIssueKeys: [a.id] })).json().error, "dependency_not_sibling");

    // A never-run child can be ordered: dependencies do not need a prepared runtime view.
    const c = await created(f.app, { title: "C", parentIssueKey: main.id });
    f.engine.running.clear();
    const ordered = await editIssue(f.app, c.id, { dependencyIssueKeys: [a.id, b.id] });
    assert.equal(ordered.statusCode, 200, ordered.body);
    f.engine.running.clear();
    assert.deepEqual((await summary(f.app, c.id)).dependsOn, [a.id, b.id].sort());
    // References stay in the detail; dependencies reach the Web through summaries.
    const detail = (await f.app.inject({ url: `/api/issues/${c.id}` })).json<{ relatedIssues: unknown[] }>();
    assert.deepEqual(detail.relatedIssues, []);
    assert.equal((await editIssue(f.app, c.id, { dependencyIssueKeys: [] })).statusCode, 200);
    f.engine.running.clear();
    assert.deepEqual((await summary(f.app, c.id)).dependsOn, []);
  } finally {
    await f.cleanup();
  }
});

test("the Agent learns the version, its branch and whether the child's content is approved", async () => {
  const f = await createApiFixture();
  const database = openDatabase(f.databaseFile);
  try {
    await createService(f.app, "Orders", ["dev"]);
    const main = await created(f.app, { title: "v1", versionName: "v1" });
    const child = await created(f.app, { title: "Requirement", parentIssueKey: main.id });
    const row = async (key: string) => (await database.db.select().from(issues).where(eq(issues.key, key)))[0]!;
    const mainContext = versionPromptContext(database.db, await row(main.id))!;
    assert.match(mainContext, /main Issue of version v1/);
    // The main Issue changes no code and never creates or pushes the version branch.
    assert.match(mainContext, /changes no code/);
    assert.match(mainContext, /dev-v1 is created in a repository when the first child is merged there[\s\S]*Do not create or push it/);
    assert.match(
      versionPromptContext(database.db, await row(child.id))!,
      /origin\/dev-v1 where origin has it and production elsewhere[\s\S]*git merge-base HEAD origin\/dev-v1[\s\S]*not approved yet/,
    );
    const approved = await f.app.inject({ method: "POST", url: `/api/issues/${child.id}/approval`, headers: developer, payload: { contentRevision: child.contentRevision } });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.match(versionPromptContext(database.db, await row(child.id))!, /current content is approved/);
    assert.equal(versionPromptContext(database.db, await row((await created(f.app, { title: "Plain" })).id)), undefined);
  } finally {
    database.close();
    await f.cleanup();
  }
});
