import { createHash, randomUUID } from "node:crypto";
import { isClassifiedOwnerFailure } from "../diagnostics.ts";
import { domainError } from "../domain/errors.ts";
import { relatedIssueEntryName } from "../domain/contracts.ts";
import type { Stats } from "node:fs";
import { chmod, link, lstat, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { issueRepositories } from "../db/schema.ts";
import { developmentRepositoryStorePath, repositoryStorePath, WorktreeManager } from "./git.ts";
import { readIssueBranchCommit, readIssuePublicationCommit, validateIssueWorktreeBinding } from "./issue-git.ts";
import { assertIssueRoot, issueRoot, sharedCheckoutsRoot, type RepositoryState } from "./state.ts";

export interface IssueRuntimeRepository {
  name: string;
  repositoryPath: string;
}
export interface RelatedIssueRuntime {
  key: string;
  metadata: Record<string, unknown>;
  conversationPath?: string;
  workDirectory: string;
  repositoryLinks?: IssueRuntimeRepository[];
}
export type IssueRuntimeAccess = "read" | "write";
type RecordedRepository = typeof issueRepositories.$inferSelect;

export async function recordedSharedSnapshot(stateRoot: string, issueKey: string, repository: RecordedRepository, name: string, state: "read_only" | "development_snapshot") {
  const root = await assertIssueRoot(stateRoot, issueKey);
  const entry = path.join(root, entryName(name));
  const store = repositoryStorePath(stateRoot, repository.url);
  const entryMetadata = await absent(entry);
  if ((entryMetadata ? !entryMetadata.isSymbolicLink() : state === "read_only") || !(await lstat(store)).isDirectory() || (await realpath(store)) !== store)
    throw domainError("source_runtime_invalid");
  const commit = state === "read_only" ? repository.commitBefore : await releasedRepositoryCommit(stateRoot, issueKey, repository);
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw domainError("source_runtime_invalid");
  const checkout = path.join(sharedCheckoutsRoot(stateRoot), path.basename(store), commit);
  if (entryMetadata && path.resolve(root, await readlink(entry)) !== checkout) throw domainError("source_runtime_invalid");
  return { store, commit, checkout };
}

export async function releasedRepositoryCommit(stateRoot: string, issueKey: string, repository: RecordedRepository): Promise<string> {
  const store = await developmentRepositoryStorePath(stateRoot, issueKey, repository.url);
  const branch = repository.workingBranch!;
  const tip = await readIssueBranchCommit(store, branch);
  if ((await readIssuePublicationCommit(store, branch)) !== tip) throw new Error("working_branch_changed_during_release");
  return tip;
}

/** Resolve the recorded code entry without changing the branch or remote refs. */
export async function resolveRecordedRepository(
  stateRoot: string,
  issueKey: string,
  repository: typeof issueRepositories.$inferSelect,
  name: string,
  state: Exclude<RepositoryState, "invalid">,
): Promise<{ root: string; store?: string }> {
  try {
    if (state === "development_workspace") {
      const entry = path.join(await assertIssueRoot(stateRoot, issueKey), entryName(name));
      const metadata = await lstat(entry);
      const root = await realpath(entry);
      if (!metadata.isDirectory() || !repository.localPath || path.resolve(repository.localPath) !== entry || root !== entry) throw domainError("source_runtime_invalid");
      const store = await developmentRepositoryStorePath(stateRoot, issueKey, repository.url);
      await validateIssueWorktreeBinding(store, root, repository.workingBranch!);
      return { root, store };
    }
    const { commit } = await recordedSharedSnapshot(stateRoot, issueKey, repository, name, state);
    return { root: await new WorktreeManager(stateRoot).openSharedCheckout(repository.url, commit, state === "development_snapshot" ? repository.workingBranch! : undefined) };
  } catch (error) {
    // Classified owner failures (missing root, uncertain outcome, operational damage) keep their category.
    if (isClassifiedOwnerFailure(error)) throw error;
    throw domainError("source_git_binding_invalid", { cause: error });
  }
}
function managedRepository(stateRoot: string, issueKey: string, repositoryPath: string, access: IssueRuntimeAccess): string {
  const resolved = path.resolve(repositoryPath);
  if (access === "write") {
    if (path.dirname(resolved) !== issueRoot(stateRoot, issueKey)) throw new Error("repository_workspace_outside_issue_root");
    return resolved;
  }
  const relative = path.relative(sharedCheckoutsRoot(stateRoot), resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("repository_checkout_outside_shared_root");
  return resolved;
}
interface RuntimeEntry {
  name: string;
  kind: "link" | "file";
  value: string;
}
const manifestName = ".issue-runtime.json";
const absent = async (selected: string) =>
  lstat(selected).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
const digest = (content: string) => createHash("sha256").update(content).digest("hex");
function entryName(name: string): string {
  if (!/^[a-z0-9._-]+$/i.test(name) || [".", "..", ".git", manifestName].includes(name.toLowerCase())) throw new Error("invalid_runtime_repository_name");
  return name;
}
async function assertRuntimeEntry(root: string, entry: RuntimeEntry, metadata: Stats) {
  const selected = path.join(root, entry.name);
  if (
    entry.kind === "link" ? !metadata.isSymbolicLink() || path.resolve(root, await readlink(selected)) !== entry.value : !metadata.isFile() || digest(await readFile(selected, "utf8")) !== entry.value
  )
    throw new Error("issue_runtime_entry_changed");
}
/**
 * Generated links are not write-protected inside the Issue sandbox, so an absent link is rebuildable and reported in
 * `missingLinks`. A replaced link (other target or type) and any absent or changed generated file are still refused.
 */
async function loadRuntime(root: string): Promise<{ entries: RuntimeEntry[]; modeMismatches: Set<string>; missingLinks: Set<string> } | undefined> {
  const file = path.join(root, manifestName),
    metadata = await absent(file);
  if (!metadata) return undefined;
  if (!metadata.isFile()) throw new Error("invalid_issue_runtime_manifest");
  const data = JSON.parse(await readFile(file, "utf8"));
  if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error("invalid_issue_runtime_manifest");
  const entries = data.entries as RuntimeEntry[];
  if (
    entries.some((entry) => !entry || typeof entry.name !== "string" || !["link", "file"].includes(entry.kind) || typeof entry.value !== "string") ||
    new Set(entries.map((entry) => entry.name)).size !== entries.length
  )
    throw new Error("invalid_issue_runtime_manifest");
  const modeMismatches = new Set((metadata.mode & 0o7777) === 0o600 ? [] : [manifestName]);
  const missingLinks = new Set<string>();
  for (const entry of entries) {
    entryName(entry.name);
    const selected = path.join(root, entry.name),
      metadata = await absent(selected);
    if (!metadata && entry.kind === "link") {
      missingLinks.add(entry.name);
      continue;
    }
    if (!metadata) throw new Error("issue_runtime_entry_missing");
    await assertRuntimeEntry(root, entry, metadata);
    if (entry.kind === "file" && (metadata.mode & 0o7777) !== 0o400) modeMismatches.add(entry.name);
  }
  return { entries, modeMismatches, missingLinks };
}
/** A repository name may be absent or occupied by a verified, previously generated link. */
export async function inspectReleasedRepositories(stateRoot: string, issueKey: string, repositories: RecordedRepository[], names: ReadonlyMap<string, string>): Promise<Map<string, string>> {
  const root = issueRoot(stateRoot, issueKey),
    metadata = await absent(root);
  // A released Issue keeps its durable content in this root; losing it must never rebuild from the shared refs.
  if (!metadata) throw new Error("workspace_missing");
  if (!metadata.isDirectory() || (await realpath(root)) !== root) throw new Error("workspace_path_already_exists");
  const entries = (await loadRuntime(root))?.entries ?? [];
  const commits = new Map<string, string>();
  for (const repository of repositories) {
    const commit = await releasedRepositoryCommit(stateRoot, issueKey, repository);
    const name = entryName(names.get(repository.url)!),
      selected = await absent(path.join(root, name));
    if (selected) {
      const entry = entries.find((entry) => entry.name === name);
      const checkout = path.join(sharedCheckoutsRoot(stateRoot), path.basename(repositoryStorePath(stateRoot, repository.url)), commit);
      if (!selected.isSymbolicLink() || entry?.kind !== "link" || entry.value !== checkout) throw new Error("workspace_path_already_exists");
    }
    commits.set(repository.url, commit);
  }
  return commits;
}
/** Generated links and metadata are flat files. Only entries owned by the previous manifest may be replaced. */
export async function prepareIssueRuntime(
  stateRoot: string,
  issueKey: string,
  repositories: IssueRuntimeRepository[],
  access: IssueRuntimeAccess,
  relatedIssues: RelatedIssueRuntime[] = [],
  commit?: () => Promise<void>,
): Promise<string> {
  const root = await assertIssueRoot(stateRoot, issueKey);
  if (((await lstat(root)).mode & 0o7777) !== 0o700) await chmod(root, 0o700);
  const desired: Array<{ name: string; kind: "link" | "file"; content: string }> = [],
    names = new Set<string>();
  const add = (name: string, kind: "link" | "file", content: string) => {
    entryName(name);
    if (names.has(name)) throw new Error("invalid_runtime_repository_name");
    names.add(name);
    desired.push({ name, kind, content });
  };
  for (const repository of repositories) {
    entryName(repository.name);
    if (names.has(repository.name)) throw new Error("invalid_runtime_repository_name");
    const target = managedRepository(stateRoot, issueKey, repository.repositoryPath, access);
    if (access === "write") {
      if (path.join(root, repository.name) !== target || !(await lstat(target)).isDirectory()) throw new Error("repository_workspace_outside_issue_root");
      names.add(repository.name);
    } else add(repository.name, "link", target);
  }
  for (const related of relatedIssues) {
    const key = related.key.toLowerCase();
    if (!/^issue-[0-9]{8}-[0-9]{3,}$/.test(key)) throw new Error("invalid_related_issue_key");
    const entry = relatedIssueEntryName(related.key);
    add(`${entry}.json`, "file", JSON.stringify(related.metadata, null, 2) + "\n");
    if (related.conversationPath) {
      const conversation = path.resolve(related.conversationPath);
      if (path.dirname(conversation) !== issueRoot(stateRoot, related.key)) throw new Error("invalid_related_issue_session");
      add(`${entry}.jsonl`, "link", conversation);
    }
    const target = issueRoot(stateRoot, related.key);
    if (path.resolve(related.workDirectory) !== target) throw new Error("invalid_related_issue_directory");
    add(entry, "link", target);
    for (const repository of related.repositoryLinks ?? []) {
      add(repository.name, "link", managedRepository(stateRoot, issueKey, repository.repositoryPath, "read"));
    }
  }
  const manifest = await loadRuntime(root);
  const previous = manifest?.entries ?? [];
  const missingLinks = manifest?.missingLinks ?? new Set<string>();
  const previousByName = new Map(previous.map((entry) => [entry.name, entry]));
  const entries: RuntimeEntry[] = desired.map(({ name, kind, content }) => ({ name, kind, value: kind === "link" ? content : digest(content) }));
  for (const entry of entries) if (!previousByName.has(entry.name) && (await absent(path.join(root, entry.name)))) throw new Error("issue_runtime_path_collision");
  // Validated, unchanged entries never leave their public paths or participate in rollback.
  const unchanged = new Set(
    entries
      .filter(({ name, kind, value }) => {
        const previous = previousByName.get(name);
        return previous?.kind === kind && previous.value === value && !missingLinks.has(name) && !manifest?.modeMismatches.has(name);
      })
      .map(({ name }) => name),
  );
  if (manifest && !manifest.modeMismatches.size && unchanged.size === entries.length && previous.length === entries.length) {
    await commit?.();
    return root;
  }
  const updates = entries.filter(({ name }) => !unchanged.has(name));
  const operation = randomUUID(),
    backups: Array<{ original: string; backup: string }> = [],
    installed: RuntimeEntry[] = [],
    staged: string[] = [];
  let committed = false,
    failed = false,
    failure: unknown,
    result: string | undefined;
  try {
    for (const entry of desired) {
      if (unchanged.has(entry.name)) continue;
      const temporary = path.join(root, `.runtime-${operation}-${staged.length}`);
      if (entry.kind === "link") await symlink(path.relative(root, entry.content), temporary);
      else await writeFile(temporary, entry.content, { mode: 0o400, flag: "wx" });
      staged.push(temporary);
    }
    for (const entry of previous) {
      // An absent generated link has nothing to back up; a path that reappeared since inspection fails the no-clobber link below.
      if (unchanged.has(entry.name) || missingLinks.has(entry.name)) continue;
      const original = path.join(root, entry.name),
        backup = path.join(root, `.runtime-old-${operation}-${backups.length}`);
      await rename(original, backup);
      backups.push({ original, backup });
    }
    for (let index = 0; index < updates.length; index++) {
      const target = path.join(root, updates[index]!.name);
      await link(staged[index]!, target);
      installed.push(updates[index]!);
    }
    const temporary = path.join(root, `.runtime-manifest-${operation}`);
    const original = path.join(root, manifestName);
    const content = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    staged.push(temporary);
    // Keep the old manifest available until the repository transaction succeeds.
    const backup = path.join(root, `.runtime-old-${operation}-manifest`);
    if (commit && manifest) {
      await link(original, backup);
      staged.push(backup);
    }
    await rename(temporary, original);
    if (commit && manifest) {
      staged.pop();
      backups.unshift({ original, backup });
    }
    staged.pop(); // rename consumed the temporary manifest.
    installed.push({ name: manifestName, kind: "file", value: digest(content) });
    await commit?.();
    committed = true;
    for (const entry of backups) await rm(entry.backup);
    result = root;
  } catch (error) {
    failed = true;
    if (committed) failure = new Error("issue_runtime_finalize_failed", { cause: error });
    else {
      const failures: unknown[] = [];
      for (const entry of installed.reverse())
        try {
          const target = path.join(root, entry.name);
          const metadata = await absent(target);
          if (!metadata) continue;
          await assertRuntimeEntry(root, entry, metadata);
          await rm(target);
        } catch (caught) {
          failures.push(caught);
        }
      for (const entry of backups.reverse())
        try {
          // Never overwrite a path that appeared after publication.
          await link(entry.backup, entry.original);
          await rm(entry.backup);
        } catch (caught) {
          failures.push(caught);
        }
      failure = failures.length ? new AggregateError([error, ...failures], "issue_runtime_rollback_failed") : error;
    }
  }
  // Cleanup failures must not replace the original media outcome; keep both as diagnostics.
  const cleanupFailures: unknown[] = [];
  for (const temporary of staged)
    try {
      await rm(temporary, { force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  if (failed) {
    if (cleanupFailures.length) throw new AggregateError([failure, ...cleanupFailures], "issue_runtime_cleanup_failed");
    throw failure;
  }
  if (cleanupFailures.length) throw new Error("issue_runtime_finalize_failed", { cause: new AggregateError(cleanupFailures, "issue_runtime_finalize_failed") });
  return result!;
}
