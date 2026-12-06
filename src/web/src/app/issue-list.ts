import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { errorMessage, listIssues, type IssueDetail, type IssueExecutionItem, type IssueListItem } from "../data/client";
import { createLatestTask } from "../data/latest";
import type { ApplicationStream, IssueListChange } from "./application-stream";

/** Queue scopes relative to the current user. Pins remain assignee-only regardless of scope. */
export const QUEUE_SCOPES = ["assigned", "reported", "cc", "all"] as const;
export type QueueScope = (typeof QUEUE_SCOPES)[number];
export type QueueMembership = Pick<IssueListItem, "assigneeSubject" | "reporterSubject" | "ccSubjects">;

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

interface IssueEntity {
  summary: IssueExecutionItem;
  summaryRead: number;
  detail?: IssueDetail;
}

function reuseSummary(previous: IssueExecutionItem | undefined, summary: IssueExecutionItem): IssueExecutionItem {
  return previous?.revision === summary.revision ? previous : summary;
}

function summaryFromDetail(detail: IssueDetail): IssueExecutionItem {
  return {
    id: detail.id,
    title: detail.title,
    priority: detail.priority,
    type: detail.type,
    status: detail.status,
    assignee: detail.assignee,
    assigneeSubject: detail.assigneeSubject,
    reporterSubject: detail.reporterSubject,
    ccSubjects: detail.ccSubjects,
    service: detail.service,
    environmentKey: detail.environmentKey,
    revision: detail.revision,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    workspaceStatus: detail.workspace.status,
    agentRunning: detail.agentRunning,
    resolvedAt: detail.resolvedAt,
    versionName: detail.versionName,
    parentId: detail.parentId,
    dependsOn: detail.dependsOn,
    contentRevision: detail.contentRevision,
    approval: detail.approval,
  };
}

/**
 * One application-owned entity map for the queue, overview, statistics and selected detail.
 * Summaries and details of the same Issue share an entry; the server revision decides when
 * the detail must be refetched, so views do not maintain parallel copies.
 *
 * The application stream keeps it current: each connection's `ready` re-reads the list, and changed
 * summaries are applied as they arrive. Without a stream (tests) only explicit refreshes update it.
 */
export function createIssueList(active: Accessor<boolean> = () => true, stream?: ApplicationStream) {
  const [entities, setEntities] = createSignal<ReadonlyMap<string, IssueEntity>>(new Map(), { equals: false });
  let previousItems: IssueExecutionItem[] = [];
  const items = createMemo(() => {
    const next = [...entities().values()].map(({ summary }) => summary);
    // Detail-only updates keep the same summary objects; a stable array prevents list effects from re-running.
    if (next.length === previousItems.length && next.every((item, index) => item === previousItems[index])) return previousItems;
    previousItems = next;
    return next;
  });
  const [loading, setLoading] = createSignal(true);
  const [refreshing, setRefreshing] = createSignal(false);
  const [error, setError] = createSignal("");
  const latest = createLatestTask();
  let nextRead = 0;
  const [listVersion, setListVersion] = createSignal(0);
  // Read numbers of pushed removals: a list read that began earlier must not bring the Issue back.
  const removedAt = new Map<string, number>();
  let disposed = false;
  const cancel = () => {
    latest.cancel();
    setRefreshing(false);
  };
  const refresh = async () => {
    if (disposed) return;
    const request = latest.begin();
    const read = ++nextRead;
    setRefreshing(true);
    try {
      const values = await listIssues(request.signal);
      if (!request.isCurrent()) return;
      setEntities((previous) => {
        const next = new Map<string, IssueEntity>();
        for (const summary of values) {
          if ((removedAt.get(summary.id) ?? 0) > read) continue;
          const entity = previous.get(summary.id);
          next.set(summary.id, entity && entity.summaryRead > read ? entity : { summary: reuseSummary(entity?.summary, summary), summaryRead: read, detail: entity?.detail });
        }
        // A detail published while this older sample was in flight (for example an Issue created meanwhile)
        // is newer than the list snapshot; keep it instead of dropping the selected Issue.
        for (const [id, entity] of previous) if (!next.has(id) && entity.summaryRead > read) next.set(id, entity);
        return next;
      });
      for (const [id, removedRead] of removedAt) if (removedRead < read) removedAt.delete(id);
      // A push applied while this sample was in flight is newer; finishing late must not move freshness back.
      setListVersion((version) => Math.max(version, read));
      setError("");
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (request.isCurrent()) {
        setLoading(false);
        setRefreshing(false);
      }
      request.finish();
    }
  };
  createEffect(active, (visible) => {
    if (visible) void refresh();
    else cancel();
  });
  // A pushed summary is newer than any list read already in flight, so it takes a later read number.
  const apply = ({ changed, removed }: IssueListChange) => {
    if (disposed) return;
    const read = ++nextRead;
    for (const id of removed) removedAt.set(id, read);
    setEntities((previous) => {
      const next = new Map<string, IssueEntity>();
      // New Issues are the newest; keep the list's newest-first order without waiting for a full read.
      for (const summary of changed) if (!previous.has(summary.id)) next.set(summary.id, { summary, summaryRead: read });
      for (const [id, entity] of previous) {
        if (removed.includes(id)) continue;
        const summary = changed.find((candidate) => candidate.id === id);
        next.set(id, summary ? { summary: reuseSummary(entity.summary, summary), summaryRead: read, detail: entity.detail } : entity);
      }
      return next;
    });
    setListVersion(read);
  };
  const unsubscribe = stream?.subscribe({ ready: () => void refresh(), issues: apply });
  onCleanup(() => {
    disposed = true;
    unsubscribe?.();
    cancel();
  });
  const clearDetail = (id: string) => {
    setEntities((previous) => {
      const entity = previous.get(id);
      if (!entity?.detail) return previous;
      const next = new Map(previous);
      next.set(id, { summary: entity.summary, summaryRead: entity.summaryRead });
      return next;
    });
  };
  return {
    items,
    listVersion,
    summary: (id: string) => entities().get(id)?.summary,
    detail: (id: string) => entities().get(id)?.detail,
    beginDetailRead() {
      const read = ++nextRead;
      return {
        hasNewerList: () => listVersion() > read,
        publish(detail: IssueDetail) {
          if (disposed) return;
          const newerList = listVersion() > read;
          setEntities((previous) => {
            const entity = previous.get(detail.id);
            if (!entity && newerList) return previous;
            const next = new Map(previous);
            // Both projections contain these fields. An earlier request may not roll back a later read.
            if (entity && entity.summaryRead > read) next.set(detail.id, { ...entity, detail });
            else next.set(detail.id, { summary: reuseSummary(entity?.summary, summaryFromDetail(detail)), summaryRead: read, detail });
            return next;
          });
        },
      };
    },
    clearDetail,
    loading,
    refreshing,
    error,
    refresh,
    created(issue: IssueExecutionItem) {
      if (disposed) return;
      cancel();
      const read = ++nextRead;
      setEntities((previous) => {
        const next = new Map<string, IssueEntity>();
        const detail = previous.get(issue.id)?.detail;
        next.set(issue.id, { summary: issue, summaryRead: read, detail });
        for (const [id, entity] of previous) if (id !== issue.id) next.set(id, entity);
        return next;
      });
      void refresh();
    },
  };
}

export type IssueListResource = ReturnType<typeof createIssueList>;
