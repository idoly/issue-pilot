import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, opendir, readdir, readFile, readlink, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { normalizeIssueKey } from "../domain/contracts.ts";
import { executeLocalCommand } from "../process.ts";
import { KeyedSerialQueue } from "../serial.ts";
import { indexGitlinkChanges, runGit, trustedGitArgs, trustedGitEnvironment } from "./git-command.ts";
import { createPrivateIssueBranch, publishIssueBranch, readIssueBranchCommit, readIssueMergeHead, readLinkedWorktreeHead, validateIssueGitStore, validateIssueWorktreeBinding } from "./issue-git.ts";
import { assertIssueRoot, issueRoot, listSharedCheckouts, pathExists, repositoriesRoot, sharedCheckoutsRoot, workspacesRoot } from "./state.ts";

/** Development branches are named after the Issue key: hotfix-<key> or feature-<key>. */
export type WorktreeMode = "hotfix" | "feature";

export function issueBranchPrefix(mode: WorktreeMode): string {
  return `${mode}-`;
}

export interface PrepareWorktreeInput {
  issueKey: string;
  workspaceName: string;
  url: string;
  baseBranch: string;
  mode: WorktreeMode;
  workingBranch?: string;
  existingWorkspacePath?: string;
  existingBaseCommit?: string;
  expectedWorkingCommit?: string;
}

export interface PrepareSharedCheckoutInput {
  url: string;
  baseBranch: string;
}

export interface PreparedWorktree {
  cachePath: string;
  workspacePath: string;
  baseBranch: string;
  workingBranch: string | null;
  baseCommit: string;
}

/** Ownership collected while preparing, used only if the batch is rolled back. */
interface PreparedWorktreeAttempt {
  prepared: PreparedWorktree;
  createdPrivateStore: boolean;
  createdWorktree: boolean;
  repositoryKey: string;
  /** Release capture applied to the created worktree; its files are still held by the capture ref. */
  restoredCapture?: string;
}

export interface RestoreWorktreeInput {
  issueKey: string;
  workspaceName: string;
  url: string;
  mode: WorktreeMode;
  workingBranch: string;
  expectedCommit: string;
  workspacePath: string;
}

export interface PrepareWorktreeBatchInput<T> {
  worktrees: PrepareWorktreeInput[];
  finalize: (prepared: PreparedWorktree[]) => Promise<T>;
}

export interface RemoveWorktreeBatchInput {
  issueKey: string;
  mode: WorktreeMode;
  /** Release: capture uncommitted, untracked and ignored files under uncommittedCaptureRef instead of refusing them. */
  preserveUncommitted?: boolean;
  worktrees: Array<Omit<RestoreWorktreeInput, "issueKey" | "mode" | "expectedCommit">>;
  finalize?: () => Promise<void>;
}

export class WorktreeRemovalFailure extends Error {
  readonly commit: string;

  constructor(commit: string, cause: unknown) {
    super("worktree_remove_failed", { cause });
    this.commit = commit;
  }
}

export class WorktreeRollbackFailure extends Error {
  constructor(cause: unknown) {
    super("worktree_rollback_failed", { cause });
  }
}

function safePathSegment(value: string): string {
  const safe = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!safe || safe === "." || safe === "..") throw new Error("invalid_workspace_segment");
  return safe;
}

function repositoryBasename(url: string): string {
  const withoutQuery = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const name = withoutQuery.slice(Math.max(withoutQuery.lastIndexOf("/"), withoutQuery.lastIndexOf(":")) + 1).replace(/\.git$/i, "");
  return safePathSegment(name);
}

function repositoryHash(url: string, length: number): string {
  return createHash("sha256").update(url).digest("hex").slice(0, length);
}

export function repositoryWorkspaceNames(urls: string[], existingNames: ReadonlyMap<string, string> = new Map()): Map<string, string> {
  const names = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const existingName of existingNames.values()) {
    if (safePathSegment(existingName) !== existingName || usedNames.has(existingName)) throw new Error("repository_workspace_name_conflict");
    usedNames.add(existingName);
  }
  for (const url of urls) {
    const existingName = existingNames.get(url);
    if (existingName) names.set(url, existingName);
  }
  const unassigned = urls.filter((url) => !names.has(url));
  const bases = unassigned.map((url) => repositoryBasename(url));
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);
  for (const [index, url] of unassigned.entries()) {
    const base = bases[index]!;
    let name = counts.get(base) === 1 && !usedNames.has(base) ? base : `${base}-${repositoryHash(url, 8)}`;
    if (usedNames.has(name)) name = `${base}-${repositoryHash(url, 20)}`;
    if (usedNames.has(name)) throw new Error("repository_workspace_name_conflict");
    names.set(url, name);
    usedNames.add(name);
  }
  return names;
}

export function repositoryStorePath(stateRoot: string, url: string): string {
  return resolve(repositoriesRoot(stateRoot), repositoryHash(url, 20));
}

export function issueRepositoryStorePath(stateRoot: string, issueKey: string, url: string): string {
  return resolve(issueRoot(stateRoot, normalizeIssueKey(issueKey)), ".issue-git", repositoryHash(url, 20));
}

/** An Issue's validated private store; `readOnly` callers run only read-only Git there (see validateIssueGitStore). */
export async function developmentRepositoryStorePath(stateRoot: string, issueKey: string, url: string, options: { readOnly?: boolean } = {}): Promise<string> {
  const isolated = issueRepositoryStorePath(stateRoot, issueKey, url);
  await lstat(isolated).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("workspace_git_store_missing", { cause: error });
    throw error;
  });
  await validateIssueGitStore(isolated, url, options);
  return isolated;
}

export function issueRepositoryWorkspaceNames(repositories: Array<{ url: string; localPath: string | null; workspaceName: string | null }>): Map<string, string> {
  const existingNames = new Map<string, string>();
  for (const repository of repositories) {
    const localName = repository.localPath ? basename(repository.localPath) : undefined;
    if (repository.workspaceName && localName && repository.workspaceName !== localName) throw new Error("workspace_path_does_not_match_repository");
    const name = repository.workspaceName ?? localName;
    if (name) existingNames.set(repository.url, name);
  }
  return repositoryWorkspaceNames(
    repositories.map((repository) => repository.url),
    existingNames,
  );
}

/** New Git directories may be absent, but never create through a redirected ancestor. */
export async function managedGitDirectoryExists(directory: string): Promise<boolean> {
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) {
    await managedGitDirectoryExists(dirname(directory));
    return false;
  }
  if (!info.isDirectory() || (await realpath(directory)) !== directory) throw new Error("shared_git_path_invalid");
  return true;
}

const repositoryQueue = new KeyedSerialQueue();

const checkoutUsers = new Map<string, number>();
const checkoutLease = new AsyncLocalStorage<SharedCheckoutLease>();
const checkoutUseTime = new Map<string, number>();

/** Keep materialized paths available through the owning request or Agent session. */
export class SharedCheckoutLease {
  private readonly paths = new Set<string>();
  private closed = false;

  run<T>(operation: () => Promise<T>): Promise<T> {
    return checkoutLease.run(this, operation);
  }

  pin(path: string): void {
    if (this.closed) throw new Error("shared_checkout_lease_closed");
    if (this.paths.has(path)) return;
    this.paths.add(path);
    checkoutUsers.set(path, (checkoutUsers.get(path) ?? 0) + 1);
  }

