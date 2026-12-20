import type { ImageContent } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

export interface AgentMessageScope {
  serviceId: string;
  environmentId: string;
}

export interface PendingAgentMessage {
  id: string;
  message: string;
  images: ImageContent[];
  scope: AgentMessageScope;
  subject?: string;
}

export interface AgentMessageRequest {
  id: string;
  subject: string;
}

type DeliveryState = "queued" | "started" | "rejected";

const deliveryType = "issue-pilot-user-delivery";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("agent_message_state_invalid");
  return value as Record<string, unknown>;
}

function deliveryState(value: unknown, allowRejected = true): DeliveryState {
  if (value !== "queued" && value !== "started" && value !== "rejected") throw new Error("agent_message_state_invalid");
  if (!allowRejected && value === "rejected") throw new Error("agent_message_state_invalid");
  return value;
}

/** One transition entry, validated in one place for receipts, pending work and cancellation. */
function deliveryTransition(entry: { type: string; customType?: unknown; data?: unknown }): { entryId: string; state: DeliveryState } | undefined {
  if (entry.type !== "custom" || entry.customType !== deliveryType) return undefined;
  const data = object(entry.data);
  if (data.version !== 1 || typeof data.entryId !== "string") throw new Error("agent_message_state_invalid");
  return { entryId: data.entryId, state: deliveryState(data.state) };
}

type ReceiptEntry = { type: string; id?: unknown; customType?: unknown; data?: unknown };

export function agentMessageReceipt(entries: readonly ReceiptEntry[], request: AgentMessageRequest) {
  const entry = entries.find(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === "issue-pilot-user" &&
      entry.data &&
      typeof entry.data === "object" &&
      "request" in entry.data &&
      (entry.data.request as AgentMessageRequest)?.id === request.id &&
      (entry.data.request as AgentMessageRequest)?.subject === request.subject,
  );
  if (!entry) return undefined;
  if (typeof entry.id !== "string") throw new Error("agent_message_state_invalid");
  const data = object(entry.data);
  // Every entry that records a request also records its delivery snapshot; transitions override it.
  let state: DeliveryState = deliveryState(object(data.delivery).state);
  for (const item of entries) {
    const transition = deliveryTransition(item);
    if (transition?.entryId === entry.id) state = transition.state;
  }
  return { state, message: data.message, images: data.images ?? [] };
}

/** Read only explicitly queued inputs; historical visible messages are never adopted as pending work. */
export function pendingAgentMessages(manager: SessionManager, requestedId?: string): PendingAgentMessage[] {
  const branch = manager.getBranch();
  const states = new Map<string, DeliveryState>();
  for (const entry of branch) {
    const transition = deliveryTransition(entry);
    if (transition) states.set(transition.entryId, transition.state);
  }
  const pending: PendingAgentMessage[] = [];
  let known = !requestedId || states.has(requestedId);
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== "issue-pilot-user") continue;
    if (!entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    const data = object(entry.data);
    if (data.delivery === undefined) continue;
    const delivery = object(data.delivery);
    if (delivery.version !== 1 || typeof delivery.serviceId !== "string" || typeof delivery.environmentId !== "string" || typeof data.message !== "string")
      throw new Error("agent_message_state_invalid");
    const deliveryStatus = deliveryState(delivery.state, false);
    const images = data.images ?? [];
    if (!Array.isArray(images) || !images.every((image) => image && typeof image === "object" && image.type === "image" && typeof image.mimeType === "string" && typeof image.data === "string"))
      throw new Error("agent_message_state_invalid");
    if (entry.id === requestedId) known = true;
    if ((states.get(entry.id) ?? deliveryStatus) !== "queued") continue;
    const request = data.request === undefined ? undefined : object(data.request);
    const subject = typeof request?.id === "string" && request.id ? request.subject : undefined;
    pending.push({
      id: entry.id,
      message: data.message,
      images: images as ImageContent[],
      ...(typeof subject === "string" ? { subject } : {}),
      scope: { serviceId: delivery.serviceId, environmentId: delivery.environmentId },
    });
  }
  if (!known) throw new Error("agent_message_state_changed");
  return pending;
}

