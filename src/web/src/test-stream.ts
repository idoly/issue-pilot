import type { ApplicationStream, ApplicationStreamListener, IssueListChange } from "./app/application-stream";
import type { IssueExecutionItem } from "./data/client";
import { EventSourceMock } from "./test-setup";

/** An application stream the test drives directly: `snapshot` starts a connection, `push` delivers changed summaries. */
export function fakeStream() {
  const listeners = new Set<ApplicationStreamListener>();
  let live = false;
  const stream: ApplicationStream = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    live: () => live,
    dispose() {},
  };
  const setLive = (value: boolean) => {
    live = value;
    listeners.forEach((listener) => listener.liveChange?.(value));
  };
  return {
    stream,
    listeners,
    snapshot: (issues: IssueExecutionItem[]) => {
      listeners.forEach((listener) => listener.snapshot?.(issues));
      setLive(true);
    },
    push: (change: IssueListChange) => listeners.forEach((listener) => listener.issues?.(change)),
    workspaceStats: () => listeners.forEach((listener) => listener.workspaceStats?.()),
    retry: () => listeners.forEach((listener) => listener.retry?.()),
    setLive,
  };
}

/** The page's open application stream connection. */
export const applicationEvents = () => EventSourceMock.instances.filter((source) => source.url === "/api/events" && !source.closed).at(-1)!;

/** Starts every new application stream connection with a snapshot of `summaries()`, as the server does. */
export function serveIssueSnapshots(summaries: () => Promise<IssueExecutionItem[]>) {
  EventSourceMock.connected = (source) => {
    if (source.url !== "/api/events") return;
    // The page attaches its listeners after constructing the EventSource.
    void summaries().then((issues) => {
      if (!source.closed) source.emit("snapshot", { issues });
    });
  };
}
