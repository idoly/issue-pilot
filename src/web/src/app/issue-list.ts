import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { isIssueActive, loadVersionMerges, type IssueExecutionItem, type UserRole, type VersionMergeState } from "../data/client";
import { createLatestTask } from "../data/latest";
import type { ApplicationStream } from "./application-stream";
import { errorText } from "./error-text";

/** Queue scopes relative to the current user. Pins remain assignee-only regardless of scope. */
export const QUEUE_SCOPES = ["assigned", "reported", "cc", "all"] as const;
export type QueueScope = (typeof QUEUE_SCOPES)[number];
export type QueueMembership = Pick<IssueExecutionItem, "assigneeSubject" | "reporterSubject" | "ccSubjects" | "status" | "workspaceStatus" | "agentRunning">;

/** The queue's status filter. Besides business status it names the unresolved Issues the home page counts. */
export const QUEUE_STATUSES = ["active", "pending", "running", "failed", "unassigned", "resolved", "all"] as const;
export type QueueStatusFilter = (typeof QUEUE_STATUSES)[number];

/** One rule for the queue's status filter and the home page's counts, so a count opens exactly its Issues. */
export function inQueueStatus(issue: QueueMembership, filter: QueueStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "resolved") return issue.status === "resolved";
  if (issue.status === "resolved") return false;
  if (filter === "pending") return issue.status === "pending";
  if (filter === "running") return isIssueActive(issue);
  if (filter === "failed") return issue.workspaceStatus === "failed";
  if (filter === "unassigned") return !issue.assigneeSubject;
  return true;
}

/** Where a person's 工单 queue starts: developers from the Issues assigned to them, product and test from those they reported. */
export function defaultQueueScope(role: UserRole | undefined): QueueScope {
  return role === "product" || role === "test" ? "reported" : "assigned";
}

export function inQueueScope(issue: QueueMembership, scope: QueueScope, subject: string): boolean {
  if (scope === "all") return true;
  if (scope === "assigned") return issue.assigneeSubject === subject;
  if (scope === "reported") return issue.reporterSubject === subject;
  return issue.ccSubjects.includes(subject);
}

/** Opening an Issue from outside the queue keeps the current scope if it contains the Issue, never the identity. */
export function queueScopeContaining(issue: QueueMembership, subject: string, current: QueueScope): QueueScope {
  if (inQueueScope(issue, current, subject)) return current;
  return QUEUE_SCOPES.find((scope) => inQueueScope(issue, scope, subject)) ?? "all";
}

type VersionMember = Pick<IssueExecutionItem, "id" | "createdAt" | "dependsOn">;

/**
 * A version's children, upstream first: a topological order of their dependencies on each other, ties by
 * creation time. Edges to Issues outside the given children are ignored; a cycle (which the server refuses)
 * keeps the remaining children in creation order instead of dropping them.
 */
export function orderVersionChildren<T extends VersionMember>(children: readonly T[]): T[] {
  const byCreation = [...children].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const rank = new Map(byCreation.map((child, index) => [child.id, index]));
  const waiting = new Map(byCreation.map((child) => [child.id, new Set(child.dependsOn.filter((id) => id !== child.id && rank.has(id)))]));
  const ordered: T[] = [];
  const placed = new Set<string>();
  let ready = byCreation.filter((child) => !waiting.get(child.id)!.size);
  while (ready.length) {
    const next = ready.shift()!;
    ordered.push(next);
    placed.add(next.id);
    for (const child of byCreation) {
      const upstream = waiting.get(child.id)!;
      if (placed.has(child.id) || !upstream.delete(next.id) || upstream.size) continue;
      ready = [...ready, child].sort((left, right) => rank.get(left.id)! - rank.get(right.id)!);
    }
  }
  return ordered.length === byCreation.length ? ordered : ordered.concat(byCreation.filter((child) => !placed.has(child.id)));
}

/** Versions in list order: each main Issue (it carries the version name) with its children in dependency order. */
export function versionTree(items: readonly IssueExecutionItem[]): Array<{ main: IssueExecutionItem; children: IssueExecutionItem[] }> {
  const childrenByParent = new Map<string, IssueExecutionItem[]>();
  for (const item of items) if (item.parentId) childrenByParent.set(item.parentId, [...(childrenByParent.get(item.parentId) ?? []), item]);
  return items.filter((item) => item.versionName).map((main) => ({ main, children: orderVersionChildren(childrenByParent.get(main.id) ?? []) }));
}

/** A version's services: its main Issue's entry service, then its children's, without repeats. */
export function versionServices(main: Pick<IssueExecutionItem, "service">, children: ReadonlyArray<Pick<IssueExecutionItem, "service">>): Array<{ key: string; name: string }> {
  const services = new Map([main, ...children].map(({ service }) => [service.key, service]));
  return [...services.values()];
}

