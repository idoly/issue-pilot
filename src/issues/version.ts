import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import pMap from "p-map";

import { issueCredentialOwner } from "../configuration/user-credentials.ts";
import { readSnapshot, type Database, type DatabaseReader } from "../db/client.ts";
import { issueRelations, issueRepositories, issues, repositories, services, subjects } from "../db/schema.ts";
import { canModifyIssueCode, credentialOwnerSubject, issueScopeForWorkMode, parseIssueKey, parseVersionName, personGitIdentity, versionBranchName, type IssueWorkMode } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { text } from "../domain/input.ts";
import type { IssueVersion, VersionMergeState, VersionPushOutcome, VersionPushResult } from "../http/contracts.ts";
import { developmentRepositoryStorePath, versionTrailers, WorktreeManager, type VersionBranchCommit } from "../workspace/git.ts";
import { createPersonalGitEnvironment } from "../workspace/git-credentials.ts";
import { commitIssueTree, countIssueCommits, isIssueAncestor, issueMergeBase, mergeIssueTrees, readIssueBranchCommit, readIssueMergeHead, readIssueTree } from "../workspace/issue-git.ts";
import { issueServiceIds } from "../workspace/issue-services.ts";
import { classifyRepositoryState } from "../workspace/state.ts";

/**
 * Version owner: a main Issue carries the version name, its children point at it, and dependencies order
 * the children of one version. Membership is immutable (database triggers); this owner validates the
 * cross-row rules the triggers cannot express. A child is merged into the version branch dev-<version> as one
 * squash commit per repository; which children are merged is read back from that branch's trailers, never stored.
 */

/**
 * A dependency names another child of the same version, and the dependency graph stays acyclic. The caller
 * holds the scope queue, so the edges read here cannot change before its write.
 */
export function validateDependencies(reader: DatabaseReader, issue: { id: string; parentIssueId: string | null }, dependencyIds: readonly string[]): void {
  if (!dependencyIds.length) return;
  if (!issue.parentIssueId) throw new DomainError("dependency_not_sibling", "bad_request");
  const siblings = new Set(
    reader
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.parentIssueId, issue.parentIssueId))
      .all()
      .map(({ id }) => id),
  );
  if (dependencyIds.some((id) => id === issue.id || !siblings.has(id))) throw new DomainError("dependency_not_sibling", "bad_request");
  const edges = new Map<string, string[]>();
  for (const edge of reader
    .select({ from: issueRelations.issueId, to: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.kind, "depends_on"), inArray(issueRelations.issueId, [...siblings])))
    .all()) {
    if (edge.from !== issue.id) edges.set(edge.from, [...(edges.get(edge.from) ?? []), edge.to]);
  }
  edges.set(issue.id, [...dependencyIds]);
  // A cycle through the edited Issue exists exactly when one of its dependencies leads back to it.
  const seen = new Set<string>();
  const pending = [...dependencyIds];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === issue.id) throw new DomainError("dependency_cycle", "conflict");
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(edges.get(id) ?? []));
  }
}

const present = (value: unknown) => value !== undefined && value !== null && value !== "";

/**
 * Creation input for a version's main Issue (versionName) or one of its children (parentIssueKey). A main Issue
 * analyses production and creates no branches, so a child may be created as soon as its version exists, in any
 * development service. The insert trigger still refuses a parent that is missing, not a version or already complete.
 */
export function parseVersionInput(db: DatabaseReader, input: Record<string, unknown>, mode: IssueWorkMode): { versionName: string | null; parentIssueId: string | null } {
  const hasVersion = present(input.versionName);
  const hasParent = present(input.parentIssueKey);
  if (hasVersion && hasParent) throw new DomainError("invalid_version_input", "bad_request");
  if (hasVersion) {
    if (mode !== "production_analysis") throw new DomainError("version_requires_production_analysis", "bad_request");
    const versionName = parseVersionName(input.versionName);
    if (!versionName) throw new DomainError("invalid_version_name", "bad_request");
    if (db.select({ id: issues.id }).from(issues).where(eq(issues.versionName, versionName)).limit(1).all().length) throw new DomainError("version_name_exists", "conflict");
    return { versionName, parentIssueId: null };
  }
  if (!hasParent) return { versionName: null, parentIssueId: null };
  if (!canModifyIssueCode(issueScopeForWorkMode(mode).environmentKind)) throw new DomainError("version_child_requires_development", "bad_request");
  const parentKey = parseIssueKey(text(input.parentIssueKey, "parent_issue_key", 64).trim());
  const [parent] = parentKey ? db.select().from(issues).where(eq(issues.key, parentKey)).limit(1).all() : [];
  if (!parent?.versionName || parent.resolvedAt) throw new DomainError("version_parent_unavailable", "conflict");
  return { versionName: null, parentIssueId: parent.id };
}

