import type { ApplicationStream, ApplicationStreamListener, IssueListChange } from "./app/application-stream";

/** An application stream the test drives directly: `ready` re-reads, `push` delivers changed summaries. */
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
  return {
    stream,
    listeners,
    ready: () => listeners.forEach((listener) => listener.ready?.()),
    push: (change: IssueListChange) => listeners.forEach((listener) => listener.issues?.(change)),
    workspaceStats: () => listeners.forEach((listener) => listener.workspaceStats?.()),
    setLive: (value: boolean) => {
      live = value;
      listeners.forEach((listener) => listener.liveChange?.(value));
    },
  };
}
