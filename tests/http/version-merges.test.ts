import assert from "node:assert/strict";
import { chmod, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { openDatabase, type DatabaseConnection } from "../../src/db/client.ts";
import { issueRepositories, issues, repositories } from "../../src/db/schema.ts";
import type { IssueDetail, VersionPushOutcome } from "../../src/http/contracts.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { createApiFixture, createService, editIssue, issueMetadataPayload, type ApiFixture } from "./fixture.ts";
import { createBareRemote, git } from "../helpers/git.ts";

const developer = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const product = { "x-issue-pilot-subject": "product@example.test" };

/** A version of the Orders service whose repositories are local bare remotes: the API itself accepts only SSH URLs. */
async function versionFixture(repositoryCount = 1) {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const remotes: string[] = [];
  for (let index = 0; index < repositoryCount; index++) {
    const { remote } = await createBareRemote(f.root, {
      source: `source-${index}`,
      remote: `remote-${index}.git`,
      // The second repository's production branch, as the shared service fixture names it.
      branch: index === 0 ? "main" : "shared-main",
      files: { "README.md": "baseline\n", "a.txt": "a\n" },
    });
    remotes.push(remote);
  }
  await createService(
    f.app,
    "Orders",
    ["dev"],
    remotes.map((_, index) => `git@example.test:orders-${index}.git`),
  );
  db.client.exec("PRAGMA foreign_keys = ON");
  for (const [index, remote] of remotes.entries())
    await db.db
      .update(repositories)
      .set({ url: remote })
      .where(eq(repositories.url, `git@example.test:orders-${index}.git`));
  db.client.exec("INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('product@example.test', 'product', 1, 1, 1)");
  const projects = new IssueProjectManager(db.db, f.root);
  const create = async (payload: Record<string, unknown>) => {
    const response = await f.app.inject({
      method: "POST",
      url: "/api/issues",
      headers: developer,
      payload: { ...issueMetadataPayload(String(payload.title ?? "Issue")), serviceKey: "orders", workMode: payload.versionName ? "production_analysis" : "development_feature", ...payload },
    });
    assert.equal(response.statusCode, 201, response.body);
    f.engine.running.clear();
    return response.json<{ id: string; contentRevision: number }>().id;
  };
  const main = await create({ title: "v1", versionName: "v1" });
  return { f, db, remotes, projects, main, create };
}

type Fixture = Awaited<ReturnType<typeof versionFixture>>;

/** Prepares a child's worktrees as its first round would and returns their paths in repository order. */
async function prepare({ db, projects }: Fixture, key: string): Promise<string[]> {
  const [row] = await db.db.select().from(issues).where(eq(issues.key, key));
  return (await projects.prepare(row!, "dev")).repositories.map(({ workspacePath }) => workspacePath);
}

async function commit(worktree: string, file: string, content: string, message = `change ${file}`) {
  await writeFile(path.join(worktree, file), content);
  await git(["-C", worktree, "add", "."]);
  await git(["-C", worktree, "commit", "-m", message]);
}

async function detail(app: FastifyInstance, key: string): Promise<IssueDetail> {
  const response = await app.inject({ url: `/api/issues/${key}` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

async function approve(app: FastifyInstance, key: string) {
  const response = await app.inject({ method: "POST", url: `/api/issues/${key}/approval`, headers: developer, payload: { contentRevision: (await detail(app, key)).contentRevision } });
  assert.equal(response.statusCode, 200, response.body);
}

async function push(app: FastifyInstance, key: string, operation: "merge" | "revert", headers: Record<string, string> = developer, contentRevision?: number) {
  return app.inject({
    method: "POST",
    url: `/api/issues/${key}/version-${operation}`,
    headers,
    payload: operation === "merge" ? { contentRevision: contentRevision ?? (await detail(app, key)).contentRevision } : {},
  });
}

async function pushed(app: FastifyInstance, key: string, operation: "merge" | "revert" = "merge"): Promise<VersionPushOutcome["repositories"]> {
  const response = await push(app, key, operation);
  assert.equal(response.statusCode, 200, response.body);
  return response.json<VersionPushOutcome>().repositories;
}

const branchTip = (remote: string, branch = "dev-v1") => git(["-C", remote, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => "");
const show = (remote: string, file: string, branch = "dev-v1") => git(["-C", remote, "show", `${branch}:${file}`]);

async function close(fixture: { f: ApiFixture; db: DatabaseConnection }) {
  fixture.db.close();
  await fixture.f.cleanup();
}

test("children merge into dev-<version> as squash commits, the first one creating it, and later reads find them", async () => {
  const fixture = await versionFixture();
  const { f, remotes, main, create } = fixture;
  const [remote] = remotes;
  try {
    const a = await create({ title: "Audit dates", parentIssueKey: main });
    const [worktreeA] = await prepare(fixture, a);
    const productionTip = await git(["-C", remote!, "rev-parse", "main"]);

    // Merging needs a developer and an approval of the content the user saw.
    assert.equal((await push(f.app, a, "merge", product)).json().error, "developer_role_required");
    assert.equal((await push(f.app, a, "merge")).json().error, "version_merge_requires_approval");
    assert.equal((await push(f.app, main, "merge", developer, 0)).json().error, "version_merge_not_allowed");
    await approve(f.app, a);
    assert.equal((await push(f.app, a, "merge", developer, 99)).json().error, "issue_content_changed");
    // Nothing committed yet: nothing to merge, and the branch is not created.
    assert.deepEqual(await pushed(f.app, a), [{ repository: "orders-1", result: "unchanged" }]);
    assert.equal(await branchTip(remote!), "");

    await commit(worktreeA!, "a.txt", "a1\n");
    await commit(worktreeA!, "README.md", "baseline\nmore\n");
    assert.deepEqual(await pushed(f.app, a), [{ repository: "orders-1", result: "merged" }]);
    const first = await branchTip(remote!);
    // One squash commit on the child's production baseline, attributed to the credential owner.
    assert.equal(await git(["-C", remote!, "rev-parse", `${first}^`]), productionTip);
    assert.equal(await git(["-C", remote!, "rev-list", "--count", `${productionTip}..${first}`]), "1");
    const tipA = await git(["-C", worktreeA!, "rev-parse", "HEAD"]);
    assert.equal(
      await git(["-C", remote!, "log", "-1", "--format=%s%n%an <%ae>%n%(trailers:only,unfold)", first]),
      `feat(orders): Audit dates [${a}]\n${issuePilotConfig.bootstrapUser.name} <${issuePilotConfig.bootstrapUser.email}>\nIssue-Pilot-Issue: ${a}\nIssue-Pilot-Source: ${tipA}`,
    );
    assert.equal(await show(remote!, "a.txt"), "a1");
    // Repeating the request skips what already landed.
    assert.deepEqual(await pushed(f.app, a), [{ repository: "orders-1", result: "already_merged" }]);
    assert.equal(await branchTip(remote!), first);

    // Merge state is read back from the branch, for the child, the version and the tree.
    const childDetail = await detail(f.app, a);
    assert.equal(childDetail.version?.children[a], "merged");
    assert.deepEqual(childDetail.version?.merge?.repositories, [{ repository: "orders-1", baseBranch: "main", baseCommit: productionTip, commits: 2, state: "merged", createsBranch: false }]);
    assert.equal(childDetail.version?.merge?.subject, `feat(orders): Audit dates [${a}]`);
    assert.deepEqual((await detail(f.app, main)).version?.branches, [{ repository: "orders-1", created: true, merges: 1 }]);
    assert.deepEqual((await f.app.inject({ url: "/api/version-merges" })).json(), { [a]: "merged" });

    // New commits make the child outdated; merging again adds a second squash commit.
    await commit(worktreeA!, "a.txt", "a2\n");
    assert.equal((await detail(f.app, a)).version?.children[a], "outdated");
    assert.deepEqual(await pushed(f.app, a), [{ repository: "orders-1", result: "merged" }]);
    const second = await branchTip(remote!);
    assert.equal(await git(["-C", remote!, "rev-parse", `${second}^`]), first);
    assert.equal(await show(remote!, "a.txt"), "a2");

    // A child prepared after the branch exists starts from it and merges on top.
    const b = await create({ title: "Statement export", parentIssueKey: main, workMode: "development_fix" });
    const [worktreeB] = await prepare(fixture, b);
    assert.equal((await detail(f.app, b)).repositories[0]?.baseBranch, "dev-v1");
    await commit(worktreeB!, "b.txt", "b\n");
    await approve(f.app, b);
    assert.deepEqual(await pushed(f.app, b), [{ repository: "orders-1", result: "merged" }]);
    assert.match(await git(["-C", remote!, "log", "-1", "--format=%s", "dev-v1"]), new RegExp(`^fix\\(orders\\): Statement export \\[${b}\\]$`));
    assert.equal(await show(remote!, "b.txt"), "b");

    // Reverting applies the inverse of each of the child's merges in one commit; the others stay.
    assert.deepEqual(await pushed(f.app, a, "revert"), [{ repository: "orders-1", result: "reverted" }]);
    assert.equal(await show(remote!, "a.txt"), "a");
    assert.equal(await show(remote!, "README.md"), "baseline");
    assert.equal(await show(remote!, "b.txt"), "b");
    const revert = await git(["-C", remote!, "log", "-1", "--format=%s%n%(trailers:key=Issue-Pilot-Reverts,valueonly,separator=%x2C)", "dev-v1"]);
    assert.equal(revert, `revert(orders): Audit dates [${a}]\n${second},${first}`);
    assert.deepEqual(await pushed(f.app, a, "revert"), [{ repository: "orders-1", result: "unchanged" }]);
    assert.deepEqual((await f.app.inject({ url: "/api/version-merges" })).json(), { [a]: "unmerged", [b]: "merged" });
    // A reverted child merges again from its current tip.
    assert.deepEqual(await pushed(f.app, a), [{ repository: "orders-1", result: "merged" }]);
    assert.equal(await show(remote!, "a.txt"), "a2");
    assert.equal((await detail(f.app, a)).version?.children[a], "merged");
  } finally {
    await close(fixture);
  }
});

test("a conflict refuses the whole merge before anything is pushed", async () => {
  const fixture = await versionFixture(2);
  const { f, remotes, main, create } = fixture;
  try {
    const a = await create({ title: "First", parentIssueKey: main });
    const b = await create({ title: "Second", parentIssueKey: main });
    const [a0] = await prepare(fixture, a);
    const [b0, b1] = await prepare(fixture, b);
    await commit(a0!, "a.txt", "from a\n");
    await approve(f.app, a);
    assert.deepEqual(await pushed(f.app, a), [
      { repository: "orders-1", result: "merged" },
      { repository: "orders-2", result: "unchanged" },
    ]);
    assert.equal(await branchTip(remotes[1]!), "", "a repository without commits gets no version branch");
    // B changed the same line in the first repository and merges cleanly in the second; neither is pushed.
    await commit(b0!, "a.txt", "from b\n");
    await commit(b1!, "b.txt", "b\n");
    await approve(f.app, b);
    const before = await branchTip(remotes[0]!);
    const refused = await push(f.app, b, "merge");
    assert.equal(refused.statusCode, 409, refused.body);
    assert.deepEqual(refused.json(), { error: "version_merge_conflict", repositories: ["orders-1"] });
    assert.equal(await branchTip(remotes[0]!), before);
    assert.equal(await branchTip(remotes[1]!), "");
    assert.equal((await detail(f.app, b)).version?.children[b], "unmerged");
  } finally {
    await close(fixture);
  }
});

test("a partial push failure keeps what landed and the same request finishes the rest", async () => {
  const fixture = await versionFixture(2);
  const { f, remotes, main, create } = fixture;
  try {
    const a = await create({ title: "Both repositories", parentIssueKey: main });
    const [a0, a1] = await prepare(fixture, a);
    await commit(a0!, "a.txt", "a1\n");
    await commit(a1!, "a.txt", "a1\n");
    await approve(f.app, a);
    // The second remote refuses writes, so its push fails after the first one landed.
    const objects = path.join(remotes[1]!, "objects");
    const lock = async (mode: number) => {
      await chmod(objects, mode);
      for (const entry of await readdir(objects)) await chmod(path.join(objects, entry), mode);
    };
    await lock(0o555);
    let partial: VersionPushOutcome["repositories"];
    try {
      partial = await pushed(f.app, a);
    } finally {
      await lock(0o755);
    }
    assert.deepEqual(partial, [
      { repository: "orders-1", result: "merged" },
      { repository: "orders-2", result: "failed", error: "version_push_failed" },
    ]);
    assert.equal((await detail(f.app, a)).version?.children[a], "outdated");
    const landed = await branchTip(remotes[0]!);
    assert.deepEqual(await pushed(f.app, a), [
      { repository: "orders-1", result: "already_merged" },
      { repository: "orders-2", result: "merged" },
    ]);
    assert.equal(await branchTip(remotes[0]!), landed);
    assert.equal(await show(remotes[1]!, "a.txt"), "a1");
    assert.equal((await detail(f.app, a)).version?.children[a], "merged");
  } finally {
    await close(fixture);
  }
});

test("a merge uses only the credential owner's SSH key and never recreates a vanished version branch", async () => {
  const fixture = await versionFixture();
  const { f, db, remotes, main, create } = fixture;
  try {
    const a = await create({ title: "Creates the branch", parentIssueKey: main });
    const [worktreeA] = await prepare(fixture, a);
    await commit(worktreeA!, "a.txt", "a1\n");
    await approve(f.app, a);
    assert.equal((await pushed(f.app, a))[0]?.result, "merged");
    const b = await create({ title: "Based on the branch", parentIssueKey: main });
    const [worktreeB] = await prepare(fixture, b);
    await commit(worktreeB!, "b.txt", "b\n");
    await approve(f.app, b);

    // The baseline was recorded on dev-v1; once origin lost it, the merge is refused instead of starting over.
    await git(["-C", remotes[0]!, "branch", "-D", "dev-v1"]);
    const missing = await push(f.app, b, "merge");
    assert.equal(missing.statusCode, 409, missing.body);
    assert.equal(missing.json().error, "version_branch_missing");
    assert.equal(await branchTip(remotes[0]!), "");

    // A remote repository needs the owner's personal SSH key; without one nothing falls back to another identity.
    const [child] = await db.db.select().from(issues).where(eq(issues.key, b));
    await db.db.update(issueRepositories).set({ url: "git@example.test:orders.git" }).where(eq(issueRepositories.issueId, child!.id));
    const refused = await push(f.app, b, "merge");
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error, "user_git_ssh_credentials_required");

    // Editing the content makes the approval stale; the old revision is refused, then the new one needs approval.
    const stale = (await detail(f.app, b)).contentRevision;
    assert.equal((await editIssue(f.app, b, { description: "Changed after approval" }, developer)).statusCode, 200);
    f.engine.running.clear();
    assert.equal((await push(f.app, b, "merge", developer, stale)).json().error, "issue_content_changed");
    assert.equal((await push(f.app, b, "merge")).json().error, "version_merge_requires_approval");
  } finally {
    await close(fixture);
  }
});