/** Finish admission before execution is queued; credentials are never stored in delivery metadata. */
export function appendAgentMessage(
  manager: SessionManager,
  scope: AgentMessageScope,
  message: string,
  images: ImageContent[],
  request?: AgentMessageRequest,
  state: "queued" | "started" = "queued",
): string {
  return manager.appendCustomEntry("issue-pilot-user", {
    message,
    ...(request ? { request } : {}),
    ...(images.length ? { images } : {}),
    delivery: { version: 1, state, serviceId: scope.serviceId, environmentId: scope.environmentId },
  });
}

function sameScope(message: PendingAgentMessage, scope: AgentMessageScope): boolean {
  return message.scope.serviceId === scope.serviceId && message.scope.environmentId === scope.environmentId;
}

/** Validate the entire pending scope before selecting the oldest input or recording its start. */
function pendingInScope(manager: SessionManager, scope: AgentMessageScope, requestedId?: string): PendingAgentMessage[] {
  const pending = pendingAgentMessages(manager, requestedId);
  if (requestedId && !pending.some((message) => message.id === requestedId)) return [];
  const rejected = pending.filter((message) => !sameScope(message, scope));
  for (const message of rejected) manager.appendCustomEntry(deliveryType, { version: 1, entryId: message.id, state: "rejected", reason: "scope_changed" });
  if (rejected.length) throw new Error("agent_message_scope_changed");
  return pending;
}

export function selectAgentMessage(manager: SessionManager, scope: AgentMessageScope, requestedId?: string): PendingAgentMessage | undefined {
  return pendingInScope(manager, scope, requestedId)[0];
}

/** Keep visible inputs, but never replay explicitly cancelled queued work on retry. Returns the cancelled entry IDs. */
export function cancelPendingAgentMessages(manager: SessionManager): string[] {
  const cancelled = pendingAgentMessages(manager).map(({ id }) => id);
  for (const id of cancelled) manager.appendCustomEntry(deliveryType, { version: 1, entryId: id, state: "rejected", reason: "cancelled" });
  return cancelled;
}

/**
 * What a reader shows of each admitted input on a branch: still waiting (queued) or never delivered (rejected).
 * Started inputs and inputs without delivery metadata are absent. Display only: unreadable records are skipped here
 * and left to the delivery owners above, which refuse them.
 */
export function inputDeliveryStates(entries: readonly ReceiptEntry[]): Map<string, "queued" | "rejected"> {
  const states = new Map<string, DeliveryState>();
  for (const entry of entries) {
    if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as Record<string, unknown>;
    if (entry.customType === "issue-pilot-user" && typeof entry.id === "string") {
      const state = (data.delivery as { state?: unknown } | undefined)?.state;
      if ((state === "queued" || state === "started") && !states.has(entry.id)) states.set(entry.id, state);
    } else if (entry.customType === deliveryType && typeof data.entryId === "string" && (data.state === "queued" || data.state === "started" || data.state === "rejected")) {
      states.set(data.entryId, data.state);
    }
  }
  const shown = new Map<string, "queued" | "rejected">();
  for (const [id, state] of states) if (state !== "started") shown.set(id, state);
  return shown;
}

/** A started marker is conservative: a crash immediately afterwards must not replay the input. */
export function startAgentMessage(manager: SessionManager, id: string, scope: AgentMessageScope) {
  // The caller holds the session queue through sync; the next FIFO entry is already known.
  const [pending, next] = pendingInScope(manager, scope, id);
  if (pending?.id !== id) throw new Error("agent_message_state_changed");
  manager.appendCustomEntry(deliveryType, { version: 1, entryId: id, state: "started" });
  return { subject: pending.subject, nextId: next?.id };
}

/**
 * Mark the oldest pending inputs started while each has the current scope and `accept` takes it. The first
 * input that fails stops the run, so it and every later input stay queued in admission order; nothing is rejected.
 */
export function startLeadingAgentMessages(manager: SessionManager, scope: AgentMessageScope, accept: (message: PendingAgentMessage) => boolean): PendingAgentMessage[] {
  const started: PendingAgentMessage[] = [];
  for (const message of pendingAgentMessages(manager)) {
    if (!sameScope(message, scope) || !accept(message)) break;
    manager.appendCustomEntry(deliveryType, { version: 1, entryId: message.id, state: "started" });
    started.push(message);
  }
  return started;
}
