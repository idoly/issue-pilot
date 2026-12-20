import { createMemo, createSignal, onCleanup } from "solid-js";
import { isIssueActive, type IssueExecutionItem, type UserRole } from "../data/client";
import type { ApplicationStream } from "./application-stream";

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
