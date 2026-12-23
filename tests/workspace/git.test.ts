import assert from "node:assert/strict";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { test } from "node:test";

import {
  issueRepositoryStorePath,
  issueRepositoryWorkspaceNames,
  repositoryStorePath,
  repositoryWorkspaceNames,
  retainedSnapshotRef,
  uncommittedCaptureRef,
  WorktreeManager,
  WorktreeRemovalFailure,
} from "../../src/workspace/git.ts";
import { fetchOriginBranch, runGit } from "../../src/workspace/git-command.ts";
import { publishIssueBranch } from "../../src/workspace/issue-git.ts";
import { claimIssueRoot, issueRoot, sharedCheckoutsRoot } from "../../src/workspace/state.ts";
import { createBareRemote, git } from "../helpers/git.ts";

test("Git preparation rejects missing and redirected Issue roots before touching repositories", async () => {
  const state = await mkdtemp(join(tmpdir(), "issue-pilot-git-root-"));
  try {
    const issueKey = "ISSUE-20261114-901";
    const input = { issueKey, workspaceName: "repo", url: join(state, "unavailable.git"), baseBranch: "main", mode: "hotfix" as const };
    const manager = new WorktreeManager(state);
    const root = issueRoot(state, issueKey);
    for (const redirected of [false, true]) {
      if (redirected) {
        await mkdir(join(state, "preserved"));
        await mkdir(join(state, "workspaces"), { recursive: true });
        await symlink(join(state, "preserved"), root);
      }
      const message = redirected ? "invalid_issue_root" : "issue_root_missing";
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(manager.prepare(input), { message });
        await assert.rejects(manager.prepareBatch({ worktrees: [input], finalize: async () => assert.fail("must not finalize") }), { message });
        await assert.rejects(manager.restoreLocal({ ...input, workingBranch: "hotfix-issue-20261114-901", expectedCommit: "a".repeat(40), workspacePath: join(root, "repo") }), { message });
      }
      await assert.rejects(access(join(state, "git")), { code: "ENOENT" });
      if (redirected) assert.deepEqual(await readdir(join(state, "preserved")), []);
      else await assert.rejects(access(root), { code: "ENOENT" });
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("a damaged shared store cannot redirect publication to an enclosing checkout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-parent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state"),
    url = join(root, "origin"),
    issueKey = "ISSUE-20261024-892";
  await git(["init", "-b", "parent", root]);
  await git(["-C", root, "commit", "--allow-empty", "-m", "parent"]);
  const refs = await git(["-C", root, "show-ref"]);
  await git(["init", "-b", "main", url]);
  await git(["-C", url, "commit", "--allow-empty", "-m", "source"]);
  await claimIssueRoot(state, issueKey);
  const manager = new WorktreeManager(state);
  const { workspacePath, workingBranch } = await manager.prepare({ issueKey, workspaceName: "repo", url, baseBranch: "main", mode: "hotfix" });
  await unlink(join(repositoryStorePath(state, url), "HEAD"));
  await assert.rejects(manager.remove(url, workspacePath, workingBranch!));
  assert.equal(await git(["-C", root, "show-ref"]), refs);
  await assert.rejects(access(join(root, ".git", "FETCH_HEAD")), { code: "ENOENT" });
  await access(join(workspacePath, ".git"));
});

test("release refuses a legacy linked checkout whose store no longer declares itself bare", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-linked-drift-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { remote: url } = await createBareRemote(root);
  const state = join(root, "state");
  const issueKey = "ISSUE-20261024-894";
  await claimIssueRoot(state, issueKey);
  const manager = new WorktreeManager(state);
  const input = { issueKey, workspaceName: "repo", url, mode: "hotfix" as const };
  const { cachePath, workspacePath, workingBranch } = await manager.prepare({ ...input, baseBranch: "main" });
  const expectedCommit = await manager.remove(url, workspacePath, workingBranch!);
  await git(["--git-dir", cachePath, "config", "core.bare", "true"]);
  await git(["--git-dir", cachePath, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await manager.restoreLocal({ ...input, workspacePath, workingBranch: workingBranch!, expectedCommit });
  const registration = await git(["-C", workspacePath, "rev-parse", "--absolute-git-dir"]);
  assert.equal(registration.startsWith(join(cachePath, "worktrees") + "/"), true);
  const file = join(workspacePath, "README.md");
  await writeFile(file, "staged");
  await git(["-C", workspacePath, "add", "README.md"]);
  await writeFile(file, "unstaged");
  await git(["--git-dir", cachePath, "config", "core.bare", "false"]);
  const metadata = ["gitdir", "commondir", "HEAD", "index"].map((name) => join(registration, name));
  const snapshot = () => Promise.all([join(workspacePath, ".git"), join(cachePath, "HEAD"), ...metadata, file].map((p) => readFile(p)));
  const before = await snapshot();
  await assert.rejects(manager.remove(url, workspacePath, workingBranch!, true), /workspace_git_binding_invalid/);
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(git(["--git-dir", cachePath, "show-ref", "--exists", uncommittedCaptureRef(workingBranch!)]), { code: 2 });
  await git(["--git-dir", cachePath, "config", "core.bare", "true"]);
  assert.equal(await manager.remove(url, workspacePath, workingBranch!, true), expectedCommit);
  await manager.restoreLocal({ ...input, workspacePath, workingBranch: workingBranch!, expectedCommit });
  assert.equal(await readFile(file, "utf8"), "unstaged");
  assert.equal(await git(["-C", workspacePath, "show", ":README.md"]), "staged");
});

test("a commit after publication prevents removal even with a clean tree and the same branch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-late-commit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state"),
    url = join(root, "origin"),
    issueKey = "ISSUE-20261024-893";
  await git(["init", "-b", "main", url]);
  await git(["-C", url, "commit", "--allow-empty", "-m", "source"]);
  await claimIssueRoot(state, issueKey);
  const manager = new WorktreeManager(state);
  const { workspacePath, workingBranch } = await manager.prepare({ issueKey, workspaceName: "repo", url, baseBranch: "main", mode: "hotfix" });
  const internal = manager as unknown as { retainSnapshotCommit(store: string, commit: string): Promise<void> };
  const retain = internal.retainSnapshotCommit.bind(manager);
  t.mock.method(
    internal,
    "retainSnapshotCommit",
    async (store: string, commit: string) => {
      await retain(store, commit);
      await git(["-C", workspacePath, "commit", "--allow-empty", "-m", "late commit"]);
    },
    { times: 1 },
  );
  await assert.rejects(manager.remove(url, workspacePath, workingBranch!), /working_branch_changed_during_release/);
  assert.equal(await git(["-C", workspacePath, "log", "-1", "--format=%s"]), "late commit");
  assert.equal(await manager.remove(url, workspacePath, workingBranch!), await git(["--git-dir", repositoryStorePath(state, url), "rev-parse", "refs/heads/" + workingBranch]));
});

