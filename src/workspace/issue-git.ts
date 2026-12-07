import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { runGit } from "./git-command.ts";

const git = async (args: string[]) => (await runGit(args)).trim();

async function writeAtomicGitFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.close();
    await rename(temporary, file);
  } catch (error) {
    const failures: unknown[] = [error];
    try {
      await handle.close();
    } catch (failure) {
      failures.push(failure);
    }
    try {
      await rm(temporary, { force: true });
    } catch (failure) {
      failures.push(failure);
    }
    if (failures.length > 1) throw new AggregateError(failures, "workspace_git_file_cleanup_failed");
    throw error;
  }
}

/**
 * Git runs outside SRT only after model-controlled metadata has been checked. `readOnly` is for display reads that run
 * only read-only plumbing (show-ref, rev-list): they keep the path, configuration and hook checks that stop planted
 * code, and skip the walk over every file for links, which costs a full directory scan per read. Writes keep it.
 */
export async function validateIssueGitStore(store: string, expectedUrl?: string, { readOnly = false } = {}): Promise<void> {
  if ((await realpath(store)) !== store || !(await lstat(store)).isDirectory()) throw new Error("workspace_git_store_invalid");
  if (!readOnly) await validateGitFiles(store);
  await validateGitConfiguration(store, expectedUrl);
  const hooks = await readdir(path.join(store, "hooks")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (hooks.some((name) => !name.endsWith(".sample"))) throw new Error("workspace_git_hooks_require_inspection");
}

async function validateGitFiles(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name),
      info = await lstat(file);
    if (info.isDirectory()) await validateGitFiles(file);
    else if (!info.isFile() || info.nlink !== 1) throw new Error("workspace_git_store_invalid");
  }
}

async function validateGitConfiguration(store: string, expectedUrl?: string): Promise<void> {
  // A planted include, filter, fsmonitor or hook must never execute in the trusted application.
  const file = path.join(store, "config");
  if (!(await lstat(file)).isFile()) throw new Error("workspace_git_configuration_invalid");
  const config = await git(["config", "--file", file, "--no-includes", "--null", "--list"]);
  for (const entry of config.split("\0").filter(Boolean)) {
    const split = entry.indexOf("\n"),
      key = entry.slice(0, split),
      value = entry.slice(split + 1);
    if (split < 0) throw new Error("workspace_git_configuration_invalid");
    const tracking = /^branch\.(.+)\.(remote|merge)$/.exec(key);
    const valid =
      key === "core.repositoryformatversion"
        ? ["0", "1"].includes(value)
        : key === "core.filemode" || key === "extensions.relativeworktrees"
          ? ["true", "false"].includes(value)
          : key === "core.bare"
            ? value === "true"
            : key === "remote.origin.url"
              ? expectedUrl === undefined || value === expectedUrl
              : key === "remote.origin.fetch"
                ? value === "+refs/heads/*:refs/remotes/origin/*"
                : tracking
                  ? value === (tracking[2] === "remote" ? "origin" : `refs/heads/${tracking[1]}`)
                  : false;
    if (!valid) throw new Error("workspace_git_configuration_invalid");
  }
}

/** Check both links of a registered worktree before trusting Git commands in it. */
async function readGitPointer(file: string): Promise<string> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.nlink !== 1) throw new Error("workspace_git_binding_invalid");
  return readFile(file, "utf8");
}

async function linkedWorktreeMetadata(store: string, workspace: string): Promise<string> {
  const pointerFile = path.join(workspace, ".git");
  if ((await realpath(workspace)) !== workspace || (await realpath(store)) !== store) throw new Error("workspace_git_binding_invalid");
  const pointer = (await readGitPointer(pointerFile)).trim();
  if (!pointer.startsWith("gitdir: ")) throw new Error("workspace_git_binding_invalid");
  const directory = path.resolve(workspace, pointer.slice(8));
  if (path.dirname(directory) !== path.join(store, "worktrees") || (await realpath(directory)) !== directory) throw new Error("workspace_git_binding_invalid");
  const common = await readGitPointer(path.join(directory, "commondir"));
  const backPointer = await readGitPointer(path.join(directory, "gitdir"));
  if (path.resolve(directory, common.trim()) !== store || path.resolve(directory, backPointer.trim()) !== pointerFile) throw new Error("workspace_git_binding_invalid");
  return directory;
}

