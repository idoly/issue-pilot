import { sharedConfig } from "../../../../issue-pilot.config.ts";
import type { IssueExecutionItem } from "../data/client";
import { reconnectDelay } from "./agent-stream";

export type IssueListChange = { changed: IssueExecutionItem[]; removed: string[] };

export interface ApplicationStreamListener {
  /** The subscription is live: read the current state now, since changes before it were not sent. */
  ready?(): void;
  issues?(change: IssueListChange): void;
  workspaceStats?(): void;
  /** Pushes started (after `ready`) or stopped (connection lost, replaced or released while hidden). */
  liveChange?(live: boolean): void;
}

export interface ApplicationStream {
  subscribe(listener: ApplicationStreamListener): () => void;
  /** Whether changes are being pushed right now: between a connection's `ready` and its loss. */
  live(): boolean;
  dispose(): void;
}

function parseIssueListChange(data: string): IssueListChange {
  const value = JSON.parse(data) as Partial<IssueListChange>;
  const changed = value.changed;
  const removed = value.removed;
  if (!Array.isArray(changed) || !Array.isArray(removed)) throw new Error("application_event_protocol_error");
  if (!changed.every((summary) => typeof summary?.id === "string" && typeof summary.revision === "string")) throw new Error("application_event_protocol_error");
  if (!removed.every((id) => typeof id === "string")) throw new Error("application_event_protocol_error");
  return { changed, removed };
}

/**
 * The page's one connection to /api/events. Like the conversation stream, a hidden page releases it
 * (HTTP/1 connection slots are shared by the origin) and reconnects with backoff; every connection
 * starts with `ready`, after which listeners re-read what they show. An unreadable frame is never
 * skipped: the stream reconnects so the next `ready` resynchronizes.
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
    on("ready", () => {
      failures = 0;
      setLive(true);
      notify((listener) => listener.ready?.());
    });
    on("issues", (event) => {
      let change: IssueListChange;
      try {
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
