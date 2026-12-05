import { Skeleton } from "../ui";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import { isIssueActive, type IssueExecutionItem } from "../data/client";
import { ChevronRight } from "../ui/icons";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { environmentName, executionState, localDateTime, relativeTime } from "./model";

function attentionRank(issue: IssueExecutionItem): number {
  const state = executionState(issue).key;
  return state === "failed" ? 0 : state === "running" || state === "preparing" ? 1 : 2;
}

/** The home page's live part: current counts and the unresolved Issues that need someone, failures first. */
export function Dashboard(props: { issues: IssueExecutionItem[]; loading: boolean; loadError: string; onSelectIssue: (issueKey: string) => void }) {
  const { catalog } = useApplicationResources();
  // Rows keep the same summary objects between samples; a minute tick keeps "N 分钟前" truthful.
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
  const running = createMemo(() => activeIssues().filter(isIssueActive).length);
  const preparing = createMemo(() => activeIssues().filter((issue) => executionState(issue).key === "preparing").length);
  const failed = createMemo(() => activeIssues().filter((issue) => issue.workspaceStatus === "failed").length);
  const unassigned = createMemo(() => activeIssues().filter((issue) => !issue.assigneeSubject).length);
  const ready = () => !props.loading && (!props.loadError || props.issues.length > 0);

  return (
    <>
      <section class="dashboard-summary" aria-label="当前运营状态" aria-busy={props.loading ? "true" : "false"}>
        <div class="dashboard-kpi">
          <span>活动工单</span>
          <strong>{ready() ? activeIssues().length : "–"}</strong>
        </div>
        <div class={["dashboard-kpi", { running: ready() && running() > 0 }]}>
          <span>正在执行</span>
          <strong>{ready() ? running() : "–"}</strong>
          <Show when={ready() && preparing() > 0}>
            <small>含 {preparing()} 个环境准备中</small>
          </Show>
        </div>
        <div class={["dashboard-kpi", { failed: ready() && failed() > 0 }]}>
          <span>执行失败</span>
          <strong>{ready() ? failed() : "–"}</strong>
        </div>
        <div class={["dashboard-kpi", { unassigned: ready() && unassigned() > 0 }]}>
          <span>未分配</span>
          <strong>{ready() ? unassigned() : "–"}</strong>
        </div>
      </section>
      <section class="overview-card dashboard-attention" aria-label="需要关注">
        <header class="overview-card-header">
          <h2>需要关注</h2>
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
          <Show when={props.loadError}>
            <div class="dashboard-error" role="alert">
              {errorText(props.loadError)}
            </div>
          </Show>
          <Show when={!props.loadError || props.issues.length > 0}>
            <Show when={focusIssues().length} fallback={<div class="dashboard-empty">当前没有未解决工单</div>}>
              <div class="dashboard-attention-list ip-scrollbar" role="list" aria-label="待处理工单" tabindex={0}>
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
        </Show>
      </section>
    </>
  );
}
