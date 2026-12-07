import "./overview.css";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { hasAdministratorAccess } from "../../../domain/contracts";
import { Segmented } from "../ui";
import { Dashboard } from "./Dashboard";
import { Statistics } from "./Statistics";
import { WorkspaceStorage } from "./WorkspaceStorage";
import { useApplicationResources } from "./ApplicationResources";
import type { ApplicationStream } from "./application-stream";
import type { IssueExecutionItem } from "../data/client";
import { defaultQueueScope, inQueueScope, type IssueListResource, type QueueStatusFilter } from "./issue-list";

type OverviewScope = "all" | "mine";

/** One screen: current counts, unresolved Issues beside period statistics, then workspace storage for administrators. */
export function OverviewView(props: {
  issues: IssueListResource;
  stream?: ApplicationStream | undefined;
  onSelectIssue: (issueKey: string) => void;
  /** Opens the queue with a count's status filter and the Issues it counted; `mine` opens it in the person's own scope. */
  onOpenQueue?: (filter: QueueStatusFilter, counted: readonly IssueExecutionItem[], mine: boolean) => void;
  onOpenVersions?: (mine: boolean) => void;
}) {
  const { currentUser } = useApplicationResources();
  const [scope, setScope] = createSignal<OverviewScope>("all");
  // The indicator follows the application stream instead of always claiming pushes arrive.
  const [live, setLive] = createSignal(false);
  onSettled(() => {
    const stream = props.stream;
    if (!stream) return;
    setLive(stream.live());
    const unsubscribe = stream.subscribe({ liveChange: setLive });
    return () => {
      unsubscribe();
    };
  });
  // "我的" is the queue scope the person's 工单 starts from (assigned to a developer, reported by product and test), so
  // every count opens a list that shows exactly what it counted. Workspace storage stays application-wide.
  const scopedIssues = createMemo(() => {
    const user = currentUser();
    const issues = props.issues.items();
    if (scope() === "all") return issues;
    const own = defaultQueueScope(user?.role);
    return issues.filter((issue) => inQueueScope(issue, own, user?.subject ?? ""));
  });
  return (
    <main class="overview-view ip-scrollbar" aria-label="首页">
      <div class="overview-layout">
        <header class="overview-header">
          <h1>运营总览</h1>
          <Segmented
            aria-label="工单范围"
            value={scope()}
            options={[
              { value: "all", label: "全部" },
              { value: "mine", label: "我的" },
            ]}
            onChange={setScope}
          />
          <span class={["overview-live", { offline: !live() }]} title={live() ? "工单和存储变化会自动推送到这里" : "推送连接未就绪，连上后会自动重新读取"}>
            {live() ? "实时更新" : "正在连接"}
          </span>
        </header>
        <Dashboard
          issues={scopedIssues()}
          loading={props.issues.loading()}
          onSelectIssue={props.onSelectIssue}
          onOpenQueue={(filter, counted) => props.onOpenQueue?.(filter, counted, scope() === "mine")}
          onOpenVersions={() => props.onOpenVersions?.(scope() === "mine")}
        />
        <Statistics issues={scopedIssues()} />
        {/* Disk use and reclamation are operations work; only administrators can act on them. */}
        <Show when={hasAdministratorAccess(currentUser())}>
          <WorkspaceStorage issues={props.issues.items()} stream={props.stream} />
        </Show>
      </div>
    </main>
  );
}
