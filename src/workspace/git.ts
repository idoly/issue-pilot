import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, opendir, readdir, readlink, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { normalizeIssueKey } from "../domain/contracts.ts";
import { executeLocalCommand } from "../process.ts";
import { KeyedSerialQueue } from "../serial.ts";
import { checkoutOverlay, moveWithDetachedCheckouts, mountCheckout, useCheckoutOverlay } from "./checkout-overlay.ts";
import { fetchOriginBranch, indexGitlinkChanges, runGit, trustedGitArgs, trustedGitEnvironment } from "./git-command.ts";
import {
  createPrivateIssueBranch,
  publishIssueBranch,
  readIssueBranchCommit,
  releasedCheckoutLayout,
  readIssueMergeHead,
  readIssueCheckoutHead,
  issueCheckoutMetadata,
  validateIssueGitStore,
  validateIssueWorktreeBinding,
} from "./issue-git.ts";
import { assertSharedCheckout, assertIssueRoot, issueRoot, listSharedCheckouts, pathExists, repositoriesRoot, sharedCheckoutsRoot, workspacesRoot } from "./state.ts";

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

interface WorktreeTrees {
  head: string;
  staged: string;
  tree: string;
}

/** Ownership collected while preparing, used only if the batch is rolled back. */
interface PreparedWorktreeAttempt {
  prepared: PreparedWorktree;
  createdPrivateStore: boolean;
  createdWorktree: boolean;
  repositoryKey: string;
  /** Release capture applied to the created worktree; its files are still held by the capture ref. */
  restoredCapture?: WorktreeTrees;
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

export const retainedSnapshotRef = (commit: string) => `refs/issue-pilot/snapshots/${commit}`;
/** Working-tree state captured at release: first parent HEAD, second parent the staged tree, own tree every file. */
const rawCaptureSubject = "issue-pilot: raw worktree at release";
export const uncommittedCaptureRef = (branch: string) => `refs/issue-pilot/uncommitted/${branch}`;
const captureIdentity = { GIT_AUTHOR_NAME: "Issue Pilot", GIT_AUTHOR_EMAIL: "issue-pilot@localhost", GIT_COMMITTER_NAME: "Issue Pilot", GIT_COMMITTER_EMAIL: "issue-pilot@localhost" };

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
  // Committed CRLF can predate .gitattributes. Exact blob bytes are valid even when a later
  // clean filter would rewrite them. Only ask Git to normalize real checkout conversions.
  let pending = files;
  for (const flags of [["--no-filters"], []]) {
    const result = await executeLocalCommand("git", trustedGitArgs(["-C", checkout, "hash-object", "--stdin-paths", ...flags]), {
      input: Buffer.from(pending.map(({ path }) => `${path}\n`).join("")),
      timeout: issuePilotConfig.limits.process.gitOperationMs,
      maxOutputBytes: null,
      environment: trustedGitEnvironment(),
    });
    if (result.killed || result.code !== 0) throw new Error("shared_checkout_not_reproducible", { cause: new Error(result.stderr) });
    const objects = result.stdout.split("\n").filter(Boolean);
    if (objects.length !== pending.length) throw new Error("shared_checkout_not_reproducible");
    pending = pending.filter(({ object }, index) => objects[index] !== object);
    if (!pending.length) return;
  }
  throw new Error("shared_checkout_not_reproducible");
}

export class WorktreeManager {
  private readonly gitEnvironment = new AsyncLocalStorage<Record<string, string>>();
  /** The current round's abort signal; preparation passes it once instead of every internal call. */
  private readonly gitSignal = new AsyncLocalStorage<AbortSignal | undefined>();