export async function readLinkedWorktreeHead(store: string, workspace: string): Promise<string> {
  return (await readGitPointer(path.join(await linkedWorktreeMetadata(store, workspace), "HEAD"))).trim();
}

/** A two-parent merge is durable Git state even after every conflict is resolved in the index. */
export async function readIssueMergeHead(store: string, workspace: string): Promise<string | null> {
  const directory = await linkedWorktreeMetadata(store, workspace);
  const head = await readGitPointer(path.join(directory, "MERGE_HEAD")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (head !== null && !/^[a-f0-9]{40}\n$/.test(head)) throw new Error("workspace_git_merge_requires_inspection");
  return head?.trim() ?? null;
}

export async function validateIssueWorktreeBinding(store: string, workspace: string, branch: string): Promise<void> {
  const head = await readLinkedWorktreeHead(store, workspace);
  if (head !== `ref: refs/heads/${branch}`) throw new Error("workspace_branch_does_not_match_issue_policy");
}

/** Resolve an exact local branch in one Git call. Probe failures to distinguish absence from damage. */
export async function readIssueBranchCommit(store: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  try {
    return await git(["-C", store, "show-ref", "--verify", "--hash", "--", ref]);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 128) throw error;
    try {
      await git(["-C", store, "show-ref", "--exists", ref]);
    } catch (probe) {
      if ((probe as { code?: unknown } | null)?.code === 2) throw new Error("working_branch_not_found", { cause: error });
      throw probe;
    }
    throw error;
  }
}

export const publishedIssueBranchFile = "issue-pilot-published.json";

export async function readIssuePublicationCommit(store: string, branch: string): Promise<string | null> {
  const marker: unknown = JSON.parse(await readFile(path.join(store, publishedIssueBranchFile), "utf8"));
  if (
    !marker ||
    typeof marker !== "object" ||
    !("branch" in marker) ||
    marker.branch !== branch ||
    !("commit" in marker) ||
    (marker.commit !== null && (typeof marker.commit !== "string" || !/^[a-f0-9]{40}$/.test(marker.commit)))
  )
    throw new Error("workspace_git_publication_invalid");
  return marker.commit;
}

/**
 * Import objects, then compare-and-swap only the branch this store was created for.
 * Callers that already validated this store in the same operation pass `storeValidated`.
 */
export async function publishIssueBranch(sharedStore: string, privateStore: string, branch: string, storeValidated = false): Promise<string> {
  if (!storeValidated) await validateIssueGitStore(privateStore);
  const markerFile = path.join(privateStore, publishedIssueBranchFile);
  const published = await readIssuePublicationCommit(privateStore, branch);
  const commit = await readIssueBranchCommit(privateStore, branch);
  const current = await readIssueBranchCommit(sharedStore, branch).catch((error: unknown) => {
    if (error instanceof Error && error.message === "working_branch_not_found") return null;
    throw error;
  });
  if (current !== published && current !== commit) throw new Error("working_branch_changed_outside_issue");
  if (current !== commit) {
    await git(["-C", sharedStore, "fetch", "--no-tags", privateStore, `refs/heads/${branch}`]);
    await git(["-C", sharedStore, "update-ref", `refs/heads/${branch}`, commit, current ?? "0".repeat(40)]);
  }
  if (published !== commit || ((await lstat(markerFile)).mode & 0o7777) !== 0o600) await writeAtomicGitFile(markerFile, JSON.stringify({ branch, commit }) + "\n");
  return commit;
}