  close(): void {
    this.closed = true;
    for (const path of this.paths) {
      const remaining = checkoutUsers.get(path)! - 1;
      if (remaining) checkoutUsers.set(path, remaining);
      else checkoutUsers.delete(path);
    }
    this.paths.clear();
  }
}

export async function withSharedCheckout<T>(operation: () => Promise<T>): Promise<T> {
  const lease = new SharedCheckoutLease();
  try {
    return await lease.run(operation);
  } finally {
    lease.close();
  }
}

/** Trailers that record a version merge (Issue and source tip) or revert (Issue and reverted commits) in a squash commit. */
export const versionTrailers = { issue: "Issue-Pilot-Issue", source: "Issue-Pilot-Source", reverts: "Issue-Pilot-Reverts" } as const;

export interface VersionBranchCommit {
  commit: string;
  issue: string[];
  source: string[];
  reverts: string[];
}

export const retainedSnapshotRef = (commit: string) => `refs/issue-pilot/snapshots/${commit}`;
/** Working-tree state captured at release: first parent HEAD, second parent the staged tree, own tree every file. */
export const uncommittedCaptureRef = (branch: string) => `refs/issue-pilot/uncommitted/${branch}`;
const captureIdentity = { GIT_AUTHOR_NAME: "Issue Pilot", GIT_AUTHOR_EMAIL: "issue-pilot@localhost", GIT_COMMITTER_NAME: "Issue Pilot", GIT_COMMITTER_EMAIL: "issue-pilot@localhost" };

/** Snapshots share file inodes, so every file is read-only; linked files (more than one name) already are. */
async function sealSnapshotFiles(directory: string, root = directory): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const selected = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (directory !== root || entry.name !== ".git") await sealSnapshotFiles(selected, root);
      continue;
    }
    if (!entry.isFile()) continue;
    const metadata = await lstat(selected);
    if (metadata.nlink === 1) await chmod(selected, metadata.mode & 0o100 ? 0o555 : 0o444);
  }
}

/**
 * Offline audit: a snapshot must hold exactly its commit's paths and modes, and Git must hash every file back
 * to its blob. Git applies the same attribute conversions (such as eol=crlf) as checkout, and rereads content
 * that a stat-based status would skip.
 */
