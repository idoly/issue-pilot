import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { prepareIssueCommand } from "../../src/agent/issue-sandbox.ts";
import { executeLocalCommand } from "../../src/process.ts";
import { checkoutOverlay, manageCheckoutMounts } from "../../src/workspace/checkout-overlay.ts";
import { directoryBytes } from "../../src/workspace/lifecycle.ts";
import { WorktreeManager } from "../../src/workspace/git.ts";
import { validateIssueWorktreeBinding } from "../../src/workspace/issue-git.ts";
import { claimIssueRoot, issueRoot, sharedCheckoutsRoot } from "../../src/workspace/state.ts";
import { createBareRemote, git } from "../helpers/git.ts";

test("shared development files copy up on write, survive offline remount and release, and stay private in SRT", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-overlay-"));
  const state = join(root, "state");
  let close = manageCheckoutMounts(state);
  t.after(async () => {
    await close();
    await rm(root, { recursive: true });
  });
  const manager = new WorktreeManager(state);
  const { remote: url, source } = await createBareRemote(root, { files: { "dir/large": "payload".repeat(50000), x: "first\n", gone: "remove", keep: "keep" } });
  const first = { url, issueKey: "ISSUE-20261220-920", mode: "hotfix" as const, baseBranch: "main", workspaceName: "repo" };
  const second = { ...first, issueKey: "ISSUE-20261220-921" };
  await claimIssueRoot(state, first.issueKey);
  await claimIssueRoot(state, second.issueKey);
  const a = await manager.prepare(first);
  await writeFile(join(source, "x"), "second\n");
  await git(["-C", source, "commit", "-am", "next"]);
  await git(["-C", source, "push", url, "main"]);
  const b = await manager.prepare(second);
  const upper = (store: string) => join(checkoutOverlay(store), "upper");
  assert.deepEqual(await readdir(upper(a.cachePath)), [".git"]);
  assert.deepEqual(await readdir(upper(b.cachePath)), [".git"]);
  const bases = join(sharedCheckoutsRoot(state, "bases"), basename(a.cachePath));
  const inode = async (commit: string, file: string) => (await lstat(join(bases, commit, file))).ino;
  assert.equal(await inode(a.baseCommit, "dir/large"), await inode(b.baseCommit, "dir/large"));
  assert.notEqual(await inode(a.baseCommit, "x"), await inode(b.baseCommit, "x"));
  await WorktreeManager.assertSharedState(state);
  assert.equal(await readFile(join(b.workspacePath, "x"), "utf8"), "second\n");
  assert.equal(await git(["-C", b.workspacePath, "status", "--porcelain"]), "");
  const work = issueRoot(state, first.issueKey);
  const command = await prepareIssueCommand({ stateRoot: state, writeRoot: work }, [
    "/bin/sh",
    "-ec",
    `
    test "$(cat repo/x)" = first
    echo staged >repo/dir/large
    for layer in .issue-git/*.overlay; do if touch "$layer/upper/probe"; then exit 1; fi; done
    if echo altered >repo/.git; then exit 1; fi
  `,
  ]);
  try {
    const result = await executeLocalCommand(command.argv[0]!, command.argv.slice(1), { cwd: work, timeout: 15000 });
    assert.equal(result.code, 0, result.stderr);
  } finally {
    await command.cleanup();
  }
  await git(["-C", a.workspacePath, "add", "dir/large"]);
  await writeFile(join(a.workspacePath, "dir/large"), "unstaged\n");
  await unlink(join(a.workspacePath, "gone"));
  await writeFile(join(a.workspacePath, "new"), "new\n");
  const check = async () => {
    assert.equal(await readFile(join(a.workspacePath, "dir/large"), "utf8"), "unstaged\n");
    assert.equal(await git(["-C", a.workspacePath, "show", ":dir/large"]), "staged");
    assert.equal(await readFile(join(a.workspacePath, "new"), "utf8"), "new\n");
    assert.equal(await readFile(join(a.workspacePath, "x"), "utf8"), "first\n");
    await assert.rejects(lstat(join(a.workspacePath, "gone")), { code: "ENOENT" });
    assert.equal(await readFile(join(b.workspacePath, "dir/large"), "utf8"), "payload".repeat(50000));
    assert.equal(await git(["-C", b.workspacePath, "status", "--porcelain"]), "");
  };
  await check();
  await rename(url, url + ".offline");
  await close();
  await validateIssueWorktreeBinding(a.cachePath, a.workspacePath, a.workingBranch!, { offline: true });
  assert.deepEqual(await readdir(a.workspacePath), []);
  close = manageCheckoutMounts(state);
  await chmod(a.workspacePath, 0o700);
  const evidence = join(a.workspacePath, "evidence");
  await writeFile(evidence, "preserve");
  const reopen = () => manager.prepare({ ...first, existingWorkspacePath: a.workspacePath, existingBaseCommit: a.baseCommit, workingBranch: a.workingBranch! });
  await assert.rejects(reopen(), /workspace_overlay_invalid/);
  assert.equal(await readFile(evidence, "utf8"), "preserve");
  await unlink(evidence);
  await Promise.all([reopen(), validateIssueWorktreeBinding(a.cachePath, a.workspacePath, a.workingBranch!), validateIssueWorktreeBinding(b.cachePath, b.workspacePath, b.workingBranch!)]);
  await check();
  const held = await open(join(a.workspacePath, "new"));
  try {
    await assert.rejects(manager.remove(url, a.workspacePath, a.workingBranch!, true), /workspace_mount_busy/);
    await check();
  } finally {
    await held.close();
  }
  const expectedCommit = await manager.remove(url, a.workspacePath, a.workingBranch!, true);
  assert.equal(existsSync(checkoutOverlay(a.cachePath)), false);
  await manager.restoreLocal({ ...first, workspacePath: a.workspacePath, workingBranch: a.workingBranch!, expectedCommit });
  await check();
  await assert.rejects(
    manager.removeBatch({
      ...first,
      worktrees: [{ ...first, workspacePath: a.workspacePath, workingBranch: a.workingBranch! }],
      preserveUncommitted: true,
      finalize: async () => {
        throw new Error("rollback");
      },
    }),
    { message: "rollback" },
  );
  await check();
});