/**
 * Approve a child Issue at the content revision the approver saw. One conditional update, so a concurrent
 * content edit either lands first (and the approval is refused as stale) or makes this approval stale.
 */
export function approveVersionChild(db: Database, issueId: string, approverSubject: string, contentRevision: number): void {
  const approved = db
    .update(issues)
    .set({ approvedBySubject: approverSubject, approvedAt: new Date(), approvedContentRevision: sql`${issues.contentRevision}` })
    .where(and(eq(issues.id, issueId), eq(issues.contentRevision, contentRevision), isNotNull(issues.parentIssueId), isNull(issues.resolvedAt)))
    .returning({ id: issues.id })
    .all();
  if (approved.length) return;
  const [current] = db.select({ parentIssueId: issues.parentIssueId, resolvedAt: issues.resolvedAt }).from(issues).where(eq(issues.id, issueId)).limit(1).all();
  if (!current?.parentIssueId || current.resolvedAt) throw new DomainError("version_approval_not_allowed", "conflict");
  throw new DomainError("issue_content_changed", "conflict");
}

/** The version facts an Agent round needs; undefined for Issues outside a version. */
export function versionPromptContext(
  reader: DatabaseReader,
  issue: { versionName: string | null; parentIssueId: string | null; contentRevision: number; approvedContentRevision: number | null },
): string | undefined {
  if (issue.versionName) {
    const branch = versionBranchName(issue.versionName);
    return [
      `Version: this is the main Issue of version ${issue.versionName}. It plans the version from production code and evidence and changes no code; child Issues make the changes.`,
      `The version branch ${branch} is created in a repository when the first child is merged there; children branch from it where origin has it and from production elsewhere. Do not create or push it.`,
      "Help the user plan the version's requirements and their order; the user creates the child Issues and merges them.",
    ].join("\n");
  }
  if (!issue.parentIssueId) return undefined;
  const [parent] = reader.select({ key: issues.key, versionName: issues.versionName }).from(issues).where(eq(issues.id, issue.parentIssueId)).limit(1).all();
  if (!parent?.versionName) return undefined;
  const approved = issue.approvedContentRevision !== null && issue.approvedContentRevision === issue.contentRevision;
  return [
    `Version: this Issue is a child of version ${parent.versionName} (main Issue ${parent.key}). Each repository's baseline is origin/${versionBranchName(parent.versionName)} where origin has it and production elsewhere (see the recorded baselines).`,
    `To update from the version branch (other children's merged work, or before merging again after a conflict), use workspace sync with source "version" and, when it reports diverged tips and the user authorizes it, merge with those tips and the same source.`,
    `After such an update, this Issue's own change starts at the merge base of its branch tip and origin/${versionBranchName(parent.versionName)} (git merge-base HEAD origin/${versionBranchName(parent.versionName)}); review and compare from there, since the recorded baseline would also include other children's merged work.`,
    approved
      ? "Approval: the current content is approved. Implement it."
      : "Approval: the current content is not approved yet. Analyze and propose the change only; do not edit code until it is approved.",
  ].join("\n");
}

type IssueRow = typeof issues.$inferSelect;
type RepositoryRow = typeof issueRepositories.$inferSelect;

/** The rows a version's merge state derives from, read in one snapshot. */
export interface VersionRows {
  branch: string;
  children: Array<{ key: string; repositories: RepositoryRow[] }>;
  /** Repository catalog names by URL. */
  names: ReadonlyMap<string, string>;
}

