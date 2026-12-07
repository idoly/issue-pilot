import { sharedConfig } from "../../../../issue-pilot.config.ts";
import type { IssueExecutionItem } from "../data/client";
import { reconnectDelay } from "./agent-stream";

export type IssueListChange = { changed: IssueExecutionItem[]; removed: string[] };

export interface ApplicationStreamListener {
  /** Every Issue summary, the first frame of each connection: it replaces whatever an earlier connection sent. */
  snapshot?(issues: IssueExecutionItem[]): void;
  issues?(change: IssueListChange): void;
  workspaceStats?(): void;
  /** Pushes started (after a connection's snapshot) or stopped (connection lost, replaced or released while hidden). */
  liveChange?(live: boolean): void;
  /** A connection failed (error, silence or an unreadable frame); a reconnect is scheduled. */
  retry?(): void;
}

export interface ApplicationStream {
  subscribe(listener: ApplicationStreamListener): () => void;
  /** Whether changes are being pushed right now: between a connection's snapshot and its loss. */
  live(): boolean;
  dispose(): void;
}

const isSummary = (summary: unknown): summary is IssueExecutionItem =>
  Boolean(summary) && typeof (summary as IssueExecutionItem).id === "string" && typeof (summary as IssueExecutionItem).revision === "string";

function parseSnapshot(data: string): IssueExecutionItem[] {
  const issues = (JSON.parse(data) as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues) || !issues.every(isSummary)) throw new Error("application_event_protocol_error");
  return issues;
}

function parseIssueListChange(data: string): IssueListChange {
  const value = JSON.parse(data) as Partial<IssueListChange>;
  const changed = value.changed;
  const removed = value.removed;
  if (!Array.isArray(changed) || !Array.isArray(removed)) throw new Error("application_event_protocol_error");
  if (!changed.every(isSummary)) throw new Error("application_event_protocol_error");
  if (!removed.every((id) => typeof id === "string")) throw new Error("application_event_protocol_error");
  return { changed, removed };
}

/**
 * The page's one connection to /api/events. Like the conversation stream, a hidden page releases it
 * (HTTP/1 connection slots are shared by the origin) and reconnects with backoff; every connection
 * starts with a snapshot of all Issue summaries, followed by changes in order. An unreadable frame, or a
 * change before the snapshot, is never skipped: the stream reconnects so the next snapshot resynchronizes.
 */
export function createApplicationStream(
  createEventSource: (url: string) => EventSource = (url) => new EventSource(url),
  reconnectMs = sharedConfig.web.agentStreamReconnectMs,
  staleMs = sharedConfig.web.agentStreamStaleMs,
): ApplicationStream {
  const listeners = new Set<ApplicationStreamListener>();
  let source: EventSource | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let disposed = false;
  let live = false;
  const notify = (deliver: (listener: ApplicationStreamListener) => void) => {
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove listeners.
    for (const listener of [...listeners]) {
      try {
        deliver(listener);
      } catch (error) {
        console.error("application_event_listener_failed", error);
      }
    }
  };
  const setLive = (value: boolean) => {
    if (live === value) return;
    live = value;
    notify((listener) => listener.liveChange?.(value));
  };
  const close = () => {
    clearTimeout(reconnectTimer);
    clearTimeout(staleTimer);
    reconnectTimer = staleTimer = undefined;
    source?.close();
    source = undefined;
    setLive(false);
  };
  const connect = () => {
    close();
    if (disposed || document.hidden) return;
    const current = createEventSource("/api/events");
    source = current;
    const recover = () => {
      if (source !== current) return;
      close();
      notify((listener) => listener.retry?.());
      reconnectTimer = setTimeout(connect, reconnectDelay(reconnectMs, failures++));
    };
    const touch = () => {
      clearTimeout(staleTimer);
      staleTimer = setTimeout(recover, staleMs);
    };
    const on = (type: string, handle: (event: MessageEvent<string>) => void) =>
      current.addEventListener(type, (event) => {
        if (source !== current) return;
        touch();
        handle(event as MessageEvent<string>);
      });
    touch();
    on("open", () => undefined);
    on("heartbeat", () => undefined);
    on("snapshot", (event) => {
      let issues: IssueExecutionItem[];
      try {
        issues = parseSnapshot(event.data);
      } catch {
        recover();
        return;
      }
      notify((listener) => listener.snapshot?.(issues));
      failures = 0;
      setLive(true);
    });
    on("issues", (event) => {
      let change: IssueListChange;
      try {
        if (!live) throw new Error("application_event_protocol_error");
        change = parseIssueListChange(event.data);
      } catch {
        recover();
        return;
      }
      notify((listener) => listener.issues?.(change));
    });
    on("workspace_stats", () => notify((listener) => listener.workspaceStats?.()));
    current.addEventListener("error", recover);
  };
  const visibility = () => {
    if (document.hidden) close();
    else if (!source && !reconnectTimer) connect();
  };
  document.addEventListener("visibilitychange", visibility);
  connect();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    live: () => live,
    dispose() {
      if (disposed) return;
      disposed = true;
      document.removeEventListener("visibilitychange", visibility);
      close();
    },
  };
}
