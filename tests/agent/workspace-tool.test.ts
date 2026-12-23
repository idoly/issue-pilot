import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { pushBoundBranch, syncBoundBranch } from "../../src/agent/branch-sync.ts";
import { gitIdentityEnvironment } from "../../src/agent/pi-session.ts";
import { createWorkspaceTool } from "../../src/agent/workspace-tool.ts";
import { listEnvironmentServices } from "../../src/workspace/issue-services.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { environments, issueRepositories, issues, issueWorkspaces, serviceDeployments, services } from "../../src/db/schema.ts";
import { executeLocalCommand } from "../../src/process.ts";
import { trustedGitArgs, trustedGitEnvironment } from "../../src/workspace/git-command.ts";
import { WorktreeManager } from "../../src/workspace/git.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { SourceBrowser } from "../../src/workspace/source-browser.ts";
import { claimIssueRoot } from "../../src/workspace/state.ts";
import { createBareRemote, git } from "../helpers/git.ts";

test("workspace rejects retired selectors and preserves the recorded diff baseline across default and selected branches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-workspace-sync-"));
  const stateRoot = path.join(root, "state");
  const database = await openApplicationDatabase(path.join(stateRoot, "issues.db"));
  const { db } = database;
  try {
    const { source, remote } = await createBareRemote(root);
    const [dev] = await db.select().from(environments).where(eq(environments.kind, "dev"));
    const [service] = await db.insert(services).values({ key: "orders", name: "Orders" }).returning();
    await db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: dev!.id, config: {} });
    const [issue] = await db
      .insert(issues)
      .values({ key: "ISSUE-20261208-001", title: "Sync", type: "defect_fix", serviceId: service!.id, environmentId: dev!.id, reporterSubject: issuePilotConfig.bootstrapUser.subject })
      .returning();
    await claimIssueRoot(stateRoot, issue!.key);
    await db.insert(issueWorkspaces).values({ issueId: issue!.id, runtimeReady: true });
    const { workspacePath, cachePath, workingBranch, baseCommit } = await new WorktreeManager(stateRoot).prepare({
      issueKey: issue!.key,
      workspaceName: "orders",
      url: remote,
      baseBranch: "main",
      mode: "hotfix",
    });
    assert.equal(workingBranch, `hotfix-${issue!.key.toLowerCase()}`);
    await db.insert(issueRepositories).values({ issueId: issue!.id, url: remote, baseBranch: "main", workingBranch, localPath: workspacePath, workspaceName: "orders", commitBefore: baseCommit });
    const commitEnvironment = gitIdentityEnvironment({ name: "Fixture", email: "fixture@example.test" });
    const tool = createWorkspaceTool(db, issue!, "dev", new IssueProjectManager(db, stateRoot), {
      environmentServices: listEnvironmentServices(db, issue!.environmentId),
      stateRoot,
      runtimeRoot: path.dirname(workspacePath),
      commitEnvironment,
      networkDomains: [],
    });
    for (const input of [{ operation: "compare" }, { operation: "sync" }, { operation: "merge", localTip: baseCommit, remoteTip: baseCommit }, { operation: "push" }]) {
      for (const extra of [{ source: "version" }, { remoteBranch: "main", source: "version" }, { force: true }, { remote: "other" }, { remoteBranch: null }, { remoteBranch: ["main"] }]) {
        await assert.rejects(tool.execute("stale", { ...input, repository: "orders", ...extra }, undefined, undefined, {} as never), /invalid_workspace_input/);
      }
    }

    // Exercise the fixed Git steps against a local remote, without an SSH transport.
    const repository = { stateRoot, root: workspacePath, store: cachePath, branch: workingBranch, url: remote };
    let networkCalls = 0;
    const runGit = async (args: string[], network = false, allowExitOne = false) => {
      if (network) networkCalls++;
      const result = await executeLocalCommand("git", trustedGitArgs(args), { cwd: workspacePath, environment: trustedGitEnvironment({ ...process.env, ...commitEnvironment }) });
      if (result.code !== 0 && !(allowExitOne && result.code === 1)) throw Object.assign(new Error(result.stderr), { code: result.code });
      return result;
    };
    const sync = (input: Parameters<typeof syncBoundBranch>[0]) => syncBoundBranch(input, repository, runGit, new AbortController().signal);
    const publish = async (content: string, target = workingBranch) => {
      await writeFile(path.join(source, "README.md"), content);
      await git(["-C", source, "commit", "-am", content]);
      await git(["-C", source, "push", remote, `HEAD:refs/heads/${target}`]);
    };
    await publish("remote one");
    const index = path.join(cachePath, "index");
    const initialIndex = await readFile(index);
    const behind = await sync({ operation: "compare" });
    assert.ok("ahead" in behind);
    assert.deepEqual([behind.status, behind.ahead, behind.behind], ["behind", 0, 1]);
    assert.deepEqual(await sync({ operation: "compare" }), behind);
    assert.deepEqual(await readFile(index), initialIndex);
    assert.equal(await git(["-C", workspacePath, "rev-parse", "HEAD"]), baseCommit);
    assert.equal(await readFile(path.join(workspacePath, "README.md"), "utf8"), "baseline\n");
    assert.equal((await sync({ operation: "sync" })).status, "fast_forwarded");
    await writeFile(path.join(workspacePath, "local.txt"), "local\n");
    await git(["-C", workspacePath, "add", "local.txt"]);
    await git(["-C", workspacePath, "commit", "-m", "local"]);
    await publish("remote two");
    const diverged = await sync({ operation: "sync" });
    assert.ok("ahead" in diverged);
    assert.deepEqual([diverged.status, diverged.ahead, diverged.behind], ["diverged", 1, 1]);
    assert.deepEqual(await sync({ operation: "compare" }), diverged);
    assert.equal((await sync({ operation: "merge", localTip: diverged.localTip, remoteTip: diverged.remoteTip })).status, "ready_to_commit");
    await git(["-C", workspacePath, "commit", "--no-edit"]);
    const browser = new SourceBrowser(db, stateRoot);
    const checkBaseline = async (after: string) => {
      const changes = await browser.issueDiff(issue!, "orders");
      assert.equal(changes.base, baseCommit);
      assert.deepEqual(changes.files.map((file) => file.path).sort(), ["README.md", "local.txt"]);
      const comparison = await browser.issueDiffFile(issue!, "orders", "README.md");
      assert.deepEqual([comparison.base, comparison.before, comparison.after], [baseCommit, "baseline\n", after]);
    };
    await checkBaseline("remote two");

    const remoteBranch = "review/orders-v2";
    const push = () => pushBoundBranch({ remoteBranch }, workingBranch, runGit);
    const tip = (branch: string) => git(["-C", remote, "rev-parse", "--verify", `refs/heads/${branch}`]);
    const original = await tip(workingBranch);
    const beforeInvalid = networkCalls;
    const aliases = ["@", "@{-1}", "HEAD", "FETCH_HEAD", "MERGE_HEAD", "AUTO_MERGE", "refs/heads/main"];
    for (const name of [...aliases, "", "+main", "--force", ":main", "main:other", "a..b", "a//b", "a.lock", "*", "main ", "main\0"]) {
      await assert.rejects(sync({ operation: "sync", remoteBranch: name }));
      await assert.rejects(pushBoundBranch({ remoteBranch: name }, workingBranch, runGit));
    }
    assert.equal(networkCalls, beforeInvalid);
    await assert.rejects(sync({ operation: "sync", remoteBranch }));
    // A fully qualified fetch source can still match a nested branch when the intended one is absent.
    await git(["-C", remote, "branch", "refs/heads/missing", workingBranch]);
    await git(["-C", workspacePath, "update-ref", "refs/remotes/origin/missing", baseCommit]);
    await assert.rejects(sync({ operation: "sync", remoteBranch: "missing" }), /workspace_git_remote_ref_invalid/);
    await assert.rejects(sync({ operation: "compare", remoteBranch: "missing" }), /workspace_git_remote_ref_invalid/);
    assert.equal(await git(["-C", workspacePath, "rev-parse", "refs/remotes/origin/missing"]), baseCommit);
    await push();
    assert.equal((await sync({ operation: "sync", remoteBranch })).status, "up_to_date");
    const merged = await tip(remoteBranch);
    assert.equal(merged, await git(["-C", workspacePath, "rev-parse", "HEAD"]));
    await git(["-C", source, "fetch", remote, remoteBranch]);
    await git(["-C", source, "merge", "--ff-only", "FETCH_HEAD"]);
    await publish("remote three", remoteBranch);
    assert.equal((await sync({ operation: "compare", remoteBranch })).status, "behind");
    assert.equal((await sync({ operation: "sync", remoteBranch })).status, "fast_forwarded");
    await git(["-C", workspacePath, "commit", "--allow-empty", "-m", "independent local change"]);
    await publish("remote four", remoteBranch);
    const review = await sync({ operation: "sync", remoteBranch });
    assert.ok("ahead" in review && review.status === "diverged");
    const merge = { operation: "merge" as const, remoteBranch, localTip: review.localTip, remoteTip: review.remoteTip };
    await assert.rejects(sync({ ...merge, localTip: merged }), /workspace_git_sync_tips_changed/);
    await publish("remote five", remoteBranch);
    await assert.rejects(sync(merge), /workspace_git_sync_tips_changed/);
    await assert.rejects(push());
    const remoteTip = await tip(remoteBranch);
    assert.equal((await sync({ ...merge, remoteTip })).status, "ready_to_commit");
    const pending = await tool.execute("pending", { ...merge, remoteTip, repository: "orders" }, undefined, undefined, {} as never);
    assert.deepEqual(pending.structuredContent, {
      operation: "merge",
      repository: "orders",
      branch: workingBranch,
      remoteBranch,
      status: "ready_to_commit",
      localTip: review.localTip,
      mergeHead: remoteTip,
      conflictCount: 0,
      conflictPaths: [],
    });
    assert.equal(await git(["-C", workspacePath, "rev-parse", "HEAD"]), review.localTip);
    await git(["-C", workspacePath, "commit", "--no-edit"]);
    assert.equal(await git(["-C", workspacePath, "show", "-s", "--format=%P"]), `${review.localTip} ${remoteTip}`);
    await push();
    assert.equal(await tip(workingBranch), original);
    assert.equal(await tip("main"), baseCommit);
    assert.equal(await git(["-C", workspacePath, "branch", "--show-current"]), workingBranch);
    await checkBaseline("remote five");
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