  /** Explicit offline audit. Normal reads validate only the selected checkout. */
  static async assertSharedState(stateRoot: string): Promise<void> {
    const manager = new WorktreeManager(stateRoot);
    for (const kind of ["checkouts", "bases"] as const)
      for (const { checkout, commit, commonDirectory } of await listSharedCheckouts(manager.stateRoot, kind)) {
        try {
          await assertSharedCheckout(checkout, commit, commonDirectory);
          await assertCheckoutMatchesObjects(checkout, await manager.git(["--no-lazy-fetch", "--no-replace-objects", "--git-dir", commonDirectory, "ls-tree", "-rtz", commit]));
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
  private readonly workspacesRoot: string;

  constructor(stateRoot: string) {
    this.stateRoot = resolve(stateRoot);
    this.repositoriesRoot = repositoriesRoot(this.stateRoot);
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
      // A clean status can hide bytes normalized by Git. Preserve the actual checkout even then.
      const captureRef = uncommittedCaptureRef(expectedBranch);
      const capture = preserveUncommitted ? await this.captureUncommittedLocked(resolvedWorkspace) : undefined;
      await this.git(["--git-dir", cachePath, "update-ref", ...(capture ? [captureRef, capture] : ["-d", captureRef])]);
      // Pack only after the new capture is reachable. Leave shared objects in the shared store.
      if (capture) await this.git(["--git-dir", cachePath, "repack", "-d", "-l", "-q"]);
      const commit = (await this.git(["-C", resolvedWorkspace, "rev-parse", "HEAD"])).trim();
      const shared = resolve(this.repositoriesRoot, repositoryKey);
      const published = await publishIssueBranch(shared, cachePath, expectedBranch, true);
      if (published !== commit) throw new Error("working_branch_changed_during_release");
      await this.retainSnapshotCommit(shared, commit);
      // Publication can take time. Recheck the captured files and the precise ref before removal.
      const dirty = await this.inspectWorktreeLocked(resolvedWorkspace, cachePath, expectedBranch);
      if (capture) {
        if (
          (await this.git(["--git-dir", cachePath, "rev-parse", "--verify", captureRef])).trim() !== capture ||
          !(await this.matchesCaptureLocked(resolvedWorkspace, await this.captureTrees(resolvedWorkspace, capture)))
        )
          throw new Error("workspace_has_changes");
      } else if (dirty) throw new Error("workspace_has_changes");
      await validateIssueWorktreeBinding(cachePath, resolvedWorkspace, expectedBranch);
      if ((await readIssueBranchCommit(cachePath, expectedBranch)) !== commit) throw new Error("working_branch_changed_during_release");
      if ((await issueCheckoutMetadata(cachePath, resolvedWorkspace)) === cachePath) {
        await this.removeCheckout(cachePath, resolvedWorkspace, commit);
        return commit;
      }
      try {
        await this.git(["--git-dir", cachePath, "worktree", "remove", ...(dirty ? ["--force"] : []), resolvedWorkspace]);
      } catch (error) {
        if (await pathExists(resolvedWorkspace)) throw error;
        try {
          await this.git(["--git-dir", cachePath, "worktree", "prune", "--expire", "now"]);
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
    await readIssueCheckoutHead(store, resolvedWorkspace).catch((error: unknown) => {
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
  private async captureUncommittedLocked(workspace: string): Promise<string> {
    const { head, staged, tree } = await this.worktreeTreesLocked(workspace);
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-C", workspace];
    const stagedCommit = (await this.gitWith(captureIdentity, [...local, "commit-tree", staged, "-p", head, "-m", "issue-pilot: staged changes at release"])).trim();
    const capture = (await this.gitWith(captureIdentity, [...local, "commit-tree", tree, "-p", head, "-p", stagedCommit, "-m", rawCaptureSubject])).trim();
    return capture;
  }

  /** HEAD, the staged tree and a tree of every file in the worktree (tracked, untracked and ignored). */
  private async worktreeTreesLocked(workspace: string, restore?: string): Promise<WorktreeTrees> {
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
      // A private Git directory also excludes info/attributes, which outranks --attr-source.
      // Use the existing object pool and a fresh index, so stat-cache hits cannot mask conversions.
      const objects = (await this.git([...local, "rev-parse", "--path-format=absolute", "--git-path", "objects"])).trimEnd();
      await this.git(["init", "--quiet", "--bare", "--template=", "--object-format=sha1", directory]);
      const raw = { ...index, GIT_DIR: directory, GIT_WORK_TREE: workspace, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
      const empty = (await this.gitWith(raw, [...local, "hash-object", "-t", "tree", "--stdin"])).trim();
      const args = [...local, "--attr-source=" + empty];
      await this.gitWith(raw, [...args, "read-tree", head]);
      await this.gitWith(raw, [...args, "add", "--all", "--force", "--", "."]).catch((error: unknown) => {
        throw new Error("workspace_git_inspection_failed", { cause: error });
      });
      // A nested repository would be recorded as a gitlink without its files and then lost with the worktree.
      const gitlinks = await indexGitlinkChanges(workspace, { environment: { ...process.env, ...this.gitEnvironment.getStore(), ...index } as Record<string, string> }).catch((error: unknown) => {
        throw new Error("workspace_git_inspection_failed", { cause: error });
      });
      if (gitlinks.length) throw new Error("workspace_has_changes");
      const tree = (await this.gitWith(index, [...local, "write-tree"])).trim();
      // Compare against the materialized bytes, even when checkout transformed a blob unchanged by the capture.
      if (restore) await this.gitWith(raw, [...args, "read-tree", "--reset", "-u", restore]);
      return { head, staged, tree };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async captureTrees(workspace: string, capture: string) {
    const [head, staged, tree] = (await this.git(["-C", workspace, "rev-parse", `${capture}^1`, `${capture}^2^{tree}`, `${capture}^{tree}`])).trim().split("\n");
    return { head: head!, staged: staged!, tree: tree! };
  }

  private async matchesCaptureLocked(workspace: string, expected: WorktreeTrees): Promise<boolean> {
    const current = await this.worktreeTreesLocked(workspace);
    return current.head === expected.head && current.staged === expected.staged && current.tree === expected.tree;
  }

  /** A fresh worktree of a released branch gets back the files and staged state captured at its release. */
  private async restoreUncommittedLocked(workspace: string, store: string, branch: string) {
    const [capture, subject] = (await this.git(["--git-dir", store, "for-each-ref", "--format=%(objectname)%00%(subject)", uncommittedCaptureRef(branch)])).trim().split("\0");
    if (!capture) return undefined;
    const expected = await this.captureTrees(workspace, capture);
    if (expected.head !== (await this.git(["-C", workspace, "rev-parse", "HEAD"])).trim()) throw new Error("workspace_uncommitted_capture_mismatch");
    // Older captures contain clean-filtered blobs and still need ordinary checkout conversions.
    if (subject === rawCaptureSubject) await this.worktreeTreesLocked(workspace, capture);
    else await this.git(["-C", workspace, "read-tree", "--reset", "-u", capture]);
    await this.git(["-C", workspace, "read-tree", "--reset", expected.staged]);
    return subject === rawCaptureSubject ? expected : this.worktreeTreesLocked(workspace);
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
    if (attempt.createdWorktree && (await this.worktreeEntryExists(workspacePath))) {
      const changed = await this.inspectWorktreeLocked(workspacePath, cachePath, workingBranch!);
      // Restored files may be discarded only while they are still exactly the capture that holds them.
      if (attempt.restoredCapture ? !(await this.matchesCaptureLocked(workspacePath, attempt.restoredCapture)) : changed) throw new Error("workspace_has_changes");
      if ((await issueCheckoutMetadata(cachePath, workspacePath)) === cachePath) await this.removeCheckout(cachePath, workspacePath, prepared.baseCommit);
      else await this.git(["--git-dir", cachePath, "worktree", "remove", ...(changed ? ["--force"] : []), workspacePath]);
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
      const retained = (await this.git(["--git-dir", store, "show-ref", "--verify", "--hash", "--", ref])).trim();
      if (retained === commit) return;
    } catch (error) {
      if (!publishedBranch || Number((error as NodeJS.ErrnoException).code) !== 128) throw error;
      const absent = await this.git(["--git-dir", store, "show-ref", "--exists", ref]).then(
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

  /** Materialize only an exact checkout whose commit this owner retained, rebuilding it when it is missing. */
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

  private validateRepositoryInput(input: PrepareSharedCheckoutInput): void {
    if (input.url.startsWith("-") || !input.baseBranch.trim() || input.baseBranch.startsWith("-")) throw new Error("invalid_repository_configuration");
  }

  private serialized<T>(repositoryKey: string, operation: () => Promise<T>): Promise<T> {
    return repositoryQueue.run(`${this.stateRoot}:${repositoryKey}`, operation);
  }

  private async updateCache(input: PrepareSharedCheckoutInput, repositoryKey: string) {
    await this.assertBranchReference(input.baseBranch);
    const cachePath = resolve(this.repositoriesRoot, repositoryKey);
    if (!(await managedGitDirectoryExists(cachePath))) {
      await mkdir(this.repositoriesRoot, { recursive: true });
      // Publish the store only once it can fetch. Never infer or repair the origin of an existing store.
      const staging = await mkdtemp(resolve(this.repositoriesRoot, `${repositoryKey}.preparing-`));
      try {
        await this.git(["init", "--bare", "--object-format=sha1", staging]);
        await this.git(["--git-dir", staging, "remote", "add", "origin", input.url]);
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
    const origins = await this.git(["--git-dir", cachePath, "remote", "get-url", "--all", "origin"]).catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new Error("repository_cache_origin_invalid", { cause: error });
    });
    if (origins !== `${input.url}\n`) throw new Error("repository_cache_origin_invalid");
    try {
      const baseCommit = await fetchOriginBranch(input.baseBranch, (args) => this.git(["--git-dir", cachePath, ...args]));
      return { cachePath, baseCommit };
    } catch (error) {
      // Keep the Git failure (exit code/stderr, never the key, which stays in a private file) for diagnosis;
      // logs go through errorDiagnostic, which reports only this stable code. Cancellation is not a fetch failure.
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (this.gitEnvironment.getStore()) throw new Error("personal_git_fetch_failed", { cause: error });
      throw error;
    }
  }

  private async prepareSharedLocked(input: PrepareSharedCheckoutInput, repositoryKey: string): Promise<PreparedWorktree> {
    const { cachePath, baseCommit } = await this.updateCache(input, repositoryKey);
    const workspacePath = await this.prepareCommitCheckout(cachePath, repositoryKey, baseCommit);
    return { cachePath, workspacePath, baseBranch: input.baseBranch, workingBranch: null, baseCommit };
  }

  private async retainSnapshotCommit(store: string, commit: string): Promise<void> {
    const local = ["--no-lazy-fetch", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "--git-dir", store];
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

  private sharedCheckoutPath(repositoryKey: string, commit: string, kind: "checkouts" | "bases" = "checkouts"): string {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("shared_checkout_changed");
    return resolve(sharedCheckoutsRoot(this.stateRoot, kind), repositoryKey, commit);
  }

  private async prepareCommitCheckout(cachePath: string, repositoryKey: string, commit: string, kind: "checkouts" | "bases" = "checkouts"): Promise<string> {
    const workspacePath = this.sharedCheckoutPath(repositoryKey, commit, kind);
    const checkoutParent = dirname(workspacePath);

    if (await managedGitDirectoryExists(workspacePath)) await assertSharedCheckout(workspacePath, commit, cachePath);
    else {
      if (await managedGitDirectoryExists(sharedCheckoutsRoot(this.stateRoot, kind))) await managedGitDirectoryExists(checkoutParent);
      await mkdir(checkoutParent, { recursive: true });
      if ((await realpath(checkoutParent)) !== checkoutParent) throw new Error("shared_checkout_changed");
      await this.buildSnapshot(cachePath, workspacePath, commit, kind);
    }
    return workspacePath;
  }

  /**
   * A snapshot is an immutable file tree with a read-only Git directory (HEAD, commondir, index) that
   * borrows the shared store's objects and is not registered there. It is built privately and published
   * by one rename, so its presence means it is complete. Unchanged files are hard links into the newest
   * existing snapshot of the same repository.
   */
  private async buildSnapshot(cachePath: string, workspacePath: string, commit: string, kind: "checkouts" | "bases"): Promise<void> {
    const local = ["--no-lazy-fetch", "--no-replace-objects"];
    await this.retainSnapshotCommit(cachePath, commit);
    const control = resolve(this.stateRoot, "control");
    if (!(await managedGitDirectoryExists(control))) await mkdir(control, { recursive: true, mode: 0o700 });
    if (!(await managedGitDirectoryExists(control))) throw new Error("shared_checkout_changed");
    const staging = await mkdtemp(resolve(control, "shared-checkout-"));
    const source = resolve(staging, "checkout");
    const index = { GIT_INDEX_FILE: resolve(staging, "index") };
    try {
      await mkdir(source);
      await this.gitWith(index, [...local, "--git-dir", cachePath, "--work-tree", source, "read-tree", "--reset", "-u", commit]);
      const tree = resolve(staging, "snapshot");
      const basis = await this.snapshotBasis(cachePath, dirname(workspacePath), resolve(staging, "basis"));
      // Overlay lower files need writable modes for copy-up. Never expose the lower directory to the Issue.
      await this.rsync(["-rlpc", ...(kind === "checkouts" ? ["--chmod=Fa=rX"] : []), ...(basis ? ["--link-dest=" + basis] : []), "--", source + sep, tree]);
      const gitDirectory = resolve(tree, ".git");
      await mkdir(gitDirectory);
      if (kind === "checkouts") {
        await this.gitWith(index, [...local, "--git-dir", cachePath, "--work-tree", tree, "update-index", "-q", "--refresh"]);
        await chmod(index.GIT_INDEX_FILE, 0o444);
        await rename(index.GIT_INDEX_FILE, resolve(gitDirectory, "index"));
      }
      await writeFile(resolve(gitDirectory, "HEAD"), `${commit}\n`, { mode: 0o444 });
      await writeFile(resolve(gitDirectory, "commondir"), `${relative(resolve(workspacePath, ".git"), cachePath)}\n`, { mode: 0o444 });
      await rename(tree, workspacePath);
    } catch (error) {
      try {
        await rm(staging, { recursive: true });
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "shared_checkout_cleanup_failed");
      }
      throw error;
    }
    await rm(staging, { recursive: true });
  }

  private async snapshotBasis(cachePath: string, checkoutParent: string, basis: string): Promise<string | undefined> {
    let sibling: { path: string; commit: string; modified: number } | undefined;
    for (const entry of await readdir(checkoutParent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{40}$/.test(entry.name)) continue;
      const candidate = resolve(checkoutParent, entry.name);
      const modified = (await lstat(candidate)).mtimeMs;
      if (!sibling || modified > sibling.modified) sibling = { path: candidate, commit: entry.name, modified };
    }
    if (!sibling) return;
    // A damaged sibling is diagnosed when opened. Never use it as a link source.
    if (
      !(await assertSharedCheckout(sibling.path, sibling.commit, cachePath).then(
        () => true,
        () => false,
      ))
    )
      return;
    // --link-dest follows intermediate symlinks if a link became a directory. Build a private
    // hard-linked basis of regular files only (no -l), so lookup cannot leave the old checkout.
    await this.rsync(["-rpq", "--exclude=/.git", "--link-dest=" + sibling.path, "--", sibling.path + sep, basis]);
    return basis;
  }

  private async rsync(args: string[]) {
    const signal = this.gitSignal.getStore();
    const result = await executeLocalCommand("rsync", args, {
      timeout: issuePilotConfig.limits.process.gitOperationMs,
      ...(signal ? { signal } : {}),
      environment: { PATH: "/usr/bin:/bin" },
    });
    signal?.throwIfAborted();
    if (result.killed || result.code !== 0) throw new Error("shared_checkout_link_failed", { cause: new Error(result.stderr) });
  }

  /** Move the files, index and reverse pointer as a unit. Unknown paths never become ours. */
  private async moveCheckout(store: string, workspace: string, staging: string, opening: boolean, overlay: boolean): Promise<void> {
    const pairs = [
      [resolve(staging, "index"), resolve(store, "index")],
      [resolve(staging, "gitdir"), resolve(store, "gitdir")],
      ...(overlay ? [[resolve(staging, "overlay"), checkoutOverlay(store)] as const] : []),
      [resolve(staging, "tree"), workspace],
    ] as const;
    const moved: [string, string][] = [];
    const move = async (from: string, to: string) => {
      if (await this.worktreeEntryExists(to)) throw new Error("workspace_path_already_exists");
      if (overlay && from === workspace) await chmod(from, 0o700);
      await rename(from, to);
    };
    try {
      for (const [temporary, active] of opening ? pairs : [...pairs].reverse()) {
        const [from, to] = opening ? [temporary, active] : [active, temporary];
        await move(from, to);
        moved.push([from, to]);
      }
    } catch (error) {
      const failures = [error];
      for (const [from, to] of moved.reverse()) {
        try {
          await move(to, from);
        } catch (rollback) {
          failures.push(rollback);
        }
      }
      if (failures.length > 1) throw new WorktreeRollbackFailure(new AggregateError(failures));
      throw error;
    }
  }

  private async removeCheckout(store: string, workspace: string, commit: string) {
    const staging = await mkdtemp(resolve(dirname(store), "release-"));
    try {
      let overlay = false;
      try {
        await moveWithDetachedCheckouts(dirname(workspace), async (detach) => {
          overlay = await detach(store, workspace);
          await this.moveCheckout(store, workspace, staging, false, overlay);
        });
      } catch (error) {
        if (overlay && !(error instanceof WorktreeRollbackFailure))
          await mountCheckout(store, workspace).catch((cleanup) => {
            throw new WorktreeRollbackFailure(new AggregateError([error, cleanup]));
          });
        throw error;
      }
    } catch (error) {
      if (!(error instanceof WorktreeRollbackFailure))
        await rmdir(staging).catch((cleanup) => {
          throw new WorktreeRollbackFailure(new AggregateError([error, cleanup]));
        });
      throw error;
    }
    // If final cleanup fails the durable capture/branch can already restore the checkout.
    await rm(staging, { recursive: true }).catch((error) => {
      throw new WorktreeRemovalFailure(commit, error);
    });
  }

  private async openCheckout(store: string, workspace: string, branch: string, rollback = false) {
    if ((await releasedCheckoutLayout(store, branch)) === "linked") {
      // Older stores have one linked registration. A cancelled Git process may already have created it.
      if (rollback) await this.git(["--git-dir", store, "worktree", "prune", "--expire", "now"]);
      try {
        await this.git(["--git-dir", store, "worktree", "add", "--relative-paths", workspace, branch]);
      } catch (error) {
        try {
          await this.withSignal(undefined, async () => {
            if (!(await this.worktreeEntryExists(workspace))) return;
            await validateIssueWorktreeBinding(store, workspace, branch);
            if (await this.inspectWorktreeLocked(workspace, store, branch)) throw new Error("workspace_has_changes");
            await this.git(["--git-dir", store, "worktree", "remove", workspace]);
          });
        } catch (cleanup) {
          throw new WorktreeRollbackFailure(new AggregateError([error, cleanup], "worktree_rollback_failed"));
        }
        throw error;
      }
      return;
    }
    const staging = await mkdtemp(resolve(dirname(store), "prepare-"));
    const tree = resolve(staging, "tree");
    try {
      if (await this.worktreeEntryExists(checkoutOverlay(store))) throw new Error("workspace_overlay_invalid");
      const overlay = useCheckoutOverlay(this.stateRoot);
      await mkdir(tree, { mode: overlay ? 0o700 : 0o755 });
      const index = { GIT_INDEX_FILE: resolve(staging, "index") };
      let files = tree;
      if (overlay) {
        const key = basename(store);
        const tip = await readIssueBranchCommit(store, branch);
        await this.prepareCommitCheckout(resolve(this.repositoriesRoot, key), key, tip, "bases");
        const layer = resolve(staging, "overlay");
        files = resolve(layer, "upper");
        await mkdir(files, { recursive: true, mode: 0o700 });
        await mkdir(resolve(layer, "work"));
        await writeFile(resolve(layer, "base"), tip + "\n", { mode: 0o400 });
        await this.gitWith(index, ["--git-dir", store, "read-tree", tip]);
      } else await this.gitWith(index, ["--git-dir", store, "--work-tree", tree, "read-tree", "-m", "-u", "HEAD"]);
      await writeFile(resolve(files, ".git"), "gitdir: " + relative(workspace, store) + "\n", { flag: "wx", mode: 0o600 });
      await writeFile(resolve(staging, "gitdir"), relative(store, resolve(workspace, ".git")) + "\n", { flag: "wx", mode: 0o600 });
      this.gitSignal.getStore()?.throwIfAborted();
      await this.moveCheckout(store, workspace, staging, true, overlay);
      if (overlay) {
        try {
          await mountCheckout(store, workspace);
          await this.git(["-C", workspace, "update-index", "--refresh"]);
          this.gitSignal.getStore()?.throwIfAborted();
        } catch (error) {
          try {
            await moveWithDetachedCheckouts(dirname(workspace), async (detach) => {
              await detach(store, workspace);
              await this.moveCheckout(store, workspace, staging, false, true);
            });
          } catch (cleanup) {
            throw new WorktreeRollbackFailure(new AggregateError([error, cleanup]));
          }
          throw error;
        }
      }
    } catch (error) {
      if (!(error instanceof WorktreeRollbackFailure))
        await rm(staging, { recursive: true }).catch((cleanup) => {
          throw new WorktreeRollbackFailure(new AggregateError([error, cleanup]));
        });
      throw error;
    }
    await rmdir(staging).catch((error) => {
      throw new WorktreeRollbackFailure(error);
    });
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
    await this.openCheckout(cachePath, workspacePath, input.workingBranch, true);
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
    const privateStore = issueRepositoryStorePath(this.stateRoot, issueKey, input.url);
    if (workspaceExists) {
      await mountCheckout(privateStore, workspacePath);
      if (!(await pathExists(resolve(workspacePath, ".git")))) throw new Error("workspace_is_not_git_worktree");
    }
    const reuseStore = input.workingBranch !== undefined || (await managedGitDirectoryExists(privateStore));
    const baseRef = `refs/remotes/origin/${input.baseBranch}`;
    let baseCommit: string;
    if (reuseStore) {
      await developmentRepositoryStorePath(this.stateRoot, issueKey, input.url);
      const tip = await readIssueBranchCommit(privateStore, workingBranch);
      if (input.expectedWorkingCommit !== undefined && tip !== input.expectedWorkingCommit) throw new Error("working_branch_changed_during_release");
      if (!input.workingBranch) {
        // A repository previously removed from this Issue can be included again with its own history.
        const { cachePath: sharedStore, baseCommit: baseline } = await this.updateCache(input, repositoryKey);
        await this.git(["--git-dir", privateStore, "fetch", "--no-tags", sharedStore, `+${baseRef}:${baseRef}`]);
        // The private store borrows the new baseline objects through alternates, as at creation; retain them in the shared store.
        await this.retainSnapshotCommit(sharedStore, baseline);
      }
      baseCommit = input.existingBaseCommit ?? (await this.git(["--git-dir", privateStore, "merge-base", `refs/heads/${workingBranch}`, baseRef])).trim();
    } else {
      if (workspaceExists) throw new Error("workspace_git_store_missing");
      const { cachePath: sharedStore, baseCommit: baseline } = await this.updateCache(input, repositoryKey);
      // A key-derived branch already published means this Issue's private store went missing; it is not adopted.
      if (await this.hasBranch(sharedStore, workingBranch)) throw new Error("workspace_git_store_missing");
      baseCommit = baseline;
      // The private branch borrows these objects. Keep the baseline even if origin is force-pushed.
      await this.retainSnapshotCommit(sharedStore, baseCommit);
      await createPrivateIssueBranch(sharedStore, privateStore, workingBranch, baseCommit);
    }

    const attempt: PreparedWorktreeAttempt = {
      prepared: { cachePath: privateStore, workspacePath, baseBranch: input.baseBranch, workingBranch, baseCommit },
      createdPrivateStore: !reuseStore,
      createdWorktree: false,
      repositoryKey,
    };
    if (workspaceExists) await validateIssueWorktreeBinding(privateStore, workspacePath, workingBranch);
    else {
      try {
        await this.openCheckout(privateStore, workspacePath, workingBranch);
        attempt.createdWorktree = true;
        // Reopening a released branch; other preparations never apply a capture.
        const restored = input.expectedWorkingCommit === undefined ? undefined : await this.restoreUncommittedLocked(workspacePath, privateStore, workingBranch);
        if (restored) attempt.restoredCapture = restored;
      } catch (error) {
        if (error instanceof WorktreeRollbackFailure) throw error;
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

  private async hasBranch(cachePath: string, branch: string): Promise<boolean> {
    try {
      await this.git(["--git-dir", cachePath, "show-ref", "--exists", `refs/heads/${branch}`]);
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
    return this.gitWith({}, args);
  }

  private gitWith(environment: Record<string, string>, args: string[]): Promise<string> {
    const signal = this.gitSignal.getStore();
    return runGit(args, { environment: { ...this.gitEnvironment.getStore(), ...environment }, ...(signal ? { signal } : {}) });
  }
}