export function loadVersionRows(reader: DatabaseReader, mainIssueId: string): VersionRows | undefined {
  const [main] = reader.select({ versionName: issues.versionName }).from(issues).where(eq(issues.id, mainIssueId)).limit(1).all();
  if (!main?.versionName) return undefined;
  const children = reader.select({ id: issues.id, key: issues.key }).from(issues).where(eq(issues.parentIssueId, mainIssueId)).orderBy(issues.createdAt, issues.key).all();
  const rows = children.length
    ? reader
        .select()
        .from(issueRepositories)
        .where(
          inArray(
            issueRepositories.issueId,
            children.map(({ id }) => id),
          ),
        )
        .all()
    : [];
  return {
    branch: versionBranchName(main.versionName),
    children: children.map(({ id, key }) => ({ key, repositories: rows.filter((row) => row.issueId === id && row.workingBranch) })),
    names: new Map(
      reader
        .select({ url: repositories.url, name: repositories.name })
        .from(repositories)
        .all()
        .map(({ url, name }) => [url, name]),
    ),
  };
}

/** Squash commits of one child that no later revert names, newest first. */
function unrevertedMerges(history: readonly VersionBranchCommit[], childKey: string): VersionBranchCommit[] {
  const reverted = new Set(history.flatMap(({ reverts }) => reverts));
  return history.filter((commit) => commit.issue.includes(childKey) && commit.source.length > 0 && !commit.reverts.length && !reverted.has(commit.commit));
}

/**
 * Children of a production-based baseline branched before the version branch existed in that repository, so their
 * baselines bound the walk to the version's own commits without hiding any merge.
 */
function historyBounds(rows: VersionRows, url: string): string[] {
  return rows.children.flatMap(({ repositories: rowsOfChild }) => rowsOfChild.filter((row) => row.url === url && row.baseBranch !== rows.branch && row.commitBefore).map((row) => row.commitBefore!));
}

/**
 * `included` says that every non-merge commit of the tip is reachable from the version branch or from the tip of the
 * child's newest merge: the child updated from the version branch (or fast-forwarded to it) without new work.
 */
function repositoryMergeState(merges: readonly VersionBranchCommit[], row: RepositoryRow, tip: string | null, included: boolean): VersionMergeState {
  if (tip !== null && merges.some(({ source }) => source.includes(tip))) return "merged";
  if (tip !== null && tip === row.commitBefore) return "unchanged";
  // An unreadable branch tip cannot be compared; the merges alone still say whether the child is in the version.
  if (tip === null) return merges.length ? "merged" : "unmerged";
  if (included) return merges.length ? "merged" : "unchanged";
  return merges.length ? "outdated" : "unmerged";
}

/**
 * Unchanged while no repository has a commit of its own; merged only when every repository with commits holds its
 * current tip; outdated when some of its work is merged.
 */
function childMergeState(states: readonly VersionMergeState[]): VersionMergeState {
  const changed = states.filter((state) => state !== "unchanged");
  if (!changed.length) return "unchanged";
  if (changed.every((state) => state === "unmerged")) return "unmerged";
  return changed.every((state) => state === "merged") ? "merged" : "outdated";
}

/** A child's branch tip for display; a store that fails validation leaves the tip unknown rather than failing the page. */
async function readDisplayTip(stateRoot: string, childKey: string, row: RepositoryRow): Promise<{ store: string; tip: string } | null> {
  try {
    const store = await developmentRepositoryStorePath(stateRoot, childKey, row.url, { readOnly: true });
    return { store, tip: await readIssueBranchCommit(store, row.workingBranch!) };
  } catch {
    return null;
  }
}

/** Whether a tip adds no commit of its own beyond the version branch and its newest merge; unknown counts as no. */
async function includedInVersion(store: string, tip: string, versionTip: string, merges: readonly VersionBranchCommit[]): Promise<boolean> {
  try {
    return (await countIssueCommits(store, tip, [versionTip, ...(merges[0]?.source ?? [])], { noMerges: true })) === 0;
  } catch {
    return false;
  }
}

/**
 * The version facts an Issue detail shows, from local Git only: the mirror's copy of the version branch and the
 * children's private branch tips. `subject` is a child of the version whose own merge facts are included.
 */
