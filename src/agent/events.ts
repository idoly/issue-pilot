import type { ImageContent, NestedToolCalls } from "@earendil-works/pi-ai";
import type { AgentRunState } from "../domain/contracts.ts";
import { sessionEntryToContextMessages, type JsonAgentSessionEvent, type SessionManager } from "@earendil-works/pi-coding-agent";
import { mergeMessageUpdates, webAgentEvent, webDisplayEvent } from "./event-display.ts";
import { inputDeliveryStates } from "./message-delivery.ts";
import { savedQueryCompletion, type QueryResultReference } from "./query-results.ts";

type ToolCompletionEvent = Extract<JsonAgentSessionEvent, { type: "tool_execution_end" }>;
type ToolUpdateEvent = Extract<JsonAgentSessionEvent, { type: "tool_execution_update" }>;
type MessageEndEvent = Extract<JsonAgentSessionEvent, { type: "message_end" }>;
// Replay carries persisted nested calls; HTTP display projections may bound result text.
type AgentWireEvent =
  | Exclude<JsonAgentSessionEvent, ToolCompletionEvent | ToolUpdateEvent | MessageEndEvent>
  | (MessageEndEvent & { message: MessageEndEvent["message"] & { displayTruncated?: boolean } })
  | (ToolCompletionEvent & { result: ToolCompletionEvent["result"] & { nestedCalls?: NestedToolCalls; displayTruncated?: boolean; queryResult?: QueryResultReference } })
  | (ToolUpdateEvent & { partialResult: ToolUpdateEvent["partialResult"] & { displayTruncated?: boolean } })
  | { type: "session_bound"; sessionVersion: string }
  | { type: "session_reset" }
  | { type: "issue_run_state"; state: AgentRunState }
  // delivery: still waiting for a round, or never delivered (cancelled or scope changed); absent once started.
  | { type: "issue_user"; message: string; images?: ImageContent[]; delivery?: "queued" | "rejected" }
  | { type: "issue_user_delivery"; entryId: string; state: "started" | "rejected" }
  | { type: "issue_status"; status: "complete" | "error" | "cancelled"; lastError?: string };

export interface RunEvent {
  id: string;
  issueId: string;
  createdAt: string;
  event: AgentWireEvent;
}

type RunEventListener = (event: RunEvent) => void;

export class AgentEventBus {
  private readonly listeners = new Map<string, Set<RunEventListener>>();
  private readonly replay = new Map<string, RunEvent[]>();
  private readonly observers = new Set<RunEventListener>();
  private readonly onListenerError: (error: unknown) => void;

  constructor(onListenerError: (error: unknown) => void = () => undefined) {
    this.onListenerError = onListenerError;
  }

  publish(event: RunEvent): void {
    this.updateReplay(event);
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove observers.
    for (const observer of [...this.observers]) if (!this.deliver(observer, event)) this.observers.delete(observer);
    const issueListeners = this.listeners.get(event.issueId);
    if (!issueListeners) return;
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove listeners.
    for (const listener of [...issueListeners]) if (!this.deliver(listener, event)) issueListeners.delete(listener);
    if (!issueListeners.size && this.listeners.get(event.issueId) === issueListeners) this.listeners.delete(event.issueId);
  }

  deliver(listener: RunEventListener, event: RunEvent): boolean {
    try {
      listener(event);
      return true;
    } catch (error) {
      try {
        this.onListenerError(error);
      } catch {
        // Event observers cannot affect Agent execution or other observers.
      }
      return false;
    }
  }

  replayCurrent(issueId: string): RunEvent[] {
    return [...(this.replay.get(issueId) ?? [])];
  }

