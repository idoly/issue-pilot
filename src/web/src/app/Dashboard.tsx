import { Skeleton } from "../ui";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import { canApproveVersionChild, type IssueExecutionItem } from "../data/client";
import { ChevronRight } from "../ui/icons";
import { useApplicationResources } from "./ApplicationResources";
import { inQueueStatus, pendingApprovalCount, type QueueStatusFilter } from "./issue-list";
import { environmentName, executionState, localDateTime, relativeTime } from "./model";

function attentionRank(issue: IssueExecutionItem): number {
  const state = executionState(issue).key;
  return state === "failed" ? 0 : state === "running" || state === "preparing" ? 1 : 2;
}

/** A count that opens the 工单 queue with the same status filter; the queue applies the same rule. The tone colors a nonzero count. */
const queueCounts: Array<{ filter: QueueStatusFilter; label: string; tone: string }> = [
  { filter: "active", label: "活动工单", tone: "active" },
  { filter: "pending", label: "待确认", tone: "pending" },
  { filter: "running", label: "正在执行", tone: "running" },
  { filter: "failed", label: "执行失败", tone: "failed" },
  { filter: "unassigned", label: "未分配", tone: "unassigned" },
];

/**
 * The home page's live part: counts that open the matching queue, and the unresolved Issues, failures and running
 * work first. Product and developer users, who may approve version children, also see the approvals waiting.
 */
export function Dashboard(props: {
  issues: IssueExecutionItem[];
  loading: boolean;
  onSelectIssue: (issueKey: string) => void;
  /** Receives the counted Issues too, so the queue can pick a scope and a list that show them all. */
  onOpenQueue?: (filter: QueueStatusFilter, issues: IssueExecutionItem[]) => void;
  onOpenVersions?: () => void;
}) {
  const { catalog, currentUser } = useApplicationResources();
  // Unchanged rows keep their summary objects across list changes; a minute tick keeps "N 分钟前" truthful.
  const [minute, setMinute] = createSignal(Date.now());
  const minuteTimer = window.setInterval(() => setMinute(Date.now()), 60_000);
  onCleanup(() => window.clearInterval(minuteTimer));
  const activeIssues = createMemo(() => props.issues.filter((issue) => issue.status !== "resolved"));
  const focusIssues = createMemo(() =>
    activeIssues()
      .map((issue) => ({ issue, rank: attentionRank(issue), updatedAt: Date.parse(issue.updatedAt) }))
      .sort((left, right) => left.rank - right.rank || right.updatedAt - left.updatedAt)
      .map((row) => row.issue),
  );
  const counts = createMemo(
    () => Object.fromEntries(queueCounts.map(({ filter }) => [filter, props.issues.filter((issue) => inQueueStatus(issue, filter)).length])) as Record<QueueStatusFilter, number>,
  );
  const preparing = createMemo(() => activeIssues().filter((issue) => executionState(issue).key === "preparing").length);
  const approvals = createMemo(() => pendingApprovalCount(props.issues));
  const ready = () => !props.loading;

  return (
    <>
      <section class="dashboard-summary" aria-label="当前运营状态" aria-busy={props.loading ? "true" : "false"}>
        <For each={queueCounts}>
          {(count) => (
            <button
              type="button"
              class={["dashboard-kpi", { [count.tone]: ready() && counts()[count.filter] > 0 }]}
              title={`在工单列表中查看${count.label}`}
              onClick={() =>
                props.onOpenQueue?.(
                  count.filter,
                  props.issues.filter((issue) => inQueueStatus(issue, count.filter)),
                )
              }
            >
              <span>{count.label}</span>
              <strong>{ready() ? counts()[count.filter] : "–"}</strong>
              <Show when={count.filter === "running" && ready() && preparing() > 0}>
                <small>含 {preparing()} 个环境准备中</small>
              </Show>
            </button>
          )}
        </For>
        <Show when={canApproveVersionChild(currentUser()?.role)}>
          <button type="button" class={["dashboard-kpi", { pending: ready() && approvals() > 0 }]} title="在版本中查看待批准的子工单" onClick={() => props.onOpenVersions?.()}>
            <span>待批准</span>
            <strong>{ready() ? approvals() : "–"}</strong>
          </button>
        </Show>
      </section>
      <section class="overview-card dashboard-attention" aria-label="未解决工单">
        <header class="overview-card-header">
          <h2>未解决工单</h2>
          <span>失败和执行中优先，其余按最近更新</span>
        </header>
        <Show
          when={!props.loading}
          fallback={
            <div class="dashboard-loading">
              <Skeleton active paragraph={{ rows: 6 }} />
            </div>
          }
        >
          <Show when={focusIssues().length} fallback={<div class="dashboard-empty">当前没有未解决工单</div>}>
            <div class="dashboard-attention-list ip-scrollbar" role="list" aria-label="未解决工单列表" tabindex={0}>
              <For each={focusIssues()} keyed={(row) => row.id}>
                {(issue) => {
                  const state = () => executionState(issue());
                  return (
                    <div role="listitem">
                      <button type="button" class="dashboard-attention-item" onClick={() => props.onSelectIssue(issue().id)}>
                        <span class={`execution-state ${state().key}`}>
                          <i />
                          {state().label}
                        </span>
                        <div class="dashboard-attention-title">
                          <strong title={issue().title}>{issue().title}</strong>
                          <span>
                            <code>{issue().id}</code> · {issue().service.name} · {environmentName(catalog().environments, issue().environmentKey)}
                          </span>
                        </div>
                        <span class="dashboard-assignee" title={issue().assignee ?? "未分配"}>
                          <i aria-hidden="true">{(issue().assignee ?? "未").slice(0, 1)}</i>
                          {issue().assignee ?? "未分配"}
                        </span>
                        <time datetime={issue().updatedAt} title={localDateTime(issue().updatedAt)}>
                          {relativeTime(issue().updatedAt, minute())}
                        </time>
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </section>
    </>
  );
}
