import { Dashboard } from "./Dashboard";
import { Statistics } from "./Statistics";
import type { ApplicationStream } from "./application-stream";
import type { IssueListResource } from "./issue-list";

export function OverviewView(props: { issues: IssueListResource; stream?: ApplicationStream | undefined; onSelectIssue: (issueKey: string) => void }) {
  return (
    <main class="overview-view" aria-label="首页">
      <Dashboard
        issues={props.issues.items()}
        loading={props.issues.loading()}
        loadError={props.issues.error()}
        refreshing={props.issues.refreshing()}
        onRefresh={props.issues.refresh}
        onSelectIssue={props.onSelectIssue}
      />
      <Statistics issues={props.issues.items()} stream={props.stream} />
    </main>
  );
}