  /** Receives every Issue's events, for application-wide views such as the Issue list feed. */
  observe(listener: RunEventListener): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  subscribe(issueId: string, listener: RunEventListener): () => void {
    const issueListeners = this.listeners.get(issueId) ?? new Set<RunEventListener>();
    issueListeners.add(listener);
    this.listeners.set(issueId, issueListeners);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      issueListeners.delete(listener);
      if (!issueListeners.size && this.listeners.get(issueId) === issueListeners) this.listeners.delete(issueId);
    };
  }

  private updateReplay(envelope: RunEvent): void {
    const event = envelope.event;
    // Leaving "running" ends the executing round on every path, including failure or cancellation cleanup that
    // could not publish issue_status. Issue deletion requires an idle Issue, so it leaves no replay behind either.
    if (event.type === "issue_status" || event.type === "session_reset" || (event.type === "issue_run_state" && event.state !== "running")) {
      this.replay.delete(envelope.issueId);
      return;
    }
    if (event.type === "agent_start") {
      this.replay.set(envelope.issueId, [envelope]);
      return;
    }
    const current = this.replay.get(envelope.issueId);
    if (!current) return;
    if (event.type === "message_start") {
      this.replay.set(envelope.issueId, [...current.filter(({ event }) => event.type !== "message_start" && event.type !== "message_update"), envelope]);
      return;
    }
    if (event.type === "message_update") {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        const merged = mergeMessageUpdates(current[index]!, envelope);
        if (!merged) continue;
        current[index] = merged;
        return;
      }
      current.push(envelope);
      return;
    }
    if (event.type === "message_end") {
      // A tool result message is persisted right after this event, so its call needs no replay entry any more.
      const resultOf = event.message.role === "toolResult" ? event.message.toolCallId : undefined;
      this.replay.set(
        envelope.issueId,
        current.filter(({ event }) => event.type !== "message_start" && event.type !== "message_update" && (resultOf === undefined || !("toolCallId" in event) || event.toolCallId !== resultOf)),
      );
      return;
    }
    if (event.type === "tool_execution_start") {
      const toolCallId = event.toolCallId;
      this.replay.set(envelope.issueId, [...current.filter(({ event }) => !("toolCallId" in event) || event.toolCallId !== toolCallId), envelope]);
      return;
    }
    if (event.type === "tool_execution_update") {
      const toolCallId = event.toolCallId;
      this.replay.set(envelope.issueId, [...current.filter(({ event }) => event.type !== "tool_execution_update" || event.toolCallId !== toolCallId), envelope]);
      return;
    }
    if (event.type === "tool_execution_end") {
      const toolCallId = event.toolCallId;
      // Pi writes a call's result message after its end event; in a parallel batch only after every call has
      // finished. Until then the end is the only copy of the result, so it replaces the running call. Nested
      // calls and saved query completions (published after the message) have no result message to wait for.
      const running = !event.parentToolCallId && current.some(({ event }) => event.type === "tool_execution_start" && event.toolCallId === toolCallId);
      this.replay.set(envelope.issueId, [...current.filter(({ event }) => !("toolCallId" in event) || event.toolCallId !== toolCallId), ...(running ? [envelope] : [])]);
    }
  }
}