/** Create a new branch directly in its private store. No shared branch or worktree is created. */
export async function createPrivateIssueBranch(sharedStore: string, privateStore: string, branch: string, base: string): Promise<void> {
  const temporary = await privateStoreStagingPath(privateStore);
  try {
    await git(["init", "--bare", "--object-format=sha1", `--initial-branch=${branch}`, temporary]);
    await writeFile(path.join(temporary, "objects/info/alternates"), `${path.relative(path.join(temporary, "objects"), path.join(sharedStore, "objects"))}\n`);
    const origin = await git(["-C", sharedStore, "remote", "get-url", "origin"]);
    await git(["-C", temporary, "remote", "add", "origin", origin]);
    await git(["-C", temporary, "update-ref", `refs/heads/${branch}`, base]);
    await writeFile(path.join(temporary, publishedIssueBranchFile), JSON.stringify({ branch, commit: null }) + "\n", { mode: 0o600 });
    await git(["-C", temporary, "fetch", "--no-tags", sharedStore, "+refs/remotes/origin/*:refs/remotes/origin/*"]);
    await rename(temporary, privateStore);
  } catch (error) {
    try {
      await rm(temporary, { recursive: true, force: true });
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "workspace_git_creation_rollback_failed");
    }
    throw error;
  }
}

async function privateStoreStagingPath(privateStore: string): Promise<string> {
  try {
    await lstat(privateStore);
    throw new Error("workspace_git_store_already_exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(privateStore), { recursive: true, mode: 0o700 });
  if ((await realpath(path.dirname(privateStore))) !== path.dirname(privateStore)) throw new Error("workspace_git_store_invalid");
  return `${privateStore}.preparing-${randomUUID()}`;
}

/**
 * Merge in an Issue's private store without touching a ref, index or worktree; null when the sides conflict. With
 * an explicit base the sides may be trees, which lets a revert apply several inverse changes in turn.
 */
export async function mergeIssueTrees(store: string, ours: string, theirs: string, base?: string): Promise<string | null> {
  try {
    return (await git(["-C", store, "merge-tree", "--write-tree", "--no-messages", ...(base ? [`--merge-base=${base}`] : []), ours, theirs])).split("\n")[0]!;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return null;
    throw error;
  }
}

/** Write a commit object in an Issue's private store; no ref moves, so publishing it is a separate step. */
export async function commitIssueTree(store: string, tree: string, parent: string, paragraphs: readonly string[], identity: { name: string; email: string }): Promise<string> {
  const environment = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  return (await runGit(["-C", store, "commit-tree", "--no-gpg-sign", tree, "-p", parent, ...paragraphs.flatMap((paragraph) => ["-m", paragraph])], { environment })).trim();
}

/** Commits reachable from `tip` but from none of `exclude`; `noMerges` leaves out two-parent merges. */
export async function countIssueCommits(store: string, tip: string, exclude: readonly string[], { noMerges = false } = {}): Promise<number> {
  return Number(await git(["-C", store, "rev-list", "--count", ...(noMerges ? ["--no-merges"] : []), tip, "--not", ...exclude, "--"]));
}

/** The tree a commit or tree names. */
export async function readIssueTree(store: string, revision: string): Promise<string> {
  return git(["-C", store, "rev-parse", "--verify", "--end-of-options", `${revision}^{tree}`]);
}

export async function isIssueAncestor(store: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(["-C", store, "merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return false;
    throw error;
  }
}

/** Git's best common ancestor, or null for unrelated histories. */
export async function issueMergeBase(store: string, left: string, right: string): Promise<string | null> {
  try {
    return await git(["-C", store, "merge-base", left, right]);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return null;
    throw error;
  }
}

/**
 * Where a version child's own change starts. Updating from the version branch (workspace sync with source "version")
 * fetches it into `refs/remotes/origin/<versionBranch>` and merges it, so a diff from the recorded baseline would
 * also show the siblings' merged work. While that local ref exists and the recorded baseline is an ancestor of its
 * merge base with `tip`, the merge base is the start; otherwise the recorded baseline. Reads local refs only.
 */
export async function issueComparisonBase(root: string, tip: string, recordedBase: string, versionBranch: string | null): Promise<{ base: string; versionBranch: string | null }> {
  const recorded = { base: recordedBase, versionBranch: null };
  if (!versionBranch) return recorded;
  let versionTip: string;
  try {
    versionTip = await git(["-C", root, "rev-parse", "--verify", "--quiet", "--end-of-options", `refs/remotes/origin/${versionBranch}^{commit}`]);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 1) return recorded;
    throw error;
  }
  const base = await issueMergeBase(root, tip, versionTip);
  if (!base || base === recordedBase || !(await isIssueAncestor(root, recordedBase, base))) return recorded;
  return { base, versionBranch };
}