async function assertCheckoutMatchesObjects(checkout: string, tree: string): Promise<void> {
  const expected = new Map<string, { mode: string; object: string }>();
  for (const record of tree.split("\0").filter(Boolean)) {
    const match = /^(040000|100644|100755|120000|160000) (?:blob|tree|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("shared_checkout_not_reproducible");
    expected.set(match[3]!, { mode: match[1]!, object: match[2]! });
  }
  const files: Array<{ path: string; object: string }> = [];
  async function verify(directory: string, prefix: string): Promise<void> {
    for (const name of await readdir(directory)) {
      if (!prefix && name === ".git") continue;
      const key = prefix + name;
      const entry = expected.get(key);
      if (!entry) throw new Error("shared_checkout_not_reproducible");
      expected.delete(key);
      const file = resolve(directory, name);
      const metadata = await lstat(file);
      if (entry.mode === "040000" && metadata.isDirectory()) await verify(file, key + "/");
      // Checkout writes a gitlink as an empty directory and never enters it.
      else if (entry.mode === "160000" && metadata.isDirectory()) {
        if ((await readdir(file)).length) throw new Error("shared_checkout_not_reproducible");
      } else if (entry.mode === "120000" && metadata.isSymbolicLink()) {
        const bytes = await readlink(file, { encoding: "buffer" });
        if (createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== entry.object) throw new Error("shared_checkout_not_reproducible");
      } else if (metadata.isFile() && (entry.mode === "100755" ? Boolean(metadata.mode & 0o100) : entry.mode === "100644" && !(metadata.mode & 0o111))) files.push({ path: key, object: entry.object });
      else throw new Error("shared_checkout_not_reproducible");
    }
  }
  await verify(checkout, "");
  if (expected.size) throw new Error("shared_checkout_not_reproducible");
  if (!files.length) return;
  // hash-object reads one path per line, so a path containing a newline cannot be audited this way.
  if (files.some(({ path }) => path.includes("\n"))) throw new Error("shared_checkout_not_reproducible");
  const result = await executeLocalCommand("git", trustedGitArgs(["-C", checkout, "hash-object", "--stdin-paths"]), {
    input: Buffer.from(files.map(({ path }) => `${path}\n`).join("")),
    timeout: issuePilotConfig.limits.process.gitOperationMs,
    maxOutputBytes: null,
    environment: trustedGitEnvironment(),
  });
  if (result.killed || result.code !== 0) throw new Error("shared_checkout_not_reproducible", { cause: new Error(result.stderr) });
  const objects = result.stdout.split("\n").filter(Boolean);
  if (objects.length !== files.length || files.some(({ object }, index) => objects[index] !== object)) throw new Error("shared_checkout_not_reproducible");
}

export class WorktreeManager {
  private readonly gitEnvironment = new AsyncLocalStorage<Record<string, string>>();
  /** The current round's abort signal; preparation passes it once instead of every internal call. */
  private readonly gitSignal = new AsyncLocalStorage<AbortSignal | undefined>();

  /** Explicit offline audit. Normal reads validate only the selected checkout. */
  static async assertSharedState(stateRoot: string): Promise<void> {
    const manager = new WorktreeManager(stateRoot);
    for (const { checkout, commit, commonDirectory } of await listSharedCheckouts(manager.stateRoot)) {
      try {
        await manager.assertSharedCheckout(checkout, commit, commonDirectory);
        await assertCheckoutMatchesObjects(checkout, await manager.git(["--no-lazy-fetch", "--no-replace-objects", "-C", commonDirectory, "ls-tree", "-rtz", commit]));
      } catch (error) {
        throw new Error(`shared_checkout_changed:${relative(manager.stateRoot, checkout)}`, { cause: error });
      }
    }
  }

  withGitEnvironment<T>(env: Record<string, string>, operation: () => Promise<T>): Promise<T> {
    return this.gitEnvironment.run(env, operation);
  }

  /** Run preparation under a round's abort signal; pass undefined for rollback, which must finish. */
  withSignal<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    return this.gitSignal.run(signal, operation);
  }
  private readonly stateRoot: string;
  private readonly repositoriesRoot: string;
  private readonly sharedCheckoutsRoot: string;
  private readonly workspacesRoot: string;

  constructor(stateRoot: string) {
    this.stateRoot = resolve(stateRoot);
    this.repositoriesRoot = repositoriesRoot(this.stateRoot);
    this.sharedCheckoutsRoot = sharedCheckoutsRoot(this.stateRoot);
    this.workspacesRoot = workspacesRoot(this.stateRoot);
  }

  async assertClean(url: string, workspacePath: string, expectedBranch: string): Promise<void> {
    await this.inspect(url, workspacePath, expectedBranch, false);
  }

  /** Release refuses only state a capture cannot represent (merges, hidden index flags, nested repositories). */
  async assertReleasable(url: string, workspacePath: string, expectedBranch: string): Promise<void> {
    await this.inspect(url, workspacePath, expectedBranch, true);
  }

  private async inspect(url: string, workspacePath: string, expectedBranch: string, preserveUncommitted: boolean): Promise<void> {
    const resolvedWorkspace = this.validatedWorkspacePath(workspacePath);
    const repositoryKey = repositoryHash(url, 20);
    await this.serialized(repositoryKey, async () => {
      const store = await developmentRepositoryStorePath(this.stateRoot, basename(dirname(resolvedWorkspace)), url);
      if ((await this.inspectWorktreeLocked(resolvedWorkspace, store, expectedBranch)) && !preserveUncommitted) throw new Error("workspace_has_changes");
    });
  }

  /** Release publishes the recorded branch only; the current checkout branch is never trusted as a substitute. */
  async remove(url: string, workspacePath: string, expectedBranch: string, preserveUncommitted = false): Promise<string> {
    const resolvedWorkspace = this.validatedWorkspacePath(workspacePath);
    const repositoryKey = repositoryHash(url, 20);
    return this.serialized(repositoryKey, async () => {
      const issueKey = basename(dirname(resolvedWorkspace));
      const cachePath = await developmentRepositoryStorePath(this.stateRoot, issueKey, url);
      const changed = await this.inspectWorktreeLocked(resolvedWorkspace, cachePath, expectedBranch);
      if (changed && !preserveUncommitted) throw new Error("workspace_has_changes");
      // The capture ref always describes this removal, so restoring the worktree never revives an older capture.
      // The worktree stays untouched until the capture is recorded.
      await this.git([
        "-C",
        cachePath,
        "update-ref",
        ...(changed ? [uncommittedCaptureRef(expectedBranch), await this.captureUncommittedLocked(resolvedWorkspace, cachePath)] : ["-d", uncommittedCaptureRef(expectedBranch)]),
      ]);
      const commit = (await this.git(["-C", resolvedWorkspace, "rev-parse", "HEAD"])).trim();
      const shared = resolve(this.repositoriesRoot, repositoryKey);
      const published = await publishIssueBranch(shared, cachePath, expectedBranch, true);
      if (published !== commit) throw new Error("working_branch_changed_during_release");
      await this.retainSnapshotCommit(shared, commit);
      try {
        await this.git(["-C", cachePath, "worktree", "remove", ...(changed ? ["--force"] : []), resolvedWorkspace]);
      } catch (error) {
        if (await pathExists(resolvedWorkspace)) throw error;
        try {
          await this.git(["-C", cachePath, "worktree", "prune", "--expire", "now"]);
        } catch (pruneError) {
          throw new WorktreeRemovalFailure(commit, new AggregateError([error, pruneError], "worktree_remove_failed"));
        }
      }
      return commit;
    });
  }

  /** Refuse state that neither a clean removal nor a release capture can represent; report whether ordinary changes exist. */
  private async inspectWorktreeLocked(resolvedWorkspace: string, store: string, expectedBranch: string): Promise<boolean> {
    if (!(await pathExists(resolvedWorkspace))) throw new Error("workspace_repository_missing");
    await readLinkedWorktreeHead(store, resolvedWorkspace).catch((error: unknown) => {
      throw new Error("workspace_git_binding_invalid", { cause: error });
    });
    if (await readIssueMergeHead(store, resolvedWorkspace)) throw new Error("workspace_has_changes");
    const inspect = async (args: string[]): Promise<string> => {
      try {
        return await this.git(args);
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
        const diagnostic = typeof failure?.stderr === "string" ? failure.stderr : "";
        const reason = /gitfile does not point to a valid repository|not a git repository|invalid gitfile format/i.test(diagnostic)
          ? "workspace_git_binding_invalid"
          : failure?.code === "ENOENT"
            ? "workspace_git_unavailable"
            : "workspace_git_inspection_failed";
        throw new Error(reason, { cause: error });
      }
    };
    // Read branch and dirtiness in one Git snapshot rather than spawning twice.
    const status = await inspect(["--no-optional-locks", "-C", resolvedWorkspace, "status", "--porcelain=v2", "--branch", "--ignored=matching", "--ignore-submodules=all"]);
    const lines = status.split("\n").filter(Boolean);
    const head = lines.find((line) => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
    // A historical branch can literally be named like porcelain's detached marker.
    const branch = head === "(detached)" && expectedBranch === head ? (await inspect(["-C", resolvedWorkspace, "branch", "--show-current"])).trim() : head;
    if (branch !== expectedBranch) throw new Error("workspace_branch_does_not_match_issue_policy");
    const changed = lines.some((line) => !line.startsWith("# "));
    // Status never inspects submodules, so staged gitlink changes are checked against HEAD separately.
    const gitlinks = await indexGitlinkChanges(resolvedWorkspace, { environment: { ...process.env, ...this.gitEnvironment.getStore() } as Record<string, string> }).catch((error: unknown) => {
      throw new Error("workspace_git_inspection_failed", { cause: error });
    });
    if (gitlinks.length) throw new Error("workspace_has_changes");

    // Git status and worktree remove both honor flags that can hide local file changes.
    // ls-files -v marks skip-worktree with S and assume-unchanged entries with lowercase tags.
    let pending = "";
    let hiddenChangesPossible = false;
    const modulePaths: string[] = [];
    try {
      const result = await executeLocalCommand("git", trustedGitArgs(["-C", resolvedWorkspace, "ls-files", "-v", "--stage", "-z"]), {
        timeout: issuePilotConfig.limits.process.gitOperationMs,
        environment: trustedGitEnvironment({ ...process.env, ...this.gitEnvironment.getStore() }),
        ...(this.gitSignal.getStore() ? { signal: this.gitSignal.getStore()! } : {}),
        maxOutputBytes: null,
        strictStdoutUtf8: true,
        onStdout: (chunk) => {
          const entries = (pending + chunk).split("\0");
          pending = entries.pop()!;
          for (const entry of entries) {
            hiddenChangesPossible ||= /^[a-zS]/.test(entry);
            if (entry.startsWith(" 160000 ", 1)) modulePaths.push(entry.slice(entry.indexOf("\t") + 1));
          }
        },
      });
      if (result.code !== 0 || result.killed || pending) throw new Error(result.stderr || "git_index_listing_incomplete");
      // Git deliberately ignores submodule contents. Only missing or empty real directories are disposable.
      for (const modulePath of modulePaths) {
        this.gitSignal.getStore()?.throwIfAborted();
        const directory = resolve(resolvedWorkspace, modulePath);
        if (!directory.startsWith(resolvedWorkspace + sep)) throw new Error("invalid_gitlink_path");
        if (!(await managedGitDirectoryExists(directory))) continue;
        await using handle = await opendir(directory);
        if (await handle.read()) {
          hiddenChangesPossible = true;
          break;
        }
      }
    } catch (error) {
      throw new Error("workspace_git_inspection_failed", { cause: error });
    }
    if (hiddenChangesPossible) throw new Error("workspace_has_changes");
    return changed;
  }

  /** Record every file of the worktree and its staged tree as a commit, without touching the worktree or its index. */
  private async captureUncommittedLocked(workspace: string, store: string): Promise<string> {
    const { head, staged, tree } = await this.worktreeTreesLocked(workspace);
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-C", workspace];
    const stagedCommit = (await this.gitWith(captureIdentity, [...local, "commit-tree", staged, "-p", head, "-m", "issue-pilot: staged changes at release"])).trim();
    const capture = (await this.gitWith(captureIdentity, [...local, "commit-tree", tree, "-p", head, "-p", stagedCommit, "-m", "issue-pilot: uncommitted changes at release"])).trim();
    // Ignored dependency trees can add many loose objects; pack them, leaving objects the shared store already has.
    await this.git(["-C", store, "repack", "-d", "-l", "-q"]);
    return capture;
  }

  /** HEAD, the staged tree and a tree of every file in the worktree (tracked, untracked and ignored). */
  private async worktreeTreesLocked(workspace: string): Promise<{ head: string; staged: string; tree: string }> {
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-C", workspace];
    const control = resolve(this.stateRoot, "control");
    if (!(await managedGitDirectoryExists(control))) await mkdir(control, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(resolve(control, "worktree-capture-"));
    try {
      const index = { GIT_INDEX_FILE: resolve(directory, "index") };
      const head = (await this.git([...local, "rev-parse", "--verify", "HEAD^{commit}"])).trim();
      // Unmerged entries cannot be written as a tree; such a worktree needs inspection, not release.
      const staged = (
        await this.git([...local, "write-tree"]).catch((error: unknown) => {
          throw new Error("workspace_has_changes", { cause: error });
        })
      ).trim();
      await this.gitWith(index, [...local, "read-tree", "HEAD"]);
      await this.gitWith(index, [...local, "add", "--all", "--force", "--", "."]).catch((error: unknown) => {
        throw new Error("workspace_git_inspection_failed", { cause: error });
      });
      // A nested repository would be recorded as a gitlink without its files and then lost with the worktree.
      const gitlinks = await indexGitlinkChanges(workspace, { environment: { ...process.env, ...this.gitEnvironment.getStore(), ...index } as Record<string, string> }).catch((error: unknown) => {
        throw new Error("workspace_git_inspection_failed", { cause: error });
      });
      if (gitlinks.length) throw new Error("workspace_has_changes");
      return { head, staged, tree: (await this.gitWith(index, [...local, "write-tree"])).trim() };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async matchesCaptureLocked(workspace: string, capture: string): Promise<boolean> {
    const current = await this.worktreeTreesLocked(workspace);
    const [head, staged, tree] = (await this.git(["-C", workspace, "rev-parse", `${capture}^1`, `${capture}^2^{tree}`, `${capture}^{tree}`])).trim().split("\n");
    return current.head === head && current.staged === staged && current.tree === tree;
  }

  /** A fresh worktree of a released branch gets back the files and staged state captured at its release. */
  private async restoreUncommittedLocked(workspace: string, store: string, branch: string): Promise<string | undefined> {
    const capture = (await this.git(["-C", store, "for-each-ref", "--format=%(objectname)", uncommittedCaptureRef(branch)])).trim();
    if (!capture) return undefined;
    const [parent, head, staged] = (await this.git(["-C", workspace, "rev-parse", `${capture}^1`, "HEAD", `${capture}^2^{tree}`])).trim().split("\n");
    if (parent !== head) throw new Error("workspace_uncommitted_capture_mismatch");
    await this.git(["-C", workspace, "read-tree", "--reset", "-u", capture]);
    await this.git(["-C", workspace, "read-tree", "--reset", staged!]);
    return capture;
  }

  private validatedWorkspacePath(workspacePath: string): string {
    const resolvedWorkspace = resolve(workspacePath);
    const relativePath = relative(this.workspacesRoot, resolvedWorkspace);
    if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath) || relativePath.split(sep).length !== 2) throw new Error("workspace_path_outside_workspaces_root");
    return resolvedWorkspace;
  }

  async prepare(input: PrepareWorktreeInput): Promise<PreparedWorktree> {
    return (await this.prepareAttempt(input)).prepared;
  }

  private async prepareAttempt(input: PrepareWorktreeInput): Promise<PreparedWorktreeAttempt> {
    const issueKey = normalizeIssueKey(input.issueKey);
    this.validateRepositoryInput(input);
    const repositoryKey = repositoryHash(input.url, 20);
    return this.serialized(repositoryKey, () => this.prepareLocked(input, issueKey, repositoryKey));
  }

  async restoreLocal(input: RestoreWorktreeInput): Promise<void> {
    const issueKey = normalizeIssueKey(input.issueKey);
    if (input.url.startsWith("-")) throw new Error("invalid_repository_configuration");
    const repositoryKey = repositoryHash(input.url, 20);
    return this.serialized(repositoryKey, () => this.restoreLocalLocked(input, issueKey));
  }

  async prepareBatch<T>(input: PrepareWorktreeBatchInput<T>): Promise<T> {
    const created: PreparedWorktreeAttempt[] = [];
    const prepared: PreparedWorktree[] = [];
    try {
      for (const worktree of input.worktrees) {
        const attempt = await this.prepareAttempt(worktree);
        if (attempt.createdWorktree) created.push(attempt);
        prepared.push(attempt.prepared);
      }
      this.gitSignal.getStore()?.throwIfAborted();
      return await input.finalize(prepared);
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const createdWorktree of created.reverse()) {
        try {
          // Rollback completes even when the round that created these worktrees was cancelled.
          await this.withSignal(undefined, () => this.serialized(createdWorktree.repositoryKey, () => this.discardPrepared(createdWorktree)));
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) throw new WorktreeRollbackFailure(new AggregateError([error, ...rollbackErrors], "worktree_rollback_failed"));
      throw error;
    }
  }

  /**
   * Remove only the worktree, branch and private store created by an unrecorded attempt.
   * Publishing here would make a failed preparation look like a completed one.
   */
  private async discardPrepared(attempt: PreparedWorktreeAttempt): Promise<void> {
    const { prepared, createdPrivateStore } = attempt;
    const { cachePath, workspacePath, workingBranch } = prepared;
    if (createdPrivateStore && (await readIssueBranchCommit(cachePath, workingBranch!)) !== prepared.baseCommit) throw new Error("working_branch_changed_outside_issue");
    if (await this.worktreeEntryExists(workspacePath)) {
      const changed = await this.inspectWorktreeLocked(workspacePath, cachePath, workingBranch!);
      // Restored files may be discarded only while they are still exactly the capture that holds them.
      if (changed && !(attempt.restoredCapture && (await this.matchesCaptureLocked(workspacePath, attempt.restoredCapture)))) throw new Error("workspace_has_changes");
      await this.git(["-C", cachePath, "worktree", "remove", ...(changed ? ["--force"] : []), workspacePath]);
    }
    if (createdPrivateStore) {
      await rm(cachePath, { recursive: true });
      await rmdir(dirname(cachePath)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY") throw error;
      });
    }
  }

  private async worktreeEntryExists(workspacePath: string): Promise<boolean> {
    try {
      await lstat(workspacePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async removeBatch(input: RemoveWorktreeBatchInput): Promise<void> {
    const preserveUncommitted = input.preserveUncommitted ?? false;
    await Promise.all(input.worktrees.map((worktree) => this.inspect(worktree.url, worktree.workspacePath, worktree.workingBranch, preserveUncommitted)));
    const removed: Array<{ worktree: RemoveWorktreeBatchInput["worktrees"][number]; commit: string }> = [];
    try {
      for (const worktree of input.worktrees) {
        try {
          const commit = await this.remove(worktree.url, worktree.workspacePath, worktree.workingBranch, preserveUncommitted);
          removed.push({ worktree, commit });
        } catch (error) {
          if (error instanceof WorktreeRemovalFailure) removed.push({ worktree, commit: error.commit });
          throw error;
        }
      }
      this.gitSignal.getStore()?.throwIfAborted();
      await input.finalize?.();
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const { worktree, commit } of removed.reverse()) {
        try {
          await this.withSignal(undefined, () => this.restoreLocal({ issueKey: input.issueKey, mode: input.mode, expectedCommit: commit, ...worktree }));
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) throw new WorktreeRollbackFailure(new AggregateError([error, ...rollbackErrors], "worktree_rollback_failed"));
      throw error;
    }
  }

  async prepareShared(input: PrepareSharedCheckoutInput): Promise<PreparedWorktree> {
    this.validateRepositoryInput(input);
    const repositoryKey = repositoryHash(input.url, 20);
    return this.serialized(repositoryKey, () => this.prepareSharedLocked(input, repositoryKey));
  }

  /** A cold snapshot must still be reachable from a local reference. */
  async assertSnapshotCommit(url: string, commit: string, publishedBranch?: string): Promise<void> {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("shared_checkout_changed");
    const store = repositoryStorePath(this.stateRoot, url);
    const ref = retainedSnapshotRef(commit);
    try {
      const retained = (await this.git(["-C", store, "show-ref", "--verify", "--hash", "--", ref])).trim();
      if (retained === commit) return;
    } catch (error) {
      if (!publishedBranch || Number((error as NodeJS.ErrnoException).code) !== 128) throw error;
      const absent = await this.git(["-C", store, "show-ref", "--exists", ref]).then(
        () => false,
        (probe: NodeJS.ErrnoException) => {
          if (Number(probe.code) !== 2) throw probe;
          return true;
        },
      );
      // An older release could finish before recording a retained ref. The mirror can prove
      // local reachability only for the tip already verified in the private store.
      if (absent && (await readIssueBranchCommit(store, publishedBranch)) === commit) return;
    }
    throw new Error("shared_checkout_changed");
  }

  /** Materialize only an exact checkout recorded or evicted by this owner. */
  async openSharedCheckout(url: string, commit: string, publishedBranch?: string): Promise<string> {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("shared_checkout_changed");
    const repositoryKey = repositoryHash(url, 20);
    const store = resolve(this.repositoriesRoot, repositoryKey);
    return this.serialized(repositoryKey, async () => {
      const checkout = this.sharedCheckoutPath(repositoryKey, commit);
      if (!(await managedGitDirectoryExists(store))) throw new Error("repository_cache_not_found");
      if (!(await managedGitDirectoryExists(checkout))) await this.assertSnapshotCommit(url, commit, publishedBranch);
      return this.prepareCommitCheckout(store, repositoryKey, commit);
    });
  }

  /** Remove an idle snapshot. It holds no unique data: its retained ref lets the same commit be materialized again. */
  async evictSharedCheckout({ checkout, commit, commonDirectory }: Awaited<ReturnType<typeof listSharedCheckouts>>[number]): Promise<boolean> {
    const repositoryKey = basename(commonDirectory);
    if (
      !/^[a-f0-9]{20}$/.test(repositoryKey) ||
      !/^[a-f0-9]{40}$/.test(commit) ||
      resolve(this.repositoriesRoot, repositoryKey) !== commonDirectory ||
      resolve(this.sharedCheckoutsRoot, repositoryKey, commit) !== checkout
    )
      throw new Error("shared_checkout_changed");
    return this.serialized(repositoryKey, async () => {
      if (checkoutUsers.has(checkout) || !(await managedGitDirectoryExists(checkout))) return false;
      if (!(await managedGitDirectoryExists(commonDirectory))) throw new Error("repository_cache_not_found");
      await this.assertSharedCheckout(checkout, commit, commonDirectory);
      // Detach the public cache path before deleting files. A failed cleanup must not expose a half-removed checkout.
      const control = resolve(this.stateRoot, "control");
      if (!(await managedGitDirectoryExists(control))) await mkdir(control, { recursive: true, mode: 0o700 });
      if (!(await managedGitDirectoryExists(control))) throw new Error("shared_checkout_changed");
      const quarantine = await mkdtemp(resolve(control, "shared-checkout-eviction-"));
      const retired = resolve(quarantine, "checkout");
      try {
        await rename(checkout, retired);
      } catch (error) {
        await rmdir(quarantine).catch((cleanup: unknown) => {
          throw new AggregateError([error, cleanup], "shared_checkout_cleanup_failed");
        });
        throw error;
      }
      await rmdir(dirname(checkout)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY") throw error;
      });
      await rm(retired, { recursive: true });
      await rmdir(quarantine);
      checkoutUseTime.delete(checkout);
      return true;
    });
  }

  async reclaimSharedCheckouts(highWater: number, target: number, onFailure: (error: unknown) => void, stopping: () => boolean): Promise<void> {
    if (highWater <= 0) return;
    if (target < 0 || target >= highWater) throw new Error("shared_checkout_target_must_be_below_high_water");
    if (!(await managedGitDirectoryExists(this.sharedCheckoutsRoot))) return;
    const { diskUsageMs, diskUsageOutputBytes } = issuePilotConfig.limits.process;
    const usage = await executeLocalCommand("du", ["-x", "-B1", "-d2", "--", this.sharedCheckoutsRoot], { timeout: diskUsageMs, maxOutputBytes: diskUsageOutputBytes });
    if (usage.code !== 0) throw new Error("shared_checkout_disk_usage_failed", { cause: new Error(usage.stderr) });
    const stdout = usage.stdout;
    const measured = new Map(
      stdout
        .trimEnd()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("\t");
          return [line.slice(separator + 1), Number(line.slice(0, separator))] as const;
        }),
    );
    let remaining = measured.get(this.sharedCheckoutsRoot);
    if (remaining === undefined || !Number.isSafeInteger(remaining) || remaining < 0) throw new Error("invalid_shared_checkout_disk_usage");
    if (remaining <= highWater || stopping()) return;
    const candidates = [];
    for (const candidate of await listSharedCheckouts(this.stateRoot)) {
      const { checkout } = candidate;
      if (checkoutUsers.has(checkout)) continue;
      const used = measured.get(checkout);
      if (!used || !Number.isSafeInteger(used) || used < 0) continue;
      const timestamp = checkoutUseTime.get(checkout) ?? (await lstat(checkout)).mtimeMs;
      candidates.push({ ...candidate, used, timestamp });
    }
    for (const candidate of candidates.sort((left, right) => left.timestamp - right.timestamp).slice(0, 8)) {
      if (remaining <= target || stopping()) break;
      try {
        if (await this.evictSharedCheckout(candidate)) remaining -= candidate.used;
      } catch (error) {
        checkoutUseTime.set(candidate.checkout, Date.now());
        onFailure(new Error(`shared_checkout_reclaim_failed:${basename(candidate.commonDirectory)}/${candidate.commit}`, { cause: error }));
      }
    }
  }

  private validateRepositoryInput(input: PrepareSharedCheckoutInput): void {
    if (input.url.startsWith("-") || !input.baseBranch.trim() || input.baseBranch.startsWith("-")) throw new Error("invalid_repository_configuration");
  }

  private serialized<T>(repositoryKey: string, operation: () => Promise<T>): Promise<T> {
    return repositoryQueue.run(`${this.stateRoot}:${repositoryKey}`, operation);
  }

  private async updateCache(input: PrepareSharedCheckoutInput, repositoryKey: string): Promise<string> {
    await this.assertBranchReference(input.baseBranch);
    const cachePath = resolve(this.repositoriesRoot, repositoryKey);
    if (!(await managedGitDirectoryExists(cachePath))) {
      await mkdir(this.repositoriesRoot, { recursive: true });
      // Publish the store only once it can fetch. Never infer or repair the origin of an existing store.
      const staging = await mkdtemp(resolve(this.repositoriesRoot, `${repositoryKey}.preparing-`));
      try {
        await this.git(["init", "--bare", "--object-format=sha1", staging]);
        await this.git(["-C", staging, "remote", "add", "origin", input.url]);
        await rename(staging, cachePath);
      } catch (error) {
        try {
          await rm(staging, { recursive: true });
        } catch (cleanup) {
          throw new WorktreeRollbackFailure(new AggregateError([error, cleanup], "repository_cache_creation_rollback_failed"));
        }
        throw error;
      }
    }
    // The hash identifies the expected store, not the source its origin actually fetches.
    const origins = await this.git(["-C", cachePath, "remote", "get-url", "--all", "origin"]).catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new Error("repository_cache_origin_invalid", { cause: error });
    });
    if (origins !== `${input.url}\n`) throw new Error("repository_cache_origin_invalid");
    try {
      await this.git(["-C", cachePath, "fetch", "--prune", "origin", input.baseBranch]);
    } catch (error) {
      // Keep the Git failure (exit code/stderr, never the key, which stays in a private file) for diagnosis;
      // logs go through errorDiagnostic, which reports only this stable code. Cancellation is not a fetch failure.
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (this.gitEnvironment.getStore()) throw new Error("personal_git_fetch_failed", { cause: error });
      throw error;
    }
    return cachePath;
  }

  private async prepareSharedLocked(input: PrepareSharedCheckoutInput, repositoryKey: string): Promise<PreparedWorktree> {
    const cachePath = await this.updateCache(input, repositoryKey);
    const baseCommit = (await this.git(["-C", cachePath, "rev-parse", `refs/remotes/origin/${input.baseBranch}`])).trim();
    const workspacePath = await this.prepareCommitCheckout(cachePath, repositoryKey, baseCommit);
    return { cachePath, workspacePath, baseBranch: input.baseBranch, workingBranch: null, baseCommit };
  }

  private async retainSnapshotCommit(store: string, commit: string): Promise<void> {
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-C", store];
    await this.git([...local, "rev-list", "--objects", "--missing=error", "--quiet", "--max-count=1", commit]);
    const ref = retainedSnapshotRef(commit);
    const previous = await this.git([...local, "show-ref", "--exists", ref]).then(
      () => commit,
      (error: NodeJS.ErrnoException) => {
        if (Number(error.code) !== 2) throw error;
        return "0".repeat(40);
      },
    );
    await this.git([...local, "update-ref", ref, commit, previous]);
  }

  private sharedCheckoutPath(repositoryKey: string, commit: string): string {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("shared_checkout_changed");
    return resolve(this.sharedCheckoutsRoot, repositoryKey, commit);
  }

  private async prepareCommitCheckout(cachePath: string, repositoryKey: string, commit: string): Promise<string> {
    const workspacePath = this.sharedCheckoutPath(repositoryKey, commit);
    const checkoutParent = dirname(workspacePath);

    if (await managedGitDirectoryExists(workspacePath)) await this.assertSharedCheckout(workspacePath, commit, cachePath);
    else {
      if (await managedGitDirectoryExists(this.sharedCheckoutsRoot)) await managedGitDirectoryExists(checkoutParent);
      await mkdir(checkoutParent, { recursive: true });
      if ((await realpath(checkoutParent)) !== checkoutParent) throw new Error("shared_checkout_changed");
      await this.buildSnapshot(cachePath, workspacePath, commit);
    }
    checkoutLease.getStore()?.pin(workspacePath);
    if (issuePilotConfig.workspace.sharedCheckoutHighWaterBytes > 0) checkoutUseTime.set(workspacePath, Date.now());
    return workspacePath;
  }

  /**
   * A snapshot is an immutable file tree with a read-only Git directory (HEAD, commondir, index) that
   * borrows the shared store's objects and is not registered there. It is built privately and published
   * by one rename, so its presence means it is complete. Unchanged files are hard links into the newest
   * existing snapshot of the same repository.
   */
  private async buildSnapshot(cachePath: string, workspacePath: string, commit: string): Promise<void> {
    const local = ["--no-lazy-fetch", "--no-replace-objects"];
    await this.retainSnapshotCommit(cachePath, commit);
    const control = resolve(this.stateRoot, "control");
    if (!(await managedGitDirectoryExists(control))) await mkdir(control, { recursive: true, mode: 0o700 });
    if (!(await managedGitDirectoryExists(control))) throw new Error("shared_checkout_changed");
    const staging = await mkdtemp(resolve(control, "shared-checkout-"));
    const tree = resolve(staging, "checkout");
    const gitDirectory = resolve(tree, ".git");
    const index = { GIT_INDEX_FILE: resolve(gitDirectory, "index") };
    try {
      await mkdir(gitDirectory, { recursive: true });
      await this.gitWith(index, [...local, "--git-dir", cachePath, "--work-tree", tree, "read-tree", "--reset", "-u", commit]);
      await this.linkUnchangedFiles(cachePath, dirname(workspacePath), commit, tree);
      await sealSnapshotFiles(tree);
      // Record the final inodes and modes so Git status in the snapshot is clean without rewriting the index.
      await this.gitWith(index, [...local, "--git-dir", cachePath, "--work-tree", tree, "update-index", "-q", "--refresh"]);
      await writeFile(resolve(gitDirectory, "HEAD"), `${commit}\n`, { mode: 0o444 });
      await writeFile(resolve(gitDirectory, "commondir"), `${relative(resolve(workspacePath, ".git"), cachePath)}\n`, { mode: 0o444 });
      await chmod(resolve(gitDirectory, "index"), 0o444);
      await rename(tree, workspacePath);
    } catch (error) {
      try {
        await rm(staging, { recursive: true });
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "shared_checkout_cleanup_failed");
      }
      throw error;
    }
    await rmdir(staging);
  }

  /** Disk sharing only: a file is linked when the newest valid sibling snapshot holds it unchanged at the same path. */
  private async linkUnchangedFiles(cachePath: string, checkoutParent: string, commit: string, tree: string): Promise<void> {
    let sibling: { path: string; commit: string; modified: number } | undefined;
    for (const entry of await readdir(checkoutParent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === commit || !/^[a-f0-9]{40}$/.test(entry.name)) continue;
      const candidate = resolve(checkoutParent, entry.name);
      const modified = (await lstat(candidate)).mtimeMs;
      if (!sibling || modified > sibling.modified) sibling = { path: candidate, commit: entry.name, modified };
    }
    if (!sibling) return;
    // An abnormal sibling is reported when it is opened; it is only never used as a link source.
    if (
      !(await this.assertSharedCheckout(sibling.path, sibling.commit, cachePath).then(
        () => true,
        () => false,
      ))
    )
      return;
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-C", cachePath];
    const listing = { maxOutputBytes: null, strictStdoutUtf8: true } as const;
    let entries: string, changes: string;
    try {
      entries = await this.gitOutput([...local, "ls-tree", "-r", "-z", "--full-tree", commit], listing);
      changes = await this.gitOutput([...local, "diff-tree", "-r", "-z", "--name-only", "--no-renames", sibling.commit, commit], listing);
    } catch (error) {
      // Paths that are not valid UTF-8 cannot be named losslessly here; keep the plain copies.
      if (error instanceof Error && error.message === "command_stdout_not_utf8") return;
      throw error;
    }
    const changed = new Set(changes.split("\0"));
    for (const record of entries.split("\0")) {
      const match = /^(?:100644|100755) blob [a-f0-9]{40}\t([\s\S]+)$/.exec(record);
      if (!match || changed.has(match[1]!)) continue;
      const source = resolve(sibling.path, match[1]!);
      const target = resolve(tree, match[1]!);
      const [existing, written] = await Promise.all([lstat(source), lstat(target)]);
      if (!existing.isFile() || !written.isFile() || existing.size !== written.size) continue;
      const replacement = `${target}.issue-pilot-link`;
      try {
        await link(source, replacement);
      } catch (error) {
        // EMLINK: the shared inode reached the filesystem's link limit; EEXIST: the temporary name is a tracked path.
        if (["EMLINK", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
      await rename(replacement, target);
    }
  }

  /** Cheap structural check; the offline audit compares content. Snapshot files are read-only. */
  async assertSharedCheckout(checkout: string, commit: string, cachePath: string): Promise<void> {
    const gitDirectory = resolve(checkout, ".git");
    const [root, git] = await Promise.all([lstat(checkout), lstat(gitDirectory)]).catch((error: unknown) => {
      throw new Error("shared_checkout_changed", { cause: error });
    });
    if (!root.isDirectory() || !git.isDirectory() || (await realpath(checkout)) !== checkout) throw new Error("shared_checkout_changed");
    const [head, common] = await Promise.all([readFile(resolve(gitDirectory, "HEAD"), "utf8"), readFile(resolve(gitDirectory, "commondir"), "utf8")]).catch((error: unknown) => {
      throw new Error("shared_checkout_changed", { cause: error });
    });
    if (head !== `${commit}\n` || resolve(gitDirectory, common.trim()) !== cachePath) throw new Error("shared_checkout_changed");
  }

  private async restoreLocalLocked(input: RestoreWorktreeInput, issueKey: string): Promise<void> {
    const root = await assertIssueRoot(this.stateRoot, issueKey);
    const cachePath = await developmentRepositoryStorePath(this.stateRoot, issueKey, input.url);
    const workspacePath = this.resolveIssueWorkspacePath(root, input.workspaceName, input.workspacePath);
    if (await pathExists(workspacePath)) throw new Error("workspace_path_already_exists");
    await this.git(["check-ref-format", "--branch", input.workingBranch]);
    if (!input.workingBranch.startsWith(issueBranchPrefix(input.mode))) throw new Error("invalid_issue_branch_prefix");
    const commit = await readIssueBranchCommit(cachePath, input.workingBranch);
    if (commit !== input.expectedCommit) throw new Error("working_branch_changed_during_release");
    await this.git(["-C", cachePath, "worktree", "prune", "--expire", "now"]);
    await this.git(["-C", cachePath, "worktree", "add", "--relative-paths", workspacePath, input.workingBranch]);
    await this.restoreUncommittedLocked(workspacePath, cachePath, input.workingBranch);
  }

  private async prepareLocked(input: PrepareWorktreeInput, issueKey: string, repositoryKey: string): Promise<PreparedWorktreeAttempt> {
    const root = await assertIssueRoot(this.stateRoot, issueKey);
    await this.assertBranchReference(input.baseBranch);
    const workspacePath = this.resolveIssueWorkspacePath(root, input.workspaceName, input.existingWorkspacePath);
    const workingBranch = input.workingBranch ?? `${input.mode}-${issueKey.toLowerCase()}`;
    await this.git(["check-ref-format", "--branch", workingBranch]);
    if (!workingBranch.startsWith(issueBranchPrefix(input.mode))) throw new Error("invalid_issue_branch_prefix");

    const workspaceExists = await this.worktreeEntryExists(workspacePath);
    if (workspaceExists && !input.existingWorkspacePath && (!input.workingBranch || input.expectedWorkingCommit)) throw new Error("workspace_path_already_exists");
    if (workspaceExists && !(await pathExists(resolve(workspacePath, ".git")))) throw new Error("workspace_is_not_git_worktree");
    const privateStore = issueRepositoryStorePath(this.stateRoot, issueKey, input.url);
    const reuseStore = input.workingBranch !== undefined || (await managedGitDirectoryExists(privateStore));
    const baseRef = `refs/remotes/origin/${input.baseBranch}`;
    let baseCommit: string;
    if (reuseStore) {
      await developmentRepositoryStorePath(this.stateRoot, issueKey, input.url);
      const tip = await readIssueBranchCommit(privateStore, workingBranch);
      if (input.expectedWorkingCommit !== undefined && tip !== input.expectedWorkingCommit) throw new Error("working_branch_changed_during_release");
      if (!input.workingBranch) {
        // A repository previously removed from this Issue can be included again with its own history.
        const sharedStore = await this.updateCache(input, repositoryKey);
        await this.git(["-C", privateStore, "fetch", "--no-tags", sharedStore, `+${baseRef}:${baseRef}`]);
        // The private store borrows the new baseline objects through alternates, as at creation; retain them in the shared store.
        await this.retainSnapshotCommit(sharedStore, (await this.git(["-C", privateStore, "rev-parse", "--verify", `${baseRef}^{commit}`])).trim());
      }
      baseCommit = input.existingBaseCommit ?? (await this.git(["-C", privateStore, "merge-base", `refs/heads/${workingBranch}`, baseRef])).trim();
    } else {
      if (workspaceExists) throw new Error("workspace_git_store_missing");
      const sharedStore = await this.updateCache(input, repositoryKey);
      // A key-derived branch already published means this Issue's private store went missing; it is not adopted.
      if (await this.hasBranch(sharedStore, workingBranch)) throw new Error("workspace_git_store_missing");
      baseCommit = (await this.git(["-C", sharedStore, "rev-parse", baseRef])).trim();
      // The private branch borrows these objects. Keep the baseline even if origin is force-pushed.
      await this.retainSnapshotCommit(sharedStore, baseCommit);
      await createPrivateIssueBranch(sharedStore, privateStore, workingBranch, baseCommit);
    }

    const attempt: PreparedWorktreeAttempt = {
      prepared: { cachePath: privateStore, workspacePath, baseBranch: input.baseBranch, workingBranch, baseCommit },
      createdPrivateStore: !reuseStore,
      createdWorktree: !workspaceExists,
      repositoryKey,
    };
    if (workspaceExists) await validateIssueWorktreeBinding(privateStore, workspacePath, workingBranch);
    else {
      try {
        await this.git(["-C", privateStore, "worktree", "add", "--relative-paths", workspacePath, workingBranch]);
        // Reopening a released branch; other preparations never apply a capture.
        const restored = input.expectedWorkingCommit === undefined ? undefined : await this.restoreUncommittedLocked(workspacePath, privateStore, workingBranch);
        if (restored) attempt.restoredCapture = restored;
      } catch (error) {
        try {
          await this.withSignal(undefined, () => this.discardPrepared(attempt));
        } catch (cleanup) {
          throw new WorktreeRollbackFailure(new AggregateError([error, cleanup], "worktree_rollback_failed"));
        }
        throw error;
      }
    }
    return attempt;
  }

  private resolveIssueWorkspacePath(issueRoot: string, workspaceName: string, existingWorkspacePath?: string): string {
    const desiredPath = resolve(issueRoot, safePathSegment(workspaceName));
    if (dirname(desiredPath) !== issueRoot) throw new Error("workspace_path_outside_issue_root");
    if (existingWorkspacePath && resolve(existingWorkspacePath) !== desiredPath) throw new Error("workspace_path_does_not_match_repository");
    return desiredPath;
  }

  /** Whether origin has this branch: a version child's baseline in each repository depends on it. */
  async hasRemoteBranch(url: string, branch: string): Promise<boolean> {
    await this.assertBranchReference(branch);
    if (url.startsWith("-")) throw new Error("invalid_repository_configuration");
    try {
      await this.git(["ls-remote", "--exit-code", url, `refs/heads/${branch}`]);
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (error && typeof error === "object" && "code" in error && error.code === 2) return false;
      if (this.gitEnvironment.getStore()) throw new Error("personal_git_fetch_failed", { cause: error });
      throw error;
    }
  }

  /**
   * Fetch a version branch from origin into the shared mirror under the repository queue. `tip` is null when origin
   * has no such branch; `tracking` is the mirror's tracking ref afterwards, which a later publication swaps from.
   */
  async fetchVersionBranch(url: string, branch: string): Promise<{ tip: string | null; tracking: string | null }> {
    if (url.startsWith("-")) throw new Error("invalid_repository_configuration");
    const repositoryKey = repositoryHash(url, 20);
    return this.serialized(repositoryKey, async () => {
      if (!(await this.hasRemoteBranch(url, branch))) {
        const store = resolve(this.repositoriesRoot, repositoryKey);
        return { tip: null, tracking: (await managedGitDirectoryExists(store)) ? await this.trackingCommit(store, branch) : null };
      }
      const tip = await this.trackingCommit(await this.updateCache({ url, baseBranch: branch }, repositoryKey), branch);
      if (!tip) throw new Error("repository_cache_fetch_incomplete");
      return { tip, tracking: tip };
    });
  }

  /**
   * Push a commit built in an Issue's private store to a version branch without force, so a branch that moved since
   * it was fetched refuses it, then record it in the mirror: import the commit and compare-and-swap the tracking ref
   * from the value the caller fetched. A failure after the push is `version_mirror_update_failed`: origin has it.
   */
  async publishVersionBranch(url: string, privateStore: string, commit: string, branch: string, expectedTracking: string | null): Promise<void> {
    if (url.startsWith("-") || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("invalid_repository_configuration");
    await this.assertBranchReference(branch);
    const repositoryKey = repositoryHash(url, 20);
    return this.serialized(repositoryKey, async () => {
      try {
        await this.git(["-C", privateStore, "push", "--no-follow-tags", "--recurse-submodules=no", "--", "origin", `${commit}:refs/heads/${branch}`]);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? "");
        throw new Error(/\[rejected\]|non-fast-forward|fetch first/.test(stderr) ? "version_branch_moved" : "version_push_failed", { cause: error });
      }
      try {
        const store = resolve(this.repositoriesRoot, repositoryKey);
        await this.git(["-C", store, "fetch", "--no-tags", "--no-write-fetch-head", privateStore, commit]);
        await this.git(["-C", store, "update-ref", `refs/remotes/origin/${branch}`, commit, expectedTracking ?? "0".repeat(40)]);
      } catch (error) {
        throw new Error("version_mirror_update_failed", { cause: error });
      }
    });
  }

  /**
   * The mirror's copy of a version branch: its tip and its commits newest first, keeping only commits that carry an
   * Issue trailer and leaving out those reachable from `exclude`. Null when the mirror has no such branch. Local only:
   * nothing is fetched.
   */
  async versionBranchHistory(url: string, branch: string, exclude: readonly string[]): Promise<{ tip: string; commits: VersionBranchCommit[] } | null> {
    await this.assertBranchReference(branch);
    const store = repositoryStorePath(this.stateRoot, url);
    if (!(await managedGitDirectoryExists(store))) return null;
    const tip = await this.trackingCommit(store, branch);
    if (!tip) return null;
    const trailer = (key: string) => `%(trailers:key=${key},valueonly,separator=%x2C)`;
    const format = `--format=%H%x1f${trailer(versionTrailers.issue)}%x1f${trailer(versionTrailers.source)}%x1f${trailer(versionTrailers.reverts)}%x1e`;
    const output = await this.gitOutput(
      ["--no-lazy-fetch", "--no-replace-objects", "-C", store, "log", "--no-show-signature", "--ignore-missing", `--grep=^${versionTrailers.issue}: `, format, tip, "--not", ...exclude, "--"],
      { maxOutputBytes: null },
    );
    const values = (field: string | undefined) => (field ? field.split(",").map((value) => value.trim()) : []).filter(Boolean);
    const commits = output
      .split("\x1e")
      .map((record) => record.trim())
      .filter(Boolean)
      .map((record) => {
        const [commit, issue, source, reverts] = record.split("\x1f");
        if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("version_branch_history_invalid");
        return { commit, issue: values(issue), source: values(source), reverts: values(reverts) };
      });
    return { tip, commits };
  }

  private async trackingCommit(store: string, branch: string): Promise<string | null> {
    try {
      return (await this.git(["-C", store, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`])).trim();
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 1) return null;
      throw error;
    }
  }

  private async hasBranch(cachePath: string, branch: string): Promise<boolean> {
    try {
      await this.git(["-C", cachePath, "show-ref", "--exists", `refs/heads/${branch}`]);
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 2) return false;
      throw error;
    }
  }

  private async assertBranchReference(branch: string): Promise<void> {
    try {
      if ((await this.git(["check-ref-format", "--branch", branch])).trim() !== branch) throw new Error("invalid_repository_configuration");
    } catch (error) {
      // Cancellation is not a configuration problem; the round reports it as cancelled.
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new Error("invalid_repository_configuration");
    }
  }

  private git(args: string[]): Promise<string> {
    return this.gitOutput(args);
  }

  private gitWith(environment: Record<string, string>, args: string[]): Promise<string> {
    return this.gitOutput(args, { environment });
  }

  private gitOutput(args: string[], options: { environment?: Record<string, string>; maxOutputBytes?: null; strictStdoutUtf8?: boolean } = {}): Promise<string> {
    const signal = this.gitSignal.getStore();
    return runGit(args, { ...options, environment: { ...this.gitEnvironment.getStore(), ...options.environment }, ...(signal ? { signal } : {}) });
  }
}
