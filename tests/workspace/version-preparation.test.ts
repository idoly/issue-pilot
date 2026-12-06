import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { openDatabase } from "../../src/db/client.ts";
import { issueServiceScopes, issues, repositories, services } from "../../src/db/schema.ts";
import { versionScopeRefusal } from "../../src/issues/version.ts";
import { WorktreeManager } from "../../src/workspace/git.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { claimIssueRoot } from "../../src/workspace/state.ts";
import { createApiFixture, createService, issueMetadataPayload } from "../http/fixture.ts";
import { git } from "../helpers/git.ts";

const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };

test("a version prepares release/<version> from production and its children branch from it once pushed", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    const source = path.join(f.root, "remote");
    await git(["init", "-b", "main", source]);
    await writeFile(path.join(source, "README.md"), "production\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "production"]);
    await createService(f.app, "Orders", ["dev"]);
    // The API permits only HTTPS/SSH; this isolated fixture fetches from a local Git source.
    db.client.exec("PRAGMA foreign_keys = ON");
    await db.db.update(repositories).set({ url: source });
    const create = (payload: Record<string, unknown>) =>
      f.app.inject({ method: "POST", url: "/api/issues", headers, payload: { ...issueMetadataPayload(), serviceKey: "orders", workMode: "development_feature", ...payload } });
    const row = async (key: string) => (await db.db.select().from(issues).where(eq(issues.key, key)))[0]!;
    const projects = new IssueProjectManager(db.db, f.root);

    const mainResponse = await create({ versionName: "v1" });
    assert.equal(mainResponse.statusCode, 201, mainResponse.body);
    f.engine.running.clear();
    const main = await row(mainResponse.json().id);
    const release = await projects.prepare(main, "dev");
    const [mainRepository] = release.repositories;
    assert.deepEqual([mainRepository!.baseBranch, mainRepository!.workingBranch], ["main", "release/v1"]);
    assert.equal(await git(["-C", mainRepository!.workspacePath, "branch", "--show-current"]), "release/v1");

    const childResponse = await create({ parentIssueKey: main.key, workMode: "development_fix" });
    assert.equal(childResponse.statusCode, 201, childResponse.body);
    f.engine.running.clear();
    const child = await row(childResponse.json().id);
    await assert.rejects(projects.prepare(child, "dev"), /version_branch_not_pushed/);

    await git(["-C", mainRepository!.workspacePath, "commit", "--allow-empty", "-m", "version groundwork"]);
    await git(["-C", mainRepository!.workspacePath, "push", source, "HEAD:refs/heads/release/v1"]);
    const childProject = await projects.prepare(child, "dev");
    const [childRepository] = childProject.repositories;
    assert.deepEqual([childRepository!.baseBranch, childRepository!.workingBranch], ["release/v1", `hotfix-${child.key.toLowerCase()}`]);
    assert.equal(childRepository!.baseCommit, await git(["-C", source, "rev-parse", "release/v1"]));

    // A release-mode branch is never derived from the Issue key.
    const stray = "ISSUE-20991231-001";
    await claimIssueRoot(f.root, stray);
    await assert.rejects(new WorktreeManager(f.root).prepare({ issueKey: stray, workspaceName: "orders", url: source, baseBranch: "main", mode: "release" }), /invalid_issue_branch_prefix/);
  } finally {
    db.close();
    await f.cleanup();
  }
});

test("Agent scope changes keep children within their version and the version's services in use", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    await createService(f.app, "Orders", ["dev"]);
    await createService(f.app, "Billing", ["dev"]);
    const [billing] = await db.db.select().from(services).where(eq(services.key, "billing"));
    const main = {
      id: "main",
      versionName: "v1",
      parentIssueId: null,
      ...(await db.db.select({ serviceId: issues.serviceId, environmentId: issues.environmentId }).from(issues).limit(1)).at(0),
    };
    db.client.exec(
      "INSERT INTO issues (id, key, title, type, service_id, environment_id, reporter_subject, version_name, created_at, updated_at) SELECT 'main', 'ISSUE-20261206-901', 'v1', 'feature_development', id, (SELECT id FROM environments WHERE kind = 'dev'), (SELECT subject FROM subjects LIMIT 1), 'v1', 1, 1 FROM services WHERE key = 'orders'",
    );
    db.client.exec(
      "INSERT INTO issues (id, key, title, type, service_id, environment_id, reporter_subject, parent_issue_id, created_at, updated_at) SELECT 'child', 'ISSUE-20261206-902', 'A', 'defect_fix', id, (SELECT id FROM environments WHERE kind = 'dev'), (SELECT subject FROM subjects LIMIT 1), 'main', 1, 1 FROM services WHERE key = 'orders'",
    );
    const child = { id: "child", versionName: null, parentIssueId: "main" };
    assert.equal(versionScopeRefusal(db.db, child, billing!.id, "include"), "version_service_not_in_parent");
    await db.db.insert(issueServiceScopes).values({ issueId: "main", serviceId: billing!.id });
    assert.equal(versionScopeRefusal(db.db, child, billing!.id, "include"), null);
    assert.equal(versionScopeRefusal(db.db, { ...main, id: "main" }, billing!.id, "remove"), null);
    await db.db.insert(issueServiceScopes).values({ issueId: "child", serviceId: billing!.id });
    assert.equal(versionScopeRefusal(db.db, { ...main, id: "main" }, billing!.id, "remove"), "version_service_used_by_child");
  } finally {
    db.close();
    await f.cleanup();
  }
});