test("creates an Issue branch only in its private store and publishes it on first use", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-private-birth-"));
  try {
    const remote = join(root, "source"),
      state = join(root, "state");
    await git(["init", "-b", "main", remote]);
    await git(["-C", remote, "commit", "--allow-empty", "-m", "baseline"]);
    const manager = new WorktreeManager(state);
    const issueKey = "ISSUE-20261024-899";
    await claimIssueRoot(state, issueKey);
    const prepared = await manager.prepare({ issueKey, workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" });
    const branch = prepared.workingBranch!;
    const shared = repositoryStorePath(state, remote);
    assert.equal(await git(["-C", prepared.workspacePath, "branch", "--show-current"]), branch);
    assert.doesNotMatch(await git(["-C", shared, "worktree", "list", "--porcelain"]), /refs\/heads\/hotfix-/);
    await assert.rejects(access(join(prepared.cachePath, "legacy-worktree-registration")), { code: "ENOENT" });
    await assert.rejects(git(["-C", shared, "show-ref", "--exists", `refs/heads/${branch}`]), { code: 2 });
    await git(["-C", prepared.workspacePath, "commit", "--allow-empty", "-m", "private change"]);
    await git(["-C", shared, "update-ref", `refs/heads/${branch}`, prepared.baseCommit]);
    await assert.rejects(publishIssueBranch(shared, prepared.cachePath, branch), /working_branch_changed_outside_issue/);
    await git(["-C", shared, "update-ref", "-d", `refs/heads/${branch}`, prepared.baseCommit]);
    const published = await publishIssueBranch(shared, prepared.cachePath, branch);
    assert.equal(await git(["-C", shared, "show-ref", "--hash", `refs/heads/${branch}`]), published);
    assert.notEqual(published, prepared.baseCommit);
    await git(["-C", shared, "update-ref", "-d", `refs/heads/${branch}`, published]);
    await assert.rejects(publishIssueBranch(shared, prepared.cachePath, branch), /working_branch_changed_outside_issue/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing private Git never falls back to an older shared branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-missing-private-"));
  try {
    const source = join(root, "source"),
      state = join(root, "state");
    await git(["init", "-b", "main", source]);
    const commit = ["commit", "--allow-empty", "-m"];
    await git(["-C", source, ...commit, "initial"]);
    const manager = new WorktreeManager(state);
    const input = { issueKey: "ISSUE-20261024-900", workspaceName: "repo", url: source, baseBranch: "main", mode: "hotfix" as const };
    await claimIssueRoot(state, input.issueKey);
    const own = await manager.prepare(input);
    await git(["-C", own.workspacePath, ...commit, "private change"]);
    const workingBranch = own.workingBranch!;
    const privateTip = await git(["-C", own.cachePath, "show-ref", "--hash", `refs/heads/${workingBranch}`]);
    assert.notEqual(privateTip, own.baseCommit);
    await git(["-C", repositoryStorePath(state, source), "update-ref", `refs/heads/${workingBranch}`, own.baseCommit]);
    await rename(own.cachePath, join(root, "preserved-private"));
    await assert.rejects(manager.prepare({ ...input, workingBranch, existingBaseCommit: own.baseCommit }), /workspace_git_store_missing/);
    await assert.rejects(manager.remove(source, own.workspacePath, workingBranch), /workspace_git_store_missing/);
    assert.equal(await git(["-C", repositoryStorePath(state, source), "show-ref", "--hash", `refs/heads/${workingBranch}`]), own.baseCommit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses readable repository names and stable suffixes for basename collisions", () => {
  const urls = ["git@gitlab.example.test:team-a/srm-server.git", "https://gitlab.example.test/team-b/srm-server.git", "https://gitlab.example.test/team/srm-admin-front.git"];
  const names = repositoryWorkspaceNames(urls);
  assert.match(names.get(urls[0]!)!, /^srm-server-[a-f0-9]{8}$/);
  assert.match(names.get(urls[1]!)!, /^srm-server-[a-f0-9]{8}$/);
  assert.notEqual(names.get(urls[0]!), names.get(urls[1]!));
  assert.equal(names.get(urls[2]!), "srm-admin-front");
});

test("preparing an existing bound worktree leaves its valid Git metadata unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-existing-binding-"));
  try {
    const source = join(root, "source");
    await git(["init", "-b", "main", source]);
    await git(["-C", source, "commit", "--allow-empty", "-m", "baseline"]);
    const manager = new WorktreeManager(join(root, "state"));
    const input = { issueKey: "ISSUE-20261024-903", workspaceName: "repo", url: source, baseBranch: "main", mode: "hotfix" as const };
    await claimIssueRoot(join(root, "state"), input.issueKey);
    const prepared = await manager.prepare(input);
    const pointer = join(prepared.workspacePath, ".git");
    const metadata = prepared.cachePath;
    assert.equal(await git(["-C", prepared.workspacePath, "rev-parse", "--absolute-git-dir"]), metadata);
    await assert.rejects(access(join(metadata, "worktrees")), { code: "ENOENT" });
    const backPointer = join(metadata, "gitdir");
    await writeFile(pointer, `gitdir: ${metadata}\n`);
    await writeFile(backPointer, `${pointer}\n`);
    assert.equal(await git(["-C", prepared.workspacePath, "branch", "--show-current"]), prepared.workingBranch);

    const recorded = { ...input, workingBranch: prepared.workingBranch!, existingBaseCommit: prepared.baseCommit, existingWorkspacePath: prepared.workspacePath };
    assert.deepEqual(await manager.prepare(recorded), prepared);
    assert.equal(await readFile(pointer, "utf8"), `gitdir: ${metadata}\n`);
    assert.equal(await readFile(backPointer, "utf8"), `${pointer}\n`);

    await git(["-C", prepared.workspacePath, "switch", "--detach"]);
    await assert.rejects(manager.prepare(recorded), /workspace_branch_does_not_match_issue_policy/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release preserves files inside a recorded gitlink but permits an empty placeholder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-gitlink-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await git(["init", "-b", "main", source]);
  await git(["-C", source, "commit", "--allow-empty", "-m", "initial"]);
  const commit = await git(["-C", source, "rev-parse", "HEAD"]);
  const modulePath = "vendor/upstream module";
  await git(["-C", source, "update-index", "--add", "--cacheinfo", `160000,${commit},${modulePath}`]);
  await git(["-C", source, "commit", "-m", "record upstream gitlink"]);
  const manager = new WorktreeManager(root);
  const issueKey = "ISSUE-20261118-101";
  await claimIssueRoot(root, issueKey);
  const work = await manager.prepare({ issueKey, workspaceName: "repo", url: source, baseBranch: "main", mode: "hotfix" });
  const evidence = join(work.workspacePath, modulePath, "draft");
  await writeFile(evidence, "retain me");
  await assert.rejects(manager.remove(source, work.workspacePath, work.workingBranch!), /workspace_has_changes/);
  assert.equal(await readFile(evidence, "utf8"), "retain me");
  await unlink(evidence);
  assert.equal(await manager.remove(source, work.workspacePath, work.workingBranch!), work.baseCommit);
});

test("preparation refuses missing, ambiguous and drifted cache origins before fetching", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-origin-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source"),
    other = join(root, "other");
  for (const url of [source, other]) {
    await git(["init", "-b", "main", url]);
    await git(["-C", url, "commit", "--allow-empty", "-m", basename(url)]);
  }
  const manager = new WorktreeManager(root);
  const input = { url: source, baseBranch: "main" };
  const { cachePath, baseCommit } = await manager.prepareShared(input);
  await git(["-C", source, "commit", "--allow-empty", "-m", "new baseline"]);
  for (const urls of [[other], [], [source, other]]) {
    await git(["-C", cachePath, "config", "--unset-all", "remote.origin.url"]).catch((error: NodeJS.ErrnoException) => {
      if (Number(error.code) !== 5) throw error;
    });
    for (const url of urls) await git(["-C", cachePath, "config", "--add", "remote.origin.url", url]);
    await assert.rejects(manager.prepareShared(input), /repository_cache_origin_invalid/);
    assert.equal(await git(["-C", cachePath, "rev-parse", "refs/remotes/origin/main"]), baseCommit);
  }
  await git(["-C", cachePath, "config", "--replace-all", "remote.origin.url", source]);
  assert.equal((await manager.prepareShared(input)).baseCommit, await git(["-C", source, "rev-parse", "HEAD"]));
});

test("worktree removal preserves ignored files until they are explicitly removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-ignored-worktree-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, ".gitignore"), "local-report.txt\nscratch/\n");
    await git(["-C", source, "add", ".gitignore"]);
    await git(["-C", source, "commit", "-m", "baseline"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(join(root, "state"));
    await claimIssueRoot(join(root, "state"), "ISSUE-20261024-901");
    const prepared = await manager.prepare({ issueKey: "ISSUE-20261024-901", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" });
    assert.ok(prepared.workingBranch);
    const branch = prepared.workingBranch;
    await writeFile(join(prepared.workspacePath, "local-report.txt"), "preserve ignored report");
    await mkdir(join(prepared.workspacePath, "scratch"));
    await writeFile(join(prepared.workspacePath, "scratch", "checkpoint.json"), '{"completed":42}');
    assert.equal(await git(["-C", prepared.workspacePath, "status", "--porcelain"]), "");
    await assert.rejects(manager.remove(remote, prepared.workspacePath, branch), /workspace_has_changes/);
    assert.equal(await readFile(join(prepared.workspacePath, "local-report.txt"), "utf8"), "preserve ignored report");
    assert.equal(await readFile(join(prepared.workspacePath, "scratch", "checkpoint.json"), "utf8"), '{"completed":42}');
    await rm(join(prepared.workspacePath, "local-report.txt"));
    await rm(join(prepared.workspacePath, "scratch"), { recursive: true });
    await manager.remove(remote, prepared.workspacePath, branch);
    await assert.rejects(access(prepared.workspacePath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release and rollback round-trip working bytes separately from Git's filtered index", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-release-bytes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { remote: url } = await createBareRemote(root, { files: { ".gitattributes": "*.txt text eol=lf\n*.ps1 text eol=crlf\n", "x.txt": "base\n", "script.ps1": "base\n" } });
  const state = join(root, "state"),
    issueKey = "ISSUE-20261220-993";
  await claimIssueRoot(state, issueKey);
  const manager = new WorktreeManager(state);
  const req = { issueKey, url, mode: "hotfix" as const, baseBranch: "main", workspaceName: "repo" };
  const { workingBranch, workspacePath, cachePath } = await manager.prepare(req);
  await writeFile(join(cachePath, "info", "attributes"), "*.txt text eol=lf\n");
  const working = join(workspacePath, "x.txt"),
    script = join(workspacePath, "script.ps1");
  const worktree = { ...req, workingBranch: workingBranch!, workspacePath };
  const check = async (bytes: string) => {
    assert.equal(await readFile(working, "utf8"), bytes);
    assert.equal(await readFile(script, "utf8"), "base\n");
  };
  // Git reports clean because both files still hash to their committed blobs.
  await writeFile(working, "base\r\n");
  await writeFile(script, "base\n");
  await git(["-C", workspacePath, "add", "x.txt", "script.ps1"]);
  assert.equal(await git(["-C", workspacePath, "status", "--porcelain"]), "");
  const expectedCommit = await manager.remove(url, workspacePath, workingBranch!, true);
  await manager.restoreLocal({ ...worktree, expectedCommit });
  await check("base\r\n");
  await writeFile(working, "stage\r\n");
  await git(["-C", workspacePath, "add", "x.txt"]);
  const staged = await git(["-C", workspacePath, "write-tree"]);
  await writeFile(working, "alpha\r\nbeta\r\n");
  await assert.rejects(
    manager.removeBatch({
      ...req,
      worktrees: [worktree],
      preserveUncommitted: true,
      finalize: async () => {
        throw new Error("rollback");
      },
    }),
    /rollback/,
  );
  await check("alpha\r\nbeta\r\n");
  assert.equal(await git(["-C", workspacePath, "write-tree"]), staged);
});

test("a legacy filtered capture uses checkout attributes and survives a failed reopen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-legacy-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { remote: url } = await createBareRemote(root, { files: { ".gitattributes": "*.ps1 text eol=crlf\n", "run.ps1": "base\n" } });
  const state = join(root, "state"),
    issueKey = "ISSUE-20261220-994";
  await claimIssueRoot(state, issueKey);
  const manager = new WorktreeManager(state);
  const req = { issueKey, url, mode: "hotfix" as const, baseBranch: "main", workspaceName: "repo" };
  const { workingBranch, workspacePath, cachePath, baseCommit } = await manager.prepare(req);
  const local = ["-C", workspacePath];
  const file = join(workspacePath, "run.ps1");
  await writeFile(file, "changed\r\n");
  await git([...local, "add", "run.ps1"]);
  const staged = await git([...local, "commit-tree", await git([...local, "write-tree"]), "-p", baseCommit, "-m", "staged"]);
  const legacy = await git([...local, "commit-tree", await git([...local, "write-tree"]), "-p", baseCommit, "-p", staged, "-m", "issue-pilot: uncommitted changes at release"]);
  await manager.remove(url, workspacePath, workingBranch!, true);
  await git(["--git-dir", cachePath, "update-ref", uncommittedCaptureRef(workingBranch!), legacy]);
  const input = { ...req, workingBranch: workingBranch!, existingBaseCommit: baseCommit, expectedWorkingCommit: baseCommit };
  await assert.rejects(
    manager.prepareBatch({
      worktrees: [input],
      finalize: async () => {
        assert.equal(await readFile(file, "utf8"), "changed\r\n");
        throw new Error("legacy_rollback");
      },
    }),
    { message: "legacy_rollback" },
  );
  await assert.rejects(access(workspacePath), { code: "ENOENT" });
  await manager.prepare(input);
  assert.equal(await readFile(file, "utf8"), "changed\r\n");
});

test("release captures every uncommitted file and reopening restores the exact working state", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-release-capture-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git"),
      state = join(root, "state");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, ".gitignore"), "ignored/\n*.log\n");
    for (const name of ["staged.txt", "modified.txt", "deleted.txt"]) await writeFile(join(source, name), `${name}\n`);
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "baseline"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(state);
    const input = { issueKey: "ISSUE-20261205-901", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" as const };
    await claimIssueRoot(state, input.issueKey);
    const prepared = await manager.prepare(input);
    const workspace = prepared.workspacePath,
      branch = prepared.workingBranch!;
    await writeFile(join(workspace, "staged.txt"), "staged\n");
    await git(["-C", workspace, "add", "staged.txt"]);
    await writeFile(join(workspace, "staged.txt"), "staged\nthen edited\n");
    await writeFile(join(workspace, "modified.txt"), "modified\n");
    await unlink(join(workspace, "deleted.txt"));
    await writeFile(join(workspace, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await symlink("modified.txt", join(workspace, "link"));
    await mkdir(join(workspace, "ignored"));
    await writeFile(join(workspace, "ignored", "RegressionTest.java"), "class RegressionTest {}\n");
    await writeFile(join(workspace, "build.log"), "log\n");
    const status = () => git(["-C", workspace, "status", "--porcelain=v1", "--ignored", "--untracked-files=all"]);
    const before = await status();
    const batch = { issueKey: input.issueKey, mode: input.mode, worktrees: [{ workspaceName: "repo", url: remote, workingBranch: branch, workspacePath: workspace }] };

    // Without preservation, removal keeps refusing changed worktrees.
    await assert.rejects(manager.removeBatch(batch), /workspace_has_changes/);
    // A nested repository cannot be captured; the worktree stays untouched.
    await git(["init", "-q", join(workspace, "nested")]);
    await assert.rejects(manager.removeBatch({ ...batch, preserveUncommitted: true }), /workspace_git_inspection_failed/);
    await git(["-C", join(workspace, "nested"), "commit", "-q", "--allow-empty", "-m", "nested"]);
    await assert.rejects(manager.removeBatch({ ...batch, preserveUncommitted: true }), /workspace_has_changes/);
    assert.equal(await readFile(join(workspace, "staged.txt"), "utf8"), "staged\nthen edited\n");
    await rm(join(workspace, "nested"), { recursive: true });
    assert.equal(await status(), before);

    await manager.removeBatch({ ...batch, preserveUncommitted: true });
    await assert.rejects(access(workspace), { code: "ENOENT" });
    const tip = await git(["-C", prepared.cachePath, "rev-parse", `refs/heads/${branch}`]);
    assert.equal(await git(["-C", prepared.cachePath, "rev-parse", `${uncommittedCaptureRef(branch)}^1`]), tip);

    const reopen = { ...input, workingBranch: branch, expectedWorkingCommit: tip, existingBaseCommit: prepared.baseCommit };
    await manager.prepare(reopen);
    assert.equal(await status(), before);
    assert.equal(await git(["-C", workspace, "show", ":staged.txt"]), "staged");
    assert.equal(await readFile(join(workspace, "ignored", "RegressionTest.java"), "utf8"), "class RegressionTest {}\n");
    assert.equal(await readlink(join(workspace, "link")), "modified.txt");
    assert.equal((await lstat(join(workspace, "run.sh"))).mode & 0o111, 0o111);

    // Discarded changes must not come back from an older capture.
    await git(["-C", workspace, "reset", "-q", "--hard"]);
    await git(["-C", workspace, "clean", "-q", "-fdx"]);
    await manager.removeBatch({ ...batch, preserveUncommitted: true });
    assert.equal(await git(["-C", prepared.cachePath, "rev-parse", `${uncommittedCaptureRef(branch)}^{tree}`]), await git(["-C", prepared.cachePath, "rev-parse", `${tip}^{tree}`]));
    await manager.prepare(reopen);
    assert.equal(await status(), "");

    // A plain removal (scope change) clears an earlier capture, so its rollback restores a clean worktree.
    await writeFile(join(workspace, "modified.txt"), "captured again\n");
    await manager.removeBatch({ ...batch, preserveUncommitted: true });
    await manager.prepare(reopen);
    await git(["-C", workspace, "checkout", "--", "modified.txt"]);
    const plainRemoval = await manager.remove(remote, workspace, branch);
    assert.equal(await git(["-C", prepared.cachePath, "for-each-ref", uncommittedCaptureRef(branch)]), "");
    await manager.restoreLocal({ ...input, workingBranch: branch, expectedCommit: plainRemoval, workspacePath: workspace });
    assert.equal(await status(), "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("worktree removal preserves changes hidden by Git index flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-hidden-worktree-changes-"));
  try {
    const source = join(root, "source");
    const fileName = "evidence\nS report.txt";
    const original = "committed content\n";
    const changed = "uncommitted content\n";
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, fileName), original);
    await git(["-C", source, "add", "--", fileName]);
    await git(["-C", source, "commit", "-m", "baseline"]);
    const manager = new WorktreeManager(join(root, "state"));
    await claimIssueRoot(join(root, "state"), "ISSUE-20261024-902");
    const { workspacePath, workingBranch } = await manager.prepare({ issueKey: "ISSUE-20261024-902", workspaceName: "repo", url: source, baseBranch: "main", mode: "hotfix" });
    const file = join(workspacePath, fileName);

    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      await git(["-C", workspacePath, "update-index", `--${flag}`, "--", fileName]);
      await writeFile(file, changed);
      assert.equal(await git(["-C", workspacePath, "status", "--porcelain", "--ignored=matching"]), "");
      await assert.rejects(manager.assertClean(source, workspacePath, workingBranch!), { message: "workspace_has_changes" });
      await assert.rejects(manager.remove(source, workspacePath, workingBranch!), { message: "workspace_has_changes" });
      assert.equal(await readFile(file, "utf8"), changed);
      await git(["-C", workspacePath, "update-index", `--no-${flag}`, "--", fileName]);
      assert.notEqual(await git(["-C", workspacePath, "status", "--porcelain"]), "");
      await writeFile(file, original);
    }

    await manager.remove(source, workspacePath, workingBranch!);
    await assert.rejects(access(workspacePath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports an invalid Git pointer as a stable reason while preserving the checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-pointer-inspection-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, "evidence.txt"), "preserve checkout");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "baseline"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(join(root, "state"));
    await claimIssueRoot(join(root, "state"), "ISSUE-20261024-971");
    const prepared = await manager.prepare({ issueKey: "ISSUE-20261024-971", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" });
    assert.ok(prepared.workingBranch);
    await writeFile(join(prepared.workspacePath, ".git"), `gitdir: ${join(root, "missing-metadata")}\n`);
    for (const operation of [() => manager.assertClean(remote, prepared.workspacePath, prepared.workingBranch!), () => manager.remove(remote, prepared.workspacePath, prepared.workingBranch!)]) {
      await assert.rejects(operation(), (error) => error instanceof Error && error.message === "workspace_git_binding_invalid" && error.cause instanceof Error);
    }
    assert.equal(await readFile(join(prepared.workspacePath, "evidence.txt"), "utf8"), "preserve checkout");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves persisted issue repository workspace names", () => {
  const active = issueRepositoryWorkspaceNames([{ url: "https://example.test/team/orders.git", localPath: "/state/workspaces/issue-20260805-001/orders", workspaceName: null }]);
  assert.equal(active.get("https://example.test/team/orders.git"), "orders");

  const snapshotUrls = ["https://example.test/team-a/orders.git", "https://example.test/team-b/orders.git"];
  const snapshot = issueRepositoryWorkspaceNames(snapshotUrls.map((url) => ({ url, localPath: null, workspaceName: null })));
  assert.deepEqual(snapshot, repositoryWorkspaceNames(snapshotUrls));
  assert.throws(
    () => issueRepositoryWorkspaceNames([{ url: snapshotUrls[0]!, localPath: "/state/workspaces/issue-20260805-001/orders", workspaceName: "other" }]),
    /workspace_path_does_not_match_repository/,
  );
  assert.throws(() => repositoryWorkspaceNames(snapshotUrls, new Map(snapshotUrls.map((url) => [url, "orders"] as const))), /repository_workspace_name_conflict/);
});

test("serializes repository operations across manager instances sharing one state root", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-lock-"));
  try {
    const url = join(root, "source");
    await git(["init", "-b", "main", url]);
    await git(["-C", url, "commit", "--allow-empty", "-m", "initial"]);
    const managers = [new WorktreeManager(root), new WorktreeManager(root)];
    await claimIssueRoot(root, "ISSUE-20260805-001");
    const own = await managers[0]!.prepare({ issueKey: "ISSUE-20260805-001", workspaceName: "orders", url, baseBranch: "main", mode: "hotfix" });
    let active = 0;
    let maximumActive = 0;
    for (const manager of managers) {
      const internal = manager as unknown as { git(args: string[]): Promise<string> };
      const run = internal.git.bind(manager);
      internal.git = async (args) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          return await run(args);
        } finally {
          active -= 1;
        }
      };
    }
    await Promise.all(managers.map((manager) => manager.prepareShared({ url, baseBranch: "main" })));
    assert.equal(maximumActive, 1);

    active = 0;
    maximumActive = 0;
    await Promise.all([managers[0]!.prepareShared({ url, baseBranch: "main" }), managers[1]!.assertClean(url, own.workspacePath, own.workingBranch!)]);
    assert.equal(maximumActive, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const detached of [false, true])
  test(`refuses batch removal when a clean worktree ${detached ? "is detached" : "has changed branches"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-release-drift-"));
    try {
      const source = join(root, "source"),
        remote = join(root, "remote.git");
      await git(["init", "-b", "main", source]);
      await git(["-C", source, "commit", "--allow-empty", "-m", "initial"]);
      await git(["clone", "--bare", source, remote]);
      const manager = new WorktreeManager(join(root, "state"));
      const issueKey = "ISSUE-20261018-996";
      await claimIssueRoot(join(root, "state"), issueKey);
      const first = await manager.prepare({ issueKey, workspaceName: "first", url: remote, baseBranch: "main", mode: "hotfix" });
      // A second repository gives the same Issue a separate worktree and ref.
      const otherRemote = join(root, "other.git");
      await git(["clone", "--bare", source, otherRemote]);
      const second = await manager.prepare({ issueKey, workspaceName: "second", url: otherRemote, baseBranch: "main", mode: "hotfix" });
      await git(["-C", second.workspacePath, ...(detached ? ["checkout", "--detach"] : ["switch", "-c", "manual-branch"])]);
      let finalized = false;
      await assert.rejects(
        manager.removeBatch({
          issueKey,
          mode: "hotfix",
          worktrees: [first, second].map((worktree, index) => ({
            workspaceName: index ? "second" : "first",
            url: index ? otherRemote : remote,
            workingBranch: worktree.workingBranch!,
            workspacePath: worktree.workspacePath,
          })),
          finalize: async () => {
            finalized = true;
          },
        }),
        /workspace_branch_does_not_match_issue_policy/,
      );
      assert.equal(finalized, false);
      await access(first.workspacePath);
      await access(second.workspacePath);
      assert.equal(await git(["-C", first.workspacePath, "branch", "--show-current"]), first.workingBranch);
      assert.equal(await git(["-C", second.workspacePath, "branch", "--show-current"]), detached ? "" : "manual-branch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

for (const missingBranch of [false, true])
  test(`restores recorded development branches ${missingBranch ? "without replacing a missing ref" : "without contacting the remote"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-local-restore-"));
    try {
      const source = join(root, "source"),
        remote = join(root, "remote.git");
      await git(["init", "-b", "main", source]);
      await writeFile(join(source, "README.md"), "initial\n");
      await git(["-C", source, "add", "."]);
      await git(["-C", source, "commit", "-m", "initial"]);
      await git(["clone", "--bare", source, remote]);
      const manager = new WorktreeManager(join(root, "state"));
      const input = { issueKey: "ISSUE-20261018-997", workspaceName: "local", url: remote, baseBranch: "main", mode: "hotfix" as const };
      await claimIssueRoot(join(root, "state"), input.issueKey);
      const prepared = await manager.prepare(input);
      await writeFile(join(prepared.workspacePath, "local.txt"), "local commit\n");
      await git(["-C", prepared.workspacePath, "add", "."]);
      await git(["-C", prepared.workspacePath, "commit", "-m", "local change"]);
      const expected = await manager.remove(remote, prepared.workspacePath, prepared.workingBranch!);
      const restore = { ...input, workingBranch: prepared.workingBranch!, existingBaseCommit: prepared.baseCommit };
      if (missingBranch) {
        await git(["-C", prepared.cachePath, "update-ref", "-d", `refs/heads/${prepared.workingBranch}`]);
        await git(["-C", prepared.cachePath, "tag", prepared.workingBranch!, expected]);
        await assert.rejects(manager.prepare(restore), /working_branch_not_found/);
        await assert.rejects(publishIssueBranch(repositoryStorePath(join(root, "state"), remote), prepared.cachePath, prepared.workingBranch!), /working_branch_not_found/);
        await assert.rejects(access(prepared.workspacePath));
        await assert.rejects(git(["-C", prepared.cachePath, "show-ref", "--verify", `refs/heads/${prepared.workingBranch}`]));
      } else {
        await rm(remote, { recursive: true, force: true });
        await git(["-C", prepared.cachePath, "update-ref", "-d", "refs/remotes/origin/main"]);
        const restored = await manager.prepare(restore);
        assert.equal(await git(["-C", restored.workspacePath, "rev-parse", "HEAD"]), expected);
        assert.equal(restored.baseCommit, prepared.baseCommit);
        assert.equal(await readFile(join(restored.workspacePath, "local.txt"), "utf8"), "local commit\n");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

for (const malformed of [true, false])
  test(`does not disguise ${malformed ? "a malformed ref" : "a ref to a missing object"} as a missing branch during restore or snapshot preparation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-corrupt-ref-"));
    try {
      const source = join(root, "source"),
        remote = join(root, "remote.git");
      await git(["init", "-b", "main", source]);
      await git(["-C", source, "commit", "--allow-empty", "-m", "initial"]);
      await git(["clone", "--bare", source, remote]);
      const manager = new WorktreeManager(join(root, "state"));
      const input = { issueKey: "ISSUE-20261018-992", workspaceName: "application", url: remote, baseBranch: "main", mode: "hotfix" as const };
      await claimIssueRoot(join(root, "state"), input.issueKey);
      const prepared = await manager.prepare(input);
      await manager.remove(remote, prepared.workspacePath, prepared.workingBranch!);
      const ref = join(prepared.cachePath, "refs", "heads", prepared.workingBranch!);
      const evidence = malformed ? "invalid-ref-evidence\n" : `${"a".repeat(40)}\n`;
      await writeFile(ref, evidence);
      for (const operation of [
        () => manager.prepare({ ...input, workingBranch: prepared.workingBranch!, existingBaseCommit: prepared.baseCommit }),
        () => publishIssueBranch(repositoryStorePath(join(root, "state"), remote), prepared.cachePath, prepared.workingBranch!),
      ]) {
        await assert.rejects(operation(), (error) => error instanceof Error && error.message !== "working_branch_not_found" && "code" in error && error.code === (malformed ? 1 : 128));
        assert.equal(await readFile(ref, "utf8"), evidence);
        await assert.rejects(access(prepared.workspacePath));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("shared snapshots are read-only, unregistered Git views that share unchanged files", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-snapshot-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git");
    await git(["init", "-b", "main", source]);
    await mkdir(join(source, "lib"));
    await writeFile(join(source, "lib", "unchanged.txt"), "shared\n");
    await writeFile(join(source, "changed.txt"), "first\n");
    await writeFile(join(source, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await symlink("changed.txt", join(source, "link"));
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "same"), "same", { mode: 0o444 });
    await symlink(outside, join(source, "previous-link"));
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "first"]);
    await git(["clone", "--bare", source, remote]);
    await git(["-C", source, "remote", "add", "origin", remote]);
    const manager = new WorktreeManager(join(root, "state"));
    const first = await manager.prepareShared({ url: remote, baseBranch: "main" });
    await writeFile(join(source, "changed.txt"), "second\n");
    await unlink(join(source, "previous-link"));
    await mkdir(join(source, "previous-link"));
    await writeFile(join(source, "previous-link/same"), "same");
    await git(["-C", source, "add", "previous-link"]);
    await git(["-C", source, "commit", "-am", "second"]);
    await git(["-C", source, "push", "-q", "origin", "main"]);
    const second = await manager.prepareShared({ url: remote, baseBranch: "main" });

    for (const snapshot of [first, second]) {
      assert.equal(await git(["-C", snapshot.workspacePath, "status", "--porcelain", "--ignored=matching", "--untracked-files=all"]), "");
      assert.equal(await git(["-C", snapshot.workspacePath, "rev-parse", "HEAD"]), snapshot.baseCommit);
      assert.equal(await git(["-C", snapshot.workspacePath, "rev-parse", "--path-format=absolute", "--git-common-dir"]), snapshot.cachePath);
      assert.equal((await lstat(join(snapshot.workspacePath, "changed.txt"))).mode & 0o777, 0o444);
      assert.equal((await lstat(join(snapshot.workspacePath, "run.sh"))).mode & 0o777, 0o555);
      assert.equal(await readlink(join(snapshot.workspacePath, "link")), "changed.txt");
      await assert.rejects(writeFile(join(snapshot.workspacePath, "changed.txt"), "edited\n"), { code: "EACCES" });
    }
    assert.match(await git(["-C", second.workspacePath, "log", "--format=%s"]), /^second\nfirst$/);
    assert.doesNotMatch(await git(["-C", second.cachePath, "worktree", "list", "--porcelain"]), /checkouts/);
    const [unchangedFirst, unchangedSecond, changedFirst, changedSecond] = await Promise.all([
      lstat(join(first.workspacePath, "lib", "unchanged.txt")),
      lstat(join(second.workspacePath, "lib", "unchanged.txt")),
      lstat(join(first.workspacePath, "changed.txt")),
      lstat(join(second.workspacePath, "changed.txt")),
    ]);
    assert.equal(unchangedSecond.ino, unchangedFirst.ino);
    assert.notEqual((await lstat(join(second.workspacePath, "previous-link/same"))).ino, (await lstat(join(outside, "same"))).ino);
    assert.notEqual(changedSecond.ino, changedFirst.ino);
    assert.equal(await readFile(join(second.workspacePath, "changed.txt"), "utf8"), "second\n");
    await WorktreeManager.assertSharedState(join(root, "state"));

    // The offline audit compares bytes; ordinary opens only check the read-only Git view.
    await chmod(join(first.workspacePath, "changed.txt"), 0o644);
    await writeFile(join(first.workspacePath, "changed.txt"), "tampered\n");
    await chmod(join(first.workspacePath, "changed.txt"), 0o444);
    await assert.rejects(WorktreeManager.assertSharedState(join(root, "state")), /shared_checkout_changed/);
    await chmod(join(first.workspacePath, ".git", "HEAD"), 0o644);
    await writeFile(join(first.workspacePath, ".git", "HEAD"), `${second.baseCommit}\n`);
    await assert.rejects(manager.openSharedCheckout(remote, first.baseCommit), /shared_checkout_changed/);
    await access(first.workspacePath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the snapshot audit applies checkout conversions and accepts recorded gitlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-snapshot-audit-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git"),
      state = join(root, "state");
    await git(["init", "-b", "main", source]);
    // The committed CRLF blob must also pass after a later attributes change.
    await writeFile(join(source, "legacy.ps1"), "exit 1\r\n");
    await git(["-C", source, "add", "legacy.ps1"]);
    await git(["-C", source, "commit", "-m", "before attributes"]);
    await writeFile(join(source, ".gitattributes"), "*.ps1 text eol=crlf\n");
    await writeFile(join(source, "stop.ps1"), "Write-Host stop\nexit 0\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "baseline"]);
    const commit = await git(["-C", source, "rev-parse", "HEAD"]);
    await git(["-C", source, "update-index", "--add", "--cacheinfo", `160000,${commit},module`]);
    await git(["-C", source, "commit", "-m", "record gitlink"]);
    await git(["clone", "--bare", source, remote]);
    const snapshot = await new WorktreeManager(state).prepareShared({ url: remote, baseBranch: "main" });
    assert.equal(await readFile(join(snapshot.workspacePath, "stop.ps1"), "utf8"), "Write-Host stop\r\nexit 0\r\n");
    assert.deepEqual(await readdir(join(snapshot.workspacePath, "module")), []);
    await WorktreeManager.assertSharedState(state);
    await chmod(join(snapshot.workspacePath, "stop.ps1"), 0o644);
    await writeFile(join(snapshot.workspacePath, "stop.ps1"), "Write-Host changed\r\nexit 0\r\n");
    await assert.rejects(WorktreeManager.assertSharedState(state), /shared_checkout_changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a shared checkout that is a registered Git worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-snapshot-worktree-"));
  try {
    const remote = join(root, "remote");
    await git(["init", "-b", "main", remote]);
    await git(["-C", remote, "commit", "--allow-empty", "-m", "baseline"]);
    const state = join(root, "state");
    const prepared = await new WorktreeManager(state).prepareShared({ url: remote, baseBranch: "main" });
    await rm(prepared.workspacePath, { recursive: true });
    await git(["-C", prepared.cachePath, "worktree", "add", "--detach", prepared.workspacePath, prepared.baseCommit]);
    await assert.rejects(new WorktreeManager(state).prepareShared({ url: remote, baseBranch: "main" }), /shared_checkout_changed/);
    assert.equal(await git(["-C", prepared.workspacePath, "rev-parse", "HEAD"]), prepared.baseCommit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rebuilds a missing shared checkout of the exact retained commit without the upstream", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-snapshot-rebuild-"));
  try {
    const remote = join(root, "origin");
    await git(["init", "-b", "main", remote]);
    await writeFile(join(remote, "fixture.txt"), "original snapshot\n");
    await git(["-C", remote, "add", "."]);
    await git(["-C", remote, "commit", "-m", "snapshot"]);
    const state = join(root, "state");
    const { workspacePath: checkout, cachePath: commonDirectory, baseCommit: commit } = await new WorktreeManager(state).prepareShared({ url: remote, baseBranch: "main" });
    assert.equal(await git(["-C", commonDirectory, "show-ref", "--hash", retainedSnapshotRef(commit)]), commit);
    // A snapshot holds no unique data: without it and without the upstream, the retained ref rebuilds the same commit.
    await rename(remote, join(root, "unavailable-origin"));
    await rm(checkout, { recursive: true });
    const afterRestart = new WorktreeManager(state);
    assert.equal(await afterRestart.openSharedCheckout(remote, commit), checkout);
    assert.equal(await readFile(join(checkout, "fixture.txt"), "utf8"), "original snapshot\n");
    await rm(checkout, { recursive: true });
    await git(["-C", commonDirectory, "update-ref", "-d", retainedSnapshotRef(commit)]);
    await assert.rejects(afterRestart.openSharedCheckout(remote, commit));
    await assert.rejects(access(checkout), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to create a shared checkout through a redirected parent", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-shared-redirect-"));
  try {
    const remote = join(root, "remote");
    const state = join(root, "state");
    const preserved = join(root, "preserved");
    await git(["init", "-b", "main", remote]);
    await git(["-C", remote, "commit", "--allow-empty", "-m", "baseline"]);
    await mkdir(preserved);
    await mkdir(sharedCheckoutsRoot(state), { recursive: true });
    await symlink(preserved, join(sharedCheckoutsRoot(state), basename(repositoryStorePath(state, remote))));
    await assert.rejects(new WorktreeManager(state).prepareShared({ url: remote, baseBranch: "main" }), /shared_git_path_invalid/);
    assert.deepEqual(await readdir(preserved), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fetch refreshes only the selected tracking ref after the remote branch is recreated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-rewritten-branch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { remote } = await createBareRemote(root, { extraBranches: ["test"] });
  const repo = join(root, "checkout");
  await git(["clone", remote, repo]);
  const head = await git(["-C", repo, "rev-parse", "HEAD"]);
  const replacement = await git(["-C", remote, "commit-tree", "HEAD^{tree}", "-m", "new root"]);
  await git(["-C", remote, "update-ref", "refs/heads/test", replacement, head]);
  await git(["-C", remote, "update-ref", "refs/heads/main", replacement, head]);
  await writeFile(join(repo, "README.md"), "local edits\n");
  const index = await readFile(join(repo, ".git/index"));
  const fetchTest = () => fetchOriginBranch("test", (args) => runGit(["-C", repo, ...args]));
  assert.equal(await fetchTest(), replacement);
  assert.equal(await fetchTest(), replacement);
  assert.equal(await git(["-C", repo, "rev-parse", "refs/remotes/origin/test"]), replacement);
  assert.equal(await git(["-C", repo, "rev-parse", "refs/remotes/origin/main"]), head);
  assert.equal(await git(["-C", repo, "rev-parse", "HEAD"]), head);
  assert.deepEqual(await readFile(join(repo, ".git/index")), index);
  assert.equal(await readFile(join(repo, "README.md"), "utf8"), "local edits\n");
});

test("fetch refuses a tracking ref redirected to an existing or missing local branch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-indirect-ref-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, remote } = await createBareRemote(root, { extraBranches: ["test"] });
  await git(["-C", source, "remote", "add", "origin", remote]);
  await git(["-C", source, "commit", "--allow-empty", "-m", "local"]);
  const heads = await git(["-C", source, "show-ref", "--heads"]);
  for (const branch of ["main", "missing"]) {
    await git(["-C", source, "symbolic-ref", "refs/remotes/origin/test", "refs/heads/" + branch]);
    await assert.rejects(
      fetchOriginBranch("test", (args) => runGit(["-C", source, ...args])),
      /workspace_git_remote_ref_invalid/,
    );
    assert.equal(await git(["-C", source, "show-ref", "--heads"]), heads);
  }
});

test("a tag cannot substitute for a deleted branch even with a warm cache", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-missing-branch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { remote: url, source } = await createBareRemote(root);
  const state = join(root, "state");
  const manager = new WorktreeManager(state);
  const input = { url, baseBranch: "main" };
  const cached = await manager.prepareShared(input);
  await git(["-C", source, "commit", "--allow-empty", "-m", "new"]);
  await git(["-C", source, "push", url, "HEAD:refs/heads/next", "HEAD:refs/tags/main"]);
  await git(["--git-dir", url, "symbolic-ref", "HEAD", "refs/heads/next"]);
  await git(["--git-dir", url, "update-ref", "-d", "refs/heads/main"]);
  const issueKey = "ISSUE-20261220-991";
  await claimIssueRoot(state, issueKey);
  await assert.rejects(manager.prepareShared(input), /git_failed|workspace_git_remote_ref_invalid/);
  await assert.rejects(manager.prepare({ ...input, issueKey, workspaceName: "repo", mode: "hotfix" }), /git_failed|workspace_git_remote_ref_invalid/);
  assert.equal(await manager.openSharedCheckout(url, cached.baseCommit), cached.workspacePath);
  await git(["-C", source, "push", url, "HEAD:refs/heads/main"]);
  assert.equal((await manager.prepareShared(input)).baseCommit, await git(["-C", source, "rev-parse", "HEAD"]));
});

for (const development of [false, true])
  test(`uses the configured remote branch despite a shadowing tag for ${development ? "development" : "read-only"} preparation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-ref-shadow-"));
    try {
      const source = join(root, "source"),
        remote = join(root, "remote.git");
      await git(["init", "-b", "main", source]);
      await writeFile(join(source, "value.txt"), "old baseline\n");
      await git(["-C", source, "add", "."]);
      await git(["-C", source, "commit", "-m", "old"]);
      const old = await git(["-C", source, "rev-parse", "HEAD"]);
      await git(["clone", "--bare", source, remote]);
      const manager = new WorktreeManager(join(root, "state"));
      const initial = await manager.prepareShared({ url: remote, baseBranch: "main" });
      // Tags can arrive during ordinary fetches and Git resolves them before remote shorthand.
      await git(["-C", initial.cachePath, "tag", "origin/main", old]);
      await writeFile(join(source, "value.txt"), "current baseline\n");
      await git(["-C", source, "add", "."]);
      await git(["-C", source, "commit", "-m", "current"]);
      await git(["-C", source, "push", remote, "main"]);
      const expected = await git(["-C", source, "rev-parse", "HEAD"]);
      if (development) await claimIssueRoot(join(root, "state"), "ISSUE-20261018-993");
      const prepared = development
        ? await manager.prepare({ issueKey: "ISSUE-20261018-993", workspaceName: "application", url: remote, baseBranch: "main", mode: "hotfix" })
        : await manager.prepareShared({ url: remote, baseBranch: "main" });
      assert.equal(prepared.baseCommit, expected);
      assert.equal(await git(["-C", prepared.workspacePath, "rev-parse", "HEAD"]), expected);
      assert.equal(await readFile(join(prepared.workspacePath, "value.txt"), "utf8"), "current baseline\n");
      assert.equal(await git(["-C", initial.cachePath, "rev-parse", "refs/tags/origin/main"]), old);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("shares immutable latest baselines for read-only environments and creates prefixed dev branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-"));
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  try {
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, "README.md"), "first\n", "utf8");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "first"]);
    await git(["clone", "--bare", source, remote]);
    await git(["-C", source, "remote", "add", "origin", remote]);

    const stateRoot = join(root, "state");
    const worktreeManager = new WorktreeManager(stateRoot);
    const readonly = await worktreeManager.prepareShared({ url: remote, baseBranch: "main" });
    assert.equal(await git(["-C", readonly.cachePath, "rev-parse", "--is-bare-repository"]), "true");
    assert.equal(readonly.workingBranch, null);
    assert.equal(await git(["-C", readonly.workspacePath, "branch", "--show-current"]), "");
    assert.equal(relative(sharedCheckoutsRoot(stateRoot), readonly.workspacePath).startsWith(".."), false);
    await assert.rejects(access(join(stateRoot, "workspaces", "issue-20260805-010")));
    const firstCommit = await git(["-C", readonly.workspacePath, "rev-parse", "HEAD"]);

    await writeFile(join(source, "README.md"), "second\n", "utf8");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "second"]);
    await git(["-C", source, "push", "origin", "main"]);
    const refreshed = await worktreeManager.prepareShared({ url: remote, baseBranch: "main" });
    assert.notEqual(refreshed.baseCommit, firstCommit);
    assert.notEqual(refreshed.workspacePath, readonly.workspacePath);
    assert.equal(await git(["-C", readonly.workspacePath, "rev-parse", "HEAD"]), firstCommit);
    assert.equal(await git(["-C", refreshed.workspacePath, "rev-parse", "HEAD"]), refreshed.baseCommit);
    assert.equal((await worktreeManager.prepareShared({ url: remote, baseBranch: "main" })).workspacePath, refreshed.workspacePath);

    await claimIssueRoot(stateRoot, "ISSUE-20260805-011");
    const hotfix = await worktreeManager.prepare({ issueKey: "ISSUE-20260805-011", workspaceName: "remote", url: remote, baseBranch: "main", mode: "hotfix" });
    assert.equal(hotfix.workingBranch, "hotfix-issue-20260805-011");
    assert.equal(await git(["-C", hotfix.workspacePath, "branch", "--show-current"]), hotfix.workingBranch);
    await assert.rejects(git(["-C", hotfix.workspacePath, "rev-parse", "@{upstream}"]));
    await assert.rejects(git(["--git-dir", remote, "rev-parse", `refs/heads/${hotfix.workingBranch}`]));
    await writeFile(join(hotfix.workspacePath, "branch.txt"), "branch snapshot\n", "utf8");
    await git(["-C", hotfix.workspacePath, "add", "."]);
    await git(["-C", hotfix.workspacePath, "commit", "-m", "branch snapshot"]);
    const commit = await git(["-C", hotfix.workspacePath, "rev-parse", "HEAD"]);
    assert.doesNotMatch(await readFile(join(hotfix.workspacePath, ".git"), "utf8"), new RegExp(root));
    assert.doesNotMatch(await readFile(join(hotfix.cachePath, "gitdir"), "utf8"), new RegExp(root));
    assert.equal(await worktreeManager.remove(remote, hotfix.workspacePath, hotfix.workingBranch!), commit);
    const checkout = join(sharedCheckoutsRoot(stateRoot), basename(repositoryStorePath(stateRoot, remote)), commit);
    await assert.rejects(access(checkout), { code: "ENOENT" });
    assert.equal(await worktreeManager.openSharedCheckout(remote, commit), checkout);
    assert.equal(await readFile(join(checkout, "branch.txt"), "utf8"), "branch snapshot\n");
    await claimIssueRoot(stateRoot, "ISSUE-20260805-012");
    const feature = await worktreeManager.prepare({ issueKey: "ISSUE-20260805-012", workspaceName: "remote", url: remote, baseBranch: "main", mode: "feature" });
    assert.equal(feature.workingBranch, "feature-issue-20260805-012");
    assert.equal(await git(["-C", feature.workspacePath, "branch", "--show-current"]), feature.workingBranch);

    await claimIssueRoot(stateRoot, "ISSUE-20260805-013");
    const unexpected = await worktreeManager.prepare({ issueKey: "ISSUE-20260805-013", workspaceName: "unexpected-name", url: remote, baseBranch: "main", mode: "hotfix" });
    await writeFile(join(unexpected.workspacePath, "uncommitted.txt"), "preserved\n", "utf8");
    await assert.rejects(
      worktreeManager.prepare({ issueKey: "ISSUE-20260805-013", workspaceName: "srm-server", url: remote, baseBranch: "main", mode: "hotfix", existingWorkspacePath: unexpected.workspacePath }),
      /workspace_path_does_not_match_repository/,
    );
    assert.match(await git(["-C", unexpected.workspacePath, "status", "--porcelain"]), /uncommitted\.txt/);
    assert.equal(await git(["-C", unexpected.workspacePath, "branch", "--show-current"]), "hotfix-issue-20260805-013");
    await assert.rejects(worktreeManager.remove(remote, unexpected.workspacePath, unexpected.workingBranch!), /workspace_has_changes/);
    await unlink(join(unexpected.workspacePath, "uncommitted.txt"));
    const unexpectedCommit = await git(["-C", unexpected.workspacePath, "rev-parse", "HEAD"]);
    assert.equal(await worktreeManager.remove(remote, unexpected.workspacePath, unexpected.workingBranch!), unexpectedCommit);
    await assert.rejects(access(unexpected.workspacePath));
    await assert.rejects(
      worktreeManager.restoreLocal({
        issueKey: "ISSUE-20260805-013",
        workspaceName: "unexpected-name",
        url: remote,
        mode: "hotfix",
        workingBranch: unexpected.workingBranch!,
        expectedCommit: "0".repeat(40),
        workspacePath: unexpected.workspacePath,
      }),
      /working_branch_changed_during_release/,
    );
    await worktreeManager.restoreLocal({
      issueKey: "ISSUE-20260805-013",
      workspaceName: "unexpected-name",
      url: remote,
      mode: "hotfix",
      workingBranch: unexpected.workingBranch!,
      expectedCommit: unexpectedCommit,
      workspacePath: unexpected.workspacePath,
    });
    assert.equal(await git(["-C", unexpected.workspacePath, "branch", "--show-current"]), unexpected.workingBranch);

    // A released repository from the old layout remains bare. Its registered checkout has
    // a separate index and needs Git's own remove/prune recovery on a failed release.
    await worktreeManager.remove(remote, unexpected.workspacePath, unexpected.workingBranch!);
    await git(["-C", unexpected.cachePath, "config", "core.bare", "true"]);
    const internal = worktreeManager as unknown as { git(args: string[]): Promise<string> };
    const runGit = internal.git.bind(worktreeManager);
    const cancelled = new AbortController();
    internal.git = async (args) => {
      const result = await runGit(args);
      if (args.includes("worktree") && args.includes("add")) {
        cancelled.abort();
        cancelled.signal.throwIfAborted();
      }
      return result;
    };
    await assert.rejects(
      worktreeManager.withSignal(cancelled.signal, () =>
        worktreeManager.prepare({
          issueKey: "ISSUE-20260805-013",
          workspaceName: "unexpected-name",
          url: remote,
          baseBranch: "main",
          mode: "hotfix",
          workingBranch: unexpected.workingBranch!,
          expectedWorkingCommit: unexpectedCommit,
        }),
      ),
      { name: "AbortError" },
    );
    internal.git = runGit;
    await assert.rejects(access(unexpected.workspacePath), { code: "ENOENT" });
    assert.ok(!(await git(["--git-dir", unexpected.cachePath, "worktree", "list", "--porcelain"])).includes(unexpected.workspacePath));
    await worktreeManager.restoreLocal({
      issueKey: "ISSUE-20260805-013",
      workspaceName: "unexpected-name",
      url: remote,
      mode: "hotfix",
      workingBranch: unexpected.workingBranch!,
      expectedCommit: unexpectedCommit,
      workspacePath: unexpected.workspacePath,
    });
    assert.match(await readFile(join(unexpected.workspacePath, ".git"), "utf8"), /worktrees\//);
    let simulatedRemoveFailure = false;
    internal.git = async (args) => {
      if (!simulatedRemoveFailure && args.includes("worktree") && args.includes("remove")) {
        simulatedRemoveFailure = true;
        await rm(unexpected.workspacePath, { recursive: true, force: true });
        throw new Error("simulated_remove_failure");
      }
      return runGit(args);
    };
    assert.equal(await worktreeManager.remove(remote, unexpected.workspacePath, unexpected.workingBranch!), unexpectedCommit);
    internal.git = runGit;
    await assert.rejects(access(unexpected.workspacePath));
    await worktreeManager.restoreLocal({
      issueKey: "ISSUE-20260805-013",
      workspaceName: "unexpected-name",
      url: remote,
      mode: "hotfix",
      workingBranch: unexpected.workingBranch!,
      expectedCommit: unexpectedCommit,
      workspacePath: unexpected.workspacePath,
    });
    assert.equal(await git(["-C", unexpected.workspacePath, "rev-parse", "HEAD"]), unexpectedCommit);

    let failPrune = false;
    internal.git = async (args) => {
      if (args.includes("worktree") && args.includes("remove")) {
        await rm(unexpected.workspacePath, { recursive: true, force: true });
        failPrune = true;
        throw new Error("simulated_remove_failure");
      }
      if (failPrune && args.includes("worktree") && args.includes("prune")) throw new Error("simulated_prune_failure");
      return runGit(args);
    };
    await assert.rejects(
      worktreeManager.remove(remote, unexpected.workspacePath, unexpected.workingBranch!),
      (error: unknown) => error instanceof WorktreeRemovalFailure && error.commit === unexpectedCommit,
    );
    internal.git = runGit;
    await worktreeManager.restoreLocal({
      issueKey: "ISSUE-20260805-013",
      workspaceName: "unexpected-name",
      url: remote,
      mode: "hotfix",
      workingBranch: unexpected.workingBranch!,
      expectedCommit: unexpectedCommit,
      workspacePath: unexpected.workspacePath,
    });
    assert.equal(await git(["-C", unexpected.workspacePath, "rev-parse", "HEAD"]), unexpectedCommit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("clean inspection handles non-ASCII branch headers and still rejects detached HEAD", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-git-status-snapshot-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, "README.md"), "fixture\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "seed"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(join(root, "state"));
    await claimIssueRoot(join(root, "state"), "ISSUE-20261025-992");
    const prepared = await manager.prepare({ issueKey: "ISSUE-20261025-992", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" });
    for (const branch of ["修复/完整分支", "(detached)"]) {
      await git(["-C", prepared.workspacePath, "branch", "-m", branch]);
      await manager.assertClean(remote, prepared.workspacePath, branch);
    }
    await git(["-C", prepared.workspacePath, "checkout", "--detach", "HEAD"]);
    await assert.rejects(manager.assertClean(remote, prepared.workspacePath, "(detached)"), /workspace_branch_does_not_match_issue_policy/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed first preparation discards the worktree, branch and private store it created", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-retry-base-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git"),
      state = join(root, "state");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, "README.md"), "first\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "first"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(state);
    const worktree = { issueKey: "ISSUE-20261103-901", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" as const };
    // Issue roots are claimed at creation, before any preparation.
    await claimIssueRoot(state, worktree.issueKey);
    await assert.rejects(
      manager.prepareBatch({
        worktrees: [worktree],
        finalize: async () => {
          throw new Error("simulated_finalize_failure");
        },
      }),
      /simulated_finalize_failure/,
    );
    // An unrecorded attempt must leave no worktree, branch or private store for a later retry to adopt.
    await assert.rejects(access(join(state, "workspaces", "issue-20261103-901", "repo")), { code: "ENOENT" });
    await assert.rejects(access(issueRepositoryStorePath(state, worktree.issueKey, remote)), { code: "ENOENT" });
    await assert.rejects(git(["-C", repositoryStorePath(state, remote), "show-ref", "--verify", "refs/heads/hotfix-issue-20261103-901"]));
    // Production moves on before the retry; the fresh branch starts at the new base.
    await writeFile(join(source, "README.md"), "second\n");
    await git(["-C", source, "commit", "-am", "second"]);
    await git(["-C", source, "push", remote, "main"]);
    const prepared = await manager.prepare(worktree);
    const head = await git(["-C", prepared.workspacePath, "rev-parse", "HEAD"]);
    assert.equal(prepared.baseCommit, head);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("re-including a repository retains its refreshed baseline in the shared store", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-reinclude-retain-"));
  try {
    const remote = join(root, "source"),
      state = join(root, "state");
    await git(["init", "-b", "main", remote]);
    await git(["-C", remote, "commit", "--allow-empty", "-m", "baseline"]);
    const manager = new WorktreeManager(state);
    const issueKey = "ISSUE-20261117-903";
    await claimIssueRoot(state, issueKey);
    const input = { issueKey, workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" as const };
    const first = await manager.prepare(input);
    const shared = repositoryStorePath(state, remote);
    await git(["-C", shared, "show-ref", "--exists", retainedSnapshotRef(first.baseCommit)]);
    await manager.remove(remote, first.workspacePath, first.workingBranch!);

    await git(["-C", remote, "commit", "--allow-empty", "-m", "advanced baseline"]);
    const advanced = await git(["-C", remote, "rev-parse", "HEAD"]);
    await assert.rejects(git(["-C", shared, "show-ref", "--exists", retainedSnapshotRef(advanced)]), { code: 2 });
    const again = await manager.prepare(input);
    assert.equal(again.workingBranch, first.workingBranch);
    assert.equal(await git(["-C", again.cachePath, "rev-parse", "refs/remotes/origin/main"]), advanced);
    assert.equal(await git(["-C", shared, "show-ref", "--hash", retainedSnapshotRef(advanced)]), advanced);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interrupted first-time Git initialization leaves no partial store or registration and can retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-init-retry-"));
  try {
    const url = join(root, "source"),
      state = join(root, "state");
    await git(["init", "-b", "main", url]);
    await git(["-C", url, "commit", "--allow-empty", "-m", "fixture"]);
    const input = { issueKey: "ISSUE-20261118-902", workspaceName: "repo", url, baseBranch: "main", mode: "hotfix" as const };
    await claimIssueRoot(state, input.issueKey);
    const manager = new WorktreeManager(state),
      internal = manager as unknown as { gitWith(env: Record<string, string>, args: string[]): Promise<string> };
    const run = internal.gitWith.bind(manager);
    for (const phase of ["init", "checkout"]) {
      const controller = new AbortController();
      internal.gitWith = async (env, args) => {
        const result = await run(env, args);
        if (!controller.signal.aborted && (phase === "init" ? args[0] === "init" : args.includes("read-tree"))) {
          controller.abort();
          controller.signal.throwIfAborted();
        }
        return result;
      };
      await assert.rejects(
        manager.withSignal(controller.signal, () => manager.prepare(input)),
        { name: "AbortError" },
      );
      if (phase === "init") assert.deepEqual(await readdir(join(state, "git", "repositories")), []);
      await assert.rejects(access(issueRepositoryStorePath(state, input.issueKey, url)), { code: "ENOENT" });
      await assert.rejects(access(join(issueRoot(state, input.issueKey), "repo")), { code: "ENOENT" });
    }
    internal.gitWith = run;
    const prepared = await manager.prepare(input);
    assert.equal(await git(["-C", prepared.workspacePath, "rev-parse", "HEAD"]), prepared.baseCommit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelling a repository removal batch restores previously removed worktrees", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-remove-rollback-"));
  try {
    const state = join(root, "state"),
      issueKey = "ISSUE-20261118-903",
      mode = "feature" as const;
    const manager = new WorktreeManager(state);
    await claimIssueRoot(state, issueKey);
    const worktrees: Array<Awaited<ReturnType<typeof manager.prepare>> & { workspaceName: string; url: string; workingBranch: string }> = [];
    for (const workspaceName of ["one", "two"]) {
      const url = join(root, workspaceName);
      await git(["init", "-b", "main", url]);
      await git(["-C", url, "commit", "--allow-empty", "-m", "fixture"]);
      const prepared = await manager.prepare({ issueKey, mode, workspaceName, url, baseBranch: "main" });
      worktrees.push({ ...prepared, url, workspaceName, workingBranch: prepared.workingBranch! });
    }
    const controller = new AbortController(),
      remove = manager.remove.bind(manager);
    context.mock.method(manager, "remove", async (...args: Parameters<typeof remove>) => {
      const commit = await remove(...args);
      controller.abort();
      return commit;
    });
    let finalized = false;
    await assert.rejects(
      manager.withSignal(controller.signal, () =>
        manager.removeBatch({
          issueKey,
          mode,
          worktrees,
          finalize: async () => {
            finalized = true;
          },
        }),
      ),
    );
    assert.equal(finalized, false);
    for (const row of worktrees) {
      assert.equal(await git(["-C", row.workspacePath, "branch", "--show-current"]), row.workingBranch);
      assert.equal(await git(["-C", row.workspacePath, "rev-parse", "HEAD"]), row.baseCommit);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a cancelled round stops preparation before any Git work and does not cancel rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-cancel-prepare-"));
  try {
    const source = join(root, "source"),
      remote = join(root, "remote.git"),
      state = join(root, "state");
    await git(["init", "-b", "main", source]);
    await writeFile(join(source, "README.md"), "fixture\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "seed"]);
    await git(["clone", "--bare", source, remote]);
    const manager = new WorktreeManager(state);
    const worktree = { issueKey: "ISSUE-20261118-901", workspaceName: "repo", url: remote, baseBranch: "main", mode: "hotfix" as const };
    await claimIssueRoot(state, worktree.issueKey);

    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      manager.withSignal(cancelled.signal, () => manager.prepareBatch({ worktrees: [worktree], finalize: async () => assert.fail("must not finalize") })),
      (error: Error) => error.name === "AbortError",
    );
    await assert.rejects(access(join(state, "workspaces", "issue-20261118-901", "repo")), { code: "ENOENT" });

    // The round aborts after the worktree exists: rollback must still run to completion.
    const midFlight = new AbortController();
    await assert.rejects(
      manager.withSignal(midFlight.signal, () =>
        manager.prepareBatch({
          worktrees: [worktree],
          finalize: async () => {
            midFlight.abort();
            throw new Error("simulated_finalize_failure");
          },
        }),
      ),
      /simulated_finalize_failure/,
    );
    await assert.rejects(access(join(state, "workspaces", "issue-20261118-901", "repo")), { code: "ENOENT" });
    await assert.rejects(access(issueRepositoryStorePath(state, worktree.issueKey, remote)), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
