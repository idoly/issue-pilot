import "./overview.css";
import { createMemo, createSignal } from "solid-js";
import { Segmented } from "../ui";
import { Dashboard } from "./Dashboard";
import { Statistics } from "./Statistics";
import { WorkspaceStorage } from "./WorkspaceStorage";
import { useApplicationResources } from "./ApplicationResources";
import type { ApplicationStream } from "./application-stream";
import type { IssueListResource } from "./issue-list";

type OverviewScope = "all" | "mine";

/** One screen: current counts, Issues needing attention beside period statistics, then workspace storage. */
export function OverviewView(props: { issues: IssueListResource; stream?: ApplicationStream | undefined; onSelectIssue: (issueKey: string) => void }) {
  const { currentUser } = useApplicationResources();
  const [scope, setScope] = createSignal<OverviewScope>("all");
  // "我的" covers Issues the person handles or reported; workspace storage stays application-wide.
  const scopedIssues = createMemo(() => {
    const subject = currentUser()?.subject;
    const issues = props.issues.items();
    return scope() === "all" ? issues : issues.filter((issue) => issue.assigneeSubject === subject || issue.reporterSubject === subject);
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
          <span class="overview-live" title="工单和存储变化会自动推送到这里">
            实时更新
          </span>
        </header>
        <Dashboard issues={scopedIssues()} loading={props.issues.loading()} loadError={props.issues.error()} onSelectIssue={props.onSelectIssue} />
        <Statistics issues={scopedIssues()} />
        <WorkspaceStorage issues={props.issues.items()} stream={props.stream} />
      </div>
    </main>
  );
}