export async function readVersionMerges(stateRoot: string, rows: VersionRows, subject?: { key: string; commitSubject: string; pushAs: string }): Promise<IssueVersion> {
  const worktrees = new WorktreeManager(stateRoot);
  const urls = [...new Set(rows.children.flatMap(({ repositories: rowsOfChild }) => rowsOfChild.map(({ url }) => url)))];
  const histories = new Map<string, { tip: string; commits: VersionBranchCommit[] } | null>();
  for (const url of urls) histories.set(url, await worktrees.versionBranchHistory(url, rows.branch, historyBounds(rows, url)));
  // Children are independent Git reads; a few at a time bounds the processes one page starts. pMap keeps their order.
  const reads = await pMap(
    rows.children,
    async (child) => {
      const states: VersionMergeState[] = [];
      const details: NonNullable<IssueVersion["merge"]>["repositories"] = [];
      for (const row of child.repositories) {
        const history = histories.get(row.url) ?? null;
        const merges = history ? unrevertedMerges(history.commits, child.key) : [];
        const read = await readDisplayTip(stateRoot, child.key, row);
        const included = Boolean(read && history && (await includedInVersion(read.store, read.tip, history.tip, merges)));
        const state = repositoryMergeState(merges, row, read?.tip ?? null, included);
        states.push(state);
        if (child.key === subject?.key)
          details.push({
            repository: rows.names.get(row.url) ?? row.url,
            baseBranch: row.baseBranch,
            baseCommit: row.commitBefore,
            // Commits the child took in from the version branch are the version's, not its own.
            commits: read && row.commitBefore ? await countIssueCommits(read.store, read.tip, [row.commitBefore, ...(history ? [history.tip] : [])]) : null,
            state,
            createsBranch: history === null,
          });
      }
      return { key: child.key, state: childMergeState(states), details };
    },
    { concurrency: 4 },
  );
  const merged = subject && reads.find(({ key }) => key === subject.key);
  const childKeys = rows.children.map(({ key }) => key);
  return {
    branch: rows.branch,
    children: Object.fromEntries(reads.map(({ key, state }) => [key, state])),
    branches: urls.map((url) => {
      const history = histories.get(url) ?? null;
      return { repository: rows.names.get(url) ?? url, created: history !== null, merges: history ? childKeys.reduce((count, key) => count + unrevertedMerges(history.commits, key).length, 0) : 0 };
    }),
    ...(merged ? { merge: { subject: subject.commitSubject, pushAs: subject.pushAs, repositories: merged.details } } : {}),
  };
}

/** The squash commit subject: feat or fix by the child's type, its services, title and key. */
function versionCommitSubject(reader: DatabaseReader, child: IssueRow, kind: "merge" | "revert"): string {
  const keys = issueServiceIds(reader, child).map((id) => reader.select({ key: services.key }).from(services).where(eq(services.id, id)).limit(1).all()[0]?.key ?? id);
  // oxlint-disable-next-line no-control-regex -- A title becomes one subject line.
  const title = child.title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return `${kind === "revert" ? "revert" : child.type === "defect_fix" ? "fix" : "feat"}(${keys.join(",")}): ${title} [${child.key}]`;
}

/** What a child detail adds to the version facts: the next merge's subject and whose SSH key pushes it. */
export function versionChildSubject(reader: DatabaseReader, child: IssueRow): { key: string; commitSubject: string; pushAs: string } {
  const [owner] = reader
    .select({ subject: subjects.subject, displayName: subjects.displayName })
    .from(subjects)
    .where(eq(subjects.subject, credentialOwnerSubject(child)))
    .limit(1)
    .all();
  return { key: child.key, commitSubject: versionCommitSubject(reader, child, "merge"), pushAs: owner?.displayName ?? credentialOwnerSubject(child) };
}

/** Each unresolved version's children by key, for the version tree. */
async function readOpenVersionMerges(database: Database, stateRoot: string): Promise<Record<string, VersionMergeState>> {
  const versions = readSnapshot(database, (reader) =>
    reader
      .select({ id: issues.id })
      .from(issues)
      .where(and(isNotNull(issues.versionName), isNull(issues.resolvedAt)))
      .all()
      .map(({ id }) => loadVersionRows(reader, id))
      .filter((rows) => rows !== undefined),
  );
  const states: Record<string, VersionMergeState> = {};
  for (const rows of versions) Object.assign(states, (await readVersionMerges(stateRoot, rows)).children);
  return states;
}

/**
 * The version tree's reader. It walks every open child's Git state, so concurrent callers share computations: at most
 * one runs and one waits. A caller arriving while one runs joins the waiting one, which starts only after the running
 * one ends and so reflects every change made before the caller arrived.
 */