/** Children whose work is in the version branch, including those with newer commits not merged yet. */
export function mergedChildCount(children: ReadonlyArray<Pick<IssueExecutionItem, "id">>, merges: Readonly<Record<string, VersionMergeState>>): number {
  return children.filter(({ id }) => merges[id] === "merged" || merges[id] === "outdated").length;
}

/**
 * The version tree's child merge states. They are not in the summaries, so they are read again whenever a version
 * member's summary revision changes (a merge or revert advances every member's detail revision). A failed read keeps
 * the last states and reports the error.
 */
export function createVersionMerges(items: () => readonly IssueExecutionItem[], enabled: () => boolean) {
  const [merges, setMerges] = createSignal<Readonly<Record<string, VersionMergeState>>>();
  const [error, setError] = createSignal("");
  const task = createLatestTask();
  const memberRevisions = createMemo(() =>
    enabled()
      ? items()
          .filter((item) => item.versionName || item.parentId)
          .map((item) => `${item.id}:${item.revision}`)
          .join(",")
      : undefined,
  );
  createEffect(memberRevisions, (members) => {
    if (!members) {
      task.cancel();
      if (members === "") setMerges({});
      return;
    }
    const request = task.begin();
    void loadVersionMerges(request.signal)
      .then((states) => {
        if (!request.isCurrent()) return;
        setMerges(states);
        setError("");
      })
      .catch((failure: unknown) => {
        if (request.isCurrent()) setError(errorText(failure));
      })
      .finally(() => request.finish());
  });
  onCleanup(() => task.cancel());
  return { merges, error };
}

/** Unresolved children whose current content still needs an approval, never approved or changed since. */
export function pendingApprovalCount(children: ReadonlyArray<Pick<IssueExecutionItem, "status" | "approval">>): number {
  return children.filter((child) => child.status !== "resolved" && (child.approval?.state === "pending" || child.approval?.state === "stale")).length;
}

function reuseSummary(previous: IssueExecutionItem | undefined, summary: IssueExecutionItem): IssueExecutionItem {
  return previous?.revision === summary.revision ? previous : summary;
}

/**
 * The application's Issue list for the queue, overview, statistics and selected-detail freshness. The
 * application stream is its only source: each connection's snapshot replaces it and pushed changes apply
 * in arrival order, so no read can race a push. Summaries whose revision is unchanged keep their object,
 * so rows and list effects see stable identities. It is loading until the first snapshot; when the
 * connection is lost it keeps the last list until the next snapshot replaces it.
 */
export function createIssueList(stream: ApplicationStream) {
  const [summaries, setSummaries] = createSignal<ReadonlyMap<string, IssueExecutionItem>>(new Map());
  const [loading, setLoading] = createSignal(true);
  // A failed connection since the last snapshot, so a list still loading can say it is reconnecting.
  const [retrying, setRetrying] = createSignal(false);
  let previousItems: IssueExecutionItem[] = [];
  const items = createMemo(() => {
    const next = [...summaries().values()];
    // A snapshot or push that changed nothing keeps the same array, so list effects do not re-run.
    if (next.length === previousItems.length && next.every((item, index) => item === previousItems[index])) return previousItems;
    previousItems = next;
    return next;
  });
  const unsubscribe = stream.subscribe({
    snapshot(issues) {
      setSummaries((previous) => new Map(issues.map((summary) => [summary.id, reuseSummary(previous.get(summary.id), summary)])));
      setLoading(false);
      setRetrying(false);
    },
    retry() {
      setRetrying(true);
    },
    issues({ changed, removed }) {
      setSummaries((previous) => {
        const next = new Map<string, IssueExecutionItem>();
        // New Issues are the newest; keep the list's newest-first order without waiting for a snapshot.
        for (const summary of changed) if (!previous.has(summary.id)) next.set(summary.id, summary);
        for (const [id, summary] of previous) {
          if (removed.includes(id)) continue;
          const update = changed.find((candidate) => candidate.id === id);
          next.set(id, update ? reuseSummary(summary, update) : summary);
        }
        return next;
      });
    },
  });
  onCleanup(unsubscribe);
  return {
    items,
    loading,
    retrying,
    summary: (id: string) => summaries().get(id),
    /** Lists an Issue this page just created before its push arrives; a pushed summary is never replaced. */
    created(issue: IssueExecutionItem) {
      setSummaries((previous) => (previous.has(issue.id) ? previous : new Map([[issue.id, issue], ...previous])));
    },
  };
}

export type IssueListResource = ReturnType<typeof createIssueList>;