test("two Issues at one commit reuse a single base alongside a dirty main-branch linked checkout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-overlay-"));
  const state = join(root, "state");
  const manager = new WorktreeManager(state);
  const { remote: url } = await createBareRemote(root, { files: { file: "original\n", large: "a".repeat(2 * 1024 * 1024) } });
  const [legacy, a, b] = await Promise.all(
    ["922", "923", "924"].map(async (number) => {
      const issueKey = "ISSUE-20261220-" + number;
      await claimIssueRoot(state, issueKey);
      return { url, issueKey, mode: "hotfix" as const, baseBranch: "main", workspaceName: "repo" };
    }),
  );
  // The old private bare store owns a linked checkout and its own index.
  const original = await manager.prepare(legacy!);
  const branch = original.workingBranch!;
  const tip = await manager.remove(url, original.workspacePath, branch);
  await git(["--git-dir", original.cachePath, "config", "core.bare", "true"]);
  await manager.restoreLocal({ ...legacy!, workingBranch: branch, workspacePath: original.workspacePath, expectedCommit: tip });
  await writeFile(join(original.workspacePath, "file"), "staged");
  await git(["-C", original.workspacePath, "add", "file"]);
  await writeFile(join(original.workspacePath, "file"), "not staged");
  const pointer = await readFile(join(original.workspacePath, ".git"), "utf8");
  assert.match(pointer, /worktrees\//);
  let close = manageCheckoutMounts(state);
  t.after(async () => {
    await close();
    await rm(root, { recursive: true });
  });
  const [left, right] = await Promise.all([manager.prepare(a!), manager.prepare(b!)]);
  const bases = join(sharedCheckoutsRoot(state, "bases"), basename(left.cachePath));
  assert.deepEqual(await readdir(bases), [tip]);
  assert.equal(left.baseCommit, tip);
  assert.equal(right.baseCommit, tip);
  for (const repo of [left, right]) {
    assert.deepEqual(await readdir(join(checkoutOverlay(repo.cachePath), "upper")), [".git"]);
    assert.ok((await directoryBytes(issueRoot(state, basename(dirname(repo.workspacePath))))) < 2 * 1024 * 1024);
  }
  await writeFile(join(left.workspacePath, "file"), "private");
  await git(["-C", left.workspacePath, "commit", "-am", "local"]);
  const privateTip = await git(["-C", left.workspacePath, "rev-parse", "HEAD"]);
  await close();
  await rename(url, url + ".offline");
  close = manageCheckoutMounts(state);
  const check = (repo: typeof left) => validateIssueWorktreeBinding(repo.cachePath, repo.workspacePath, repo.workingBranch!);
  await rename(join(bases, tip), join(bases, "missing"));
  await assert.rejects(check(left), { code: "ENOENT" });
  assert.deepEqual(await readdir(left.workspacePath), []);
  await rename(join(bases, "missing"), join(bases, tip));
  await Promise.all([check(left), check(right), manager.prepare({ ...legacy!, workingBranch: branch, existingWorkspacePath: original.workspacePath, existingBaseCommit: tip })]);
  // Both Issues have identical relative .git pointers. A directory scan may expose the
  // lower .git inode, but a different upper directory must never pass the mount check.
  await readdir(left.workspacePath, { withFileTypes: true });
  await check(left);
  const upper = join(checkoutOverlay(left.cachePath), "upper");
  const other = join(checkoutOverlay(right.cachePath), "upper");
  assert.equal(await readFile(join(upper, ".git"), "utf8"), await readFile(join(other, ".git"), "utf8"));
  await rename(upper, upper + ".saved");
  try {
    await rename(other, upper);
    try {
      await assert.rejects(check(left), /workspace_overlay_invalid/);
    } finally {
      await rename(upper, other);
    }
  } finally {
    await rename(upper + ".saved", upper);
  }
  await check(left);
  assert.equal(await readFile(join(original.workspacePath, ".git"), "utf8"), pointer);
  assert.equal(await readFile(join(original.workspacePath, "file"), "utf8"), "not staged");
  assert.equal(await git(["-C", original.workspacePath, "show", ":file"]), "staged");
  assert.equal(existsSync(checkoutOverlay(original.cachePath)), false);
  assert.equal(await git(["-C", left.workspacePath, "rev-parse", "HEAD"]), privateTip);
  assert.equal(await readFile(join(left.workspacePath, "file"), "utf8"), "private");
  assert.equal(await readFile(join(right.workspacePath, "file"), "utf8"), "original\n");
  assert.equal(await git(["-C", right.workspacePath, "rev-parse", "HEAD"]), tip);
  await WorktreeManager.assertSharedState(state);
});