export function openVersionMergesReader(database: Database, stateRoot: string): () => Promise<Record<string, VersionMergeState>> {
  let running: Promise<Record<string, VersionMergeState>> | undefined;
  let waiting: Promise<Record<string, VersionMergeState>> | undefined;
  const start = () => {
    const current = readOpenVersionMerges(database, stateRoot).finally(() => {
      if (running === current) running = undefined;
    });
    running = current;
    return current;
  };
  return () => {
    if (waiting) return waiting;
    if (!running) return start();
    // Whatever the running one returns or throws, the waiting one starts after it.
    waiting = running
      .catch(() => undefined)
      .then(() => {
        waiting = undefined;
        return start();
      });
    return waiting;
  };
}

/**
 * The base for merging a child again: the tip its newest merge took, so only the commits after it apply and lines it
 * changed twice do not conflict with its own squash. Once the child has updated from the version branch past that
 * merge, Git's own merge base is the newer one.
 */
async function remergeBase(store: string, version: string, tip: string, previous: VersionBranchCommit | undefined): Promise<string | undefined> {
  const source = previous?.source[0];
  if (!previous || !source || !(await isIssueAncestor(store, source, tip))) return undefined;
  const base = await issueMergeBase(store, version, tip);
  return base && (await isIssueAncestor(store, previous.commit, base)) ? undefined : source;
}

const ownerRefusals = new Set(["user_git_ssh_credentials_required", "personal_git_ssh_url_required", "issue_credential_owner_inactive", "issue_developer_owner_required"]);

/** Credential and remote failures are the user's to fix, not server faults. */
function publicFailure(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof DomainError) return error;
  if (ownerRefusals.has(error.message)) return new DomainError(error.message, "conflict", { cause: error });
  if (error.message === "personal_git_fetch_failed") return new DomainError(error.message, "upstream", { cause: error });
  return error;
}

const pushFailures = new Set(["version_branch_moved", "version_push_failed", "version_mirror_update_failed"]);

/**
 * Merge a child into its version branch, or revert its merges, in every repository it changed. A merge names the
 * content revision the user saw, which must be the child's current and approved one; a revert needs only a child. One
 * squash commit per repository is built in the child's private store from the fetched version branch; any conflict
 * refuses the whole request before anything is pushed. Each repository is then pushed without force under the child's
 * credential owner's own SSH key and Git identity. Trailers name the child and the tip it merged (or the commits it
 * reverts), so repeating a request after a partial failure skips what already landed. The caller holds the child's
 * reservation and has reauthorized a developer.
 */