// Buffer the Web's display events between replay and live activation; raw model results stay with the event bus.
export function subscribeBufferedAgentDisplayEvents(bus: AgentEventBus, issueId: string, budget?: { maxPendingBytes: number; onFailure: (error: unknown) => void }) {
  let pending: Array<{ event: RunEvent; bytes: number }> = [];
  let pendingBytes = 0;
  let closed = false;
  let sink: RunEventListener | undefined;
  const unsubscribe = () => {
    closed = true;
    pending = [];
    pendingBytes = 0;
    stop();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    unsubscribe();
    if (budget) budget.onFailure(error);
    else throw error;
  };
  const buffer = (event: RunEvent) => {
    if (closed) return;
    let bytes = 0;
    if (budget) {
      try {
        bytes = Buffer.byteLength(JSON.stringify(event));
        pendingBytes += bytes;
        // The oldest pending event is exempt, so one legitimately large frame (for example pasted images)
        // cannot disconnect the viewer by itself; the budget bounds everything queued behind it.
        if (pendingBytes - (pending[0]?.bytes ?? bytes) > budget.maxPendingBytes) throw new Error("sse_queue_budget_exceeded");
      } catch (error) {
        fail(error);
        return;
      }
    }
    pending.push({ event, bytes });
  };
  const stop = bus.subscribe(issueId, (event) => {
    // Queue binding control frames in publication order, but never as conversation entries.
    if (closed || (event.event.type !== "session_bound" && !webAgentEvent(event.event))) return;
    let displayed: RunEvent;
    try {
      displayed = webDisplayEvent(event);
    } catch (error) {
      fail(error);
      return;
    }
    if (sink) sink(displayed);
    else buffer(displayed);
  });
  return {
    activate(nextSink: RunEventListener): void {
      if (sink) throw new Error("agent_event_subscription_already_active");
      if (closed) return;
      // Keep events published during replay behind the existing backlog.
      sink = buffer;
      for (const { event, bytes } of pending) {
        if (closed) break;
        pendingBytes -= bytes;
        if (bus.deliver(nextSink, event)) continue;
        unsubscribe();
        break;
      }
      pending = [];
      pendingBytes = 0;
      if (!closed) sink = nextSink;
    },
    unsubscribe,
  };
}

function timestamp(value: string | undefined): string {
  return value && !Number.isNaN(Date.parse(value)) ? value : new Date().toISOString();
}

/** Count visible events, not raw entries. Stop once another visible event proves the page is not the last. */
export function sessionTranscriptPage(manager: SessionManager, issueId: string, offset: number, limit: number) {
  const events: RunEvent[] = [];
  const delivery = inputDeliveryStates(manager.getBranch());
  let skip = offset,
    more = false;
  const include = () => {
    if (skip > 0) {
      skip--;
      return false;
    }
    if (events.length < limit) return true;
    more = true;
    return false;
  };
  for (const entry of manager.getBranch()) {
    if (more) break;
    const query = savedQueryCompletion(manager.getSessionId(), entry);
    if (query) {
      if (include()) events.push({ id: entry.id, issueId, createdAt: timestamp(entry.timestamp), event: query });
      continue;
    }
    if (entry.type === "custom") {
      if (entry.customType === "issue-pilot-user") {
        const customData = entry.data as { message?: unknown; images?: unknown } | undefined;
        if (typeof customData?.message === "string" && include()) {
          const images = Array.isArray(customData.images)
            ? customData.images.filter((image): image is ImageContent =>
                Boolean(
                  image &&
                  typeof image === "object" &&
                  (image as { type?: unknown }).type === "image" &&
                  typeof (image as { data?: unknown }).data === "string" &&
                  typeof (image as { mimeType?: unknown }).mimeType === "string",
                ),
              )
            : [];
          const state = delivery.get(entry.id);
          events.push({
            id: entry.id,
            issueId,
            createdAt: timestamp(entry.timestamp),
            event: { type: "issue_user", message: customData.message, ...(images.length ? { images } : {}), ...(state ? { delivery: state } : {}) },
          });
        }
      }
      continue;
    }
    const messages = sessionEntryToContextMessages(entry);
    for (const [index, message] of messages.entries()) {
      // Prompts and hidden custom messages (pulled input, command context) are model-facing copies; the visible
      // input is its issue-pilot-user admission. Skip them before counting so pages hold only shown events.
      if (message.role === "user" || message.role === "system" || (message.role === "custom" && !message.display) || !include()) continue;
      const createdAt = timestamp(entry.timestamp);
      const id = messages.length === 1 ? entry.id : `${entry.id}:${index}`;
      // Tool results stay Pi messages; the Web reducer completes the call from them like a live message_end.
      events.push({ id, issueId, createdAt, event: { type: "message_end", message } });
    }
  }
  return { events, nextOffset: more ? offset + limit : null };
}

/** SSE and MCP need a complete snapshot before merging live events. */
export function sessionTranscript(manager: SessionManager, issueId: string): RunEvent[] {
  return sessionTranscriptPage(manager, issueId, 0, Infinity).events;
}