export async function pushVersionChild(
  database: Database,
  stateRoot: string,
  issueId: string,
  request: { operation: "merge"; contentRevision: number } | { operation: "revert" },
  onFailure: (error: unknown) => void,
): Promise<{ conflicts: string[] } | VersionPushOutcome> {
  const { operation } = request;
  const facts = readSnapshot(database, (reader) => {
    const [child] = reader.select().from(issues).where(eq(issues.id, issueId)).limit(1).all();
    if (!child?.parentIssueId) throw new DomainError("version_merge_not_allowed", "conflict");
    if (request.operation === "merge") {
      if (child.contentRevision !== request.contentRevision) throw new DomainError("issue_content_changed", "conflict");
      if (child.approvedContentRevision !== child.contentRevision) throw new DomainError("version_merge_requires_approval", "conflict");
    }
    const rows = loadVersionRows(reader, child.parentIssueId);
    if (!rows) throw new DomainError("version_merge_not_allowed", "conflict");
    const repositoryRows = reader.select().from(issueRepositories).where(eq(issueRepositories.issueId, child.id)).all();
    const owner = (() => {
      try {
        return issueCredentialOwner(reader, child);
      } catch (error) {
        throw publicFailure(error);
      }
    })();
    return { child, rows, repositoryRows, owner, subject: versionCommitSubject(reader, child, operation) };
  });
  const { child, rows, repositoryRows, owner } = facts;
  if (owner.user.role !== "developer") throw new DomainError("issue_developer_owner_required", "conflict");
  const state = repositoryRows.length ? classifyRepositoryState(repositoryRows) : "development_workspace";
  if (state !== "development_workspace" && state !== "development_snapshot") throw new DomainError("version_merge_not_allowed", "conflict");
  const identity = personGitIdentity(owner.user);
  const worktrees = new WorktreeManager(stateRoot);
  let git;
  try {
    git = await createPersonalGitEnvironment(
      owner.credentials,
      repositoryRows.map(({ url }) => url),
    );
  } catch (error) {
    throw publicFailure(error);
  }
  try {
    return await worktrees.withGitEnvironment(git.env, async () => {
      // Results keep the repository order whether a repository was skipped while planning or pushed afterwards.
      const results = new Map<number, VersionPushOutcome["repositories"][number]>();
      const conflicts: string[] = [];
      const plans: Array<{ index: number; repository: string; row: RepositoryRow; store: string; tree: string; parent: string; tracking: string | null; trailers: string[] }> = [];
      for (const [index, row] of repositoryRows.entries()) {
        const repository = rows.names.get(row.url) ?? row.url;
        const store = await developmentRepositoryStorePath(stateRoot, child.key, row.url);
        if (operation === "merge" && row.localPath && (await readIssueMergeHead(store, row.localPath))) throw new DomainError("workspace_git_merge_in_progress", "conflict");
        const tip = await readIssueBranchCommit(store, row.workingBranch!);
        const skip = (result: VersionPushResult) => results.set(index, { repository, result });
        if (operation === "merge" && tip === row.commitBefore) {
          skip("unchanged");
          continue;
        }
        const remote = await worktrees.fetchVersionBranch(row.url, rows.branch);
        // A baseline recorded on the version branch needs that branch; it is never recreated from production.
        if (!remote.tip && row.baseBranch === rows.branch) throw new DomainError("version_branch_missing", "conflict");
        const merges = remote.tip ? unrevertedMerges((await worktrees.versionBranchHistory(row.url, rows.branch, historyBounds(rows, row.url)))?.commits ?? [], child.key) : [];
        let tree: string | null;
        let trailers: string[];
        if (operation === "merge") {
          if (merges.some(({ source }) => source.includes(tip))) {
            skip("already_merged");
            continue;
          }
          if (!remote.tip && !row.commitBefore) throw new DomainError("version_merge_not_allowed", "conflict");
          // Without the branch on origin, the first merge creates it on the child's own production baseline.
          tree = remote.tip ? await mergeIssueTrees(store, remote.tip, tip, await remergeBase(store, remote.tip, tip, merges[0])) : await readIssueTree(store, tip);
          trailers = [`${versionTrailers.source}: ${tip}`];
        } else {
          if (!merges.length) {
            skip("unchanged");
            continue;
          }
          // Apply each merge's inverse, newest first, onto the current version branch.
          tree = remote.tip;
          for (const merge of merges) if (tree) tree = await mergeIssueTrees(store, tree, `${merge.commit}^`, merge.commit);
          trailers = merges.map(({ commit }) => `${versionTrailers.reverts}: ${commit}`);
        }
        const parent = remote.tip ?? row.commitBefore!;
        if (!tree) conflicts.push(repository);
        // A squash commit that changes nothing is never pushed: the child's work is already in the branch (it updated
        // from it after merging), or it has none of its own (it only fast-forwarded to it).
        else if (tree === (await readIssueTree(store, parent))) skip(operation === "merge" && merges.length ? "already_merged" : "unchanged");
        else plans.push({ index, repository, row, store, tree, parent, tracking: remote.tracking, trailers });
      }
      if (conflicts.length) return { conflicts };
      let changed = false;
      for (const { index, repository, ...plan } of plans) {
        try {
          const commit = await commitIssueTree(plan.store, plan.tree, plan.parent, [facts.subject, [`${versionTrailers.issue}: ${child.key}`, ...plan.trailers].join("\n")], identity);
          await worktrees.publishVersionBranch(plan.row.url, plan.store, commit, rows.branch, plan.tracking);
          changed = true;
          results.set(index, { repository, result: operation === "merge" ? "merged" : "reverted" });
        } catch (error) {
          if (error instanceof Error && error.message === "version_mirror_update_failed") changed = true;
          onFailure(error);
          results.set(index, { repository, result: "failed", error: error instanceof Error && pushFailures.has(error.message) ? error.message : "version_push_failed" });
        }
      }
      // Merge state is not in the summaries: advance every version member's detail so open pages re-read it.
      if (changed)
        database.transaction((transaction) => {
          transaction
            .update(issues)
            .set({ detailRevision: sql`${issues.detailRevision} + 1` })
            .where(or(eq(issues.id, child.parentIssueId!), eq(issues.parentIssueId, child.parentIssueId!)))
            .run();
          transaction.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, child.id)).run();
        });
      return { repositories: [...results.entries()].sort(([left], [right]) => left - right).map(([, result]) => result) };
    });
  } catch (error) {
    throw publicFailure(error);
  } finally {
    await git.close();
  }
}
