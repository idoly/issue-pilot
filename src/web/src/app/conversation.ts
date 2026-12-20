import { errorText } from "./error-text";
import type { AssistantMessage, ImageContent, NestedToolCalls, TextContent } from "@earendil-works/pi-ai";

import type { RunEvent } from "../data/client";
import type { QueryResultReference } from "../../../agent/query-results.ts";

type ToolResult = {
  content: Array<TextContent | ImageContent>;
  details?: unknown;
  nestedCalls?: NestedToolCalls | undefined;
  displayTruncated?: boolean | undefined;
  queryResult?: QueryResultReference;
};
type DisplayBlock = { type: "text"; value: string } | { type: "image"; data: string; mimeType: string };
type CompletedMessage = Extract<RunEvent["event"], { type: "message_end" }>["message"];
type AssistantBlock = { contentIndex: number; type: "text" | "thinking"; value: string };

export interface ToolEntry {
  id: string;
  kind: "tool";
  toolCallId: string;
  parentToolCallId?: string;
  name: string;
  status: "running" | "complete" | "error";
  startedAt: string;
  durationMs?: number;
  arguments?: unknown;
  result?: ToolResult;
  /** Saved results of service_query calls a Codemode script made; the script's own row shows them. */
  nested?: ToolEntry[];
}

export interface AssistantEntry {
  id: string;
  kind: "assistant";
  blocks: AssistantBlock[];
  streaming?: boolean;
  stopReason?: string;
  errorMessage?: string;
  /** The IDs of the tool calls this message made; they belong to its round even when it stopped. */
  toolCalls?: string[];
  /** When the message completed; a streaming message has none yet. */
  at?: string;
}

export type ConversationEntry =
  | { id: string; kind: "user"; text: string; images?: ImageContent[]; at: string; delivery?: "queued" | "rejected" }
  | AssistantEntry
  | ToolEntry
  | { id: string; kind: "summary"; summaryType: "compaction" | "branch"; summary: string; tokensBefore?: number }
  | { id: string; kind: "custom"; label: string; blocks: DisplayBlock[] };

function assistantBlocks(content: AssistantMessage["content"] | undefined): AssistantBlock[] {
  const blocks: AssistantBlock[] = [];
  for (const [contentIndex, part] of (content ?? []).entries()) {
    if (part.type === "text") blocks.push({ contentIndex, type: "text", value: part.text });
    else if (part.type === "thinking") blocks.push({ contentIndex, type: "thinking", value: part.thinking });
  }
  return blocks;
}

function displayBlocks(content: string | Array<TextContent | ImageContent>): DisplayBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", value: content }] : [];
  const blocks: DisplayBlock[] = [];
  for (const part of content) {
    if (part.type === "text") blocks.push({ type: "text", value: part.text });
    else blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
  }
  return blocks;
}

/** One event reducer for replay, live batches and history pages. Published snapshots stay immutable. */
export class ConversationProjection {
  private entries: ConversationEntry[];
  private shared = true;
  private readonly tools = new Map<string, number>();
  private readonly users = new Map<string, number>();
  private readonly streamingAssistants: number[] = [];

  constructor(entries: ConversationEntry[] = []) {
    this.entries = entries;
    for (const [index, entry] of entries.entries()) this.indexEntry(index, entry);
  }

  snapshot(): ConversationEntry[] {
    this.shared = true;
    return this.entries;
  }

  private indexEntry(index: number, entry: ConversationEntry): void {
    if (entry.kind === "tool" && !this.tools.has(entry.toolCallId)) this.tools.set(entry.toolCallId, index);
    if (entry.kind === "user") this.users.set(entry.id, index);
    if (entry.kind === "assistant" && entry.streaming) this.streamingAssistants.push(index);
  }

  private tool(toolCallId: string): ToolEntry | undefined {
    const index = this.tools.get(toolCallId);
    return index === undefined ? undefined : (this.entries[index] as ToolEntry);
  }

  private put(entry: ConversationEntry, index?: number): void {
    // Replay and each UI batch copy at most once, after a snapshot has actually been published.
    if (this.shared) {
      this.entries = [...this.entries];
      this.shared = false;
    }
    if (index === undefined) {
      this.indexEntry(this.entries.length, entry);
      this.entries.push(entry);
    } else {
      this.entries[index] = entry;
      if (entry.kind === "assistant" && !entry.streaming && this.streamingAssistants.at(-1) === index) this.streamingAssistants.pop();
    }
  }

  private completedMessage(envelope: RunEvent, message: CompletedMessage): void {
    if (message.role === "assistant") {
      const content = message.content ?? [];
      const index = this.streamingAssistants.at(-1);
      const assistant: AssistantEntry = {
        id: index === undefined ? envelope.id : this.entries[index]!.id,
        kind: "assistant",
        blocks: assistantBlocks(content),
        ...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
        ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
        ...(content.some((part) => part.type === "toolCall") ? { toolCalls: content.flatMap((part) => (part.type === "toolCall" && part.id ? [part.id] : [])) } : {}),
        at: envelope.createdAt,
      };
      if (index !== undefined || assistant.blocks.length || assistant.errorMessage || assistant.stopReason) this.put(assistant, index);
      for (const part of content) {
        if (part.type !== "toolCall" || !part.id || !part.name || this.tools.has(part.id)) continue;
        this.put({ id: `${envelope.id}:${part.id}`, kind: "tool", toolCallId: part.id, name: part.name, status: "running", startedAt: envelope.createdAt, arguments: part.arguments });
      }
      return;
    }
    // The only place a tool-result message becomes a completion, live or saved. It completes replayed history and
    // running parallel calls and adds nested-call metadata; it never replaces a live completion's result.
    if (message.role === "toolResult") {
      const previous = this.tool(message.toolCallId);
      if (!previous || previous.status === "running" || message.nestedCalls) {
        const durationMs = message.durationMs ?? previous?.durationMs;
        const result = { content: message.content, details: message.details, nestedCalls: message.nestedCalls, displayTruncated: message.displayTruncated };
        this.apply({
          ...envelope,
          event: { type: "tool_execution_end", toolCallId: message.toolCallId, toolName: message.toolName, result, isError: message.isError, ...(durationMs === undefined ? {} : { durationMs }) },
        });
      }
      return;
    }
    if (message.role === "compactionSummary") this.put({ id: envelope.id, kind: "summary", summaryType: "compaction", summary: message.summary, tokensBefore: message.tokensBefore });
    else if (message.role === "branchSummary") this.put({ id: envelope.id, kind: "summary", summaryType: "branch", summary: message.summary });
    else if (message.role === "custom" && message.display) this.put({ id: envelope.id, kind: "custom", label: message.customType, blocks: displayBlocks(message.content) });
  }

  /** Saved nested query evidence belongs to its script's row; without that row (an older page) it stands alone. */
  private nestedQuery(envelope: RunEvent, event: Extract<RunEvent["event"], { type: "tool_execution_end" }>): boolean {
    const parentIndex = event.parentToolCallId === undefined ? undefined : this.tools.get(event.parentToolCallId);
    if (parentIndex === undefined) return false;
    const parent = this.entries[parentIndex] as ToolEntry;
    const entry: ToolEntry = {
      id: envelope.id,
      kind: "tool",
      toolCallId: event.toolCallId,
      parentToolCallId: parent.toolCallId,
      name: event.toolName,
      status: event.isError ? "error" : "complete",
      startedAt: envelope.createdAt,
      ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      result: event.result,
    };
    const nested = (parent.nested ?? []).filter((candidate) => candidate.toolCallId !== event.toolCallId);
    this.put({ ...parent, nested: [...nested, entry] }, parentIndex);
    return true;
  }

  apply(envelope: RunEvent): void {
    const event = envelope.event;
    if (event.type === "issue_user" && typeof event.message === "string") {
      const delivery = event.delivery === "queued" || event.delivery === "rejected" ? { delivery: event.delivery } : {};
      this.put({ id: envelope.id, kind: "user", text: event.message, ...(event.images?.length ? { images: event.images } : {}), at: envelope.createdAt, ...delivery });
      return;
    }
    if (event.type === "issue_user_delivery") {
      // An admitted input left the queue: started inputs show nothing more, rejected ones say they were not delivered.
      const index = this.users.get(event.entryId);
      const user = index === undefined ? undefined : this.entries[index];
      if (user?.kind !== "user") return;
      const { delivery: _previous, ...rest } = user;
      this.put(event.state === "rejected" ? { ...rest, delivery: "rejected" } : rest, index);
      return;
    }
    if (event.type === "message_start" && typeof event.message === "object" && event.message?.role === "assistant") {
      this.put({ id: envelope.id, kind: "assistant", blocks: [], streaming: true });
      return;
    }
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      if (!update || !("delta" in update) || typeof update.delta !== "string" || (update.type !== "text_delta" && update.type !== "thinking_delta")) return;
      const index = this.streamingAssistants.at(-1);
      const current = index === undefined ? { id: envelope.id, kind: "assistant" as const, blocks: [], streaming: true } : (this.entries[index] as AssistantEntry);
      const blockType = update.type === "thinking_delta" ? ("thinking" as const) : ("text" as const);
      const contentIndex = update.contentIndex ?? 0;
      const blocks = [...current.blocks];
      const blockIndex = blocks.findIndex((block) => block.contentIndex === contentIndex);
      const existing = blockIndex >= 0 ? blocks[blockIndex] : undefined;
      const block = existing && existing.type === blockType ? { ...existing, value: existing.value + update.delta } : { contentIndex, type: blockType, value: update.delta };
      if (blockIndex >= 0) blocks[blockIndex] = block;
      else blocks.push(block);
      blocks.sort((left, right) => left.contentIndex - right.contentIndex);
      this.put({ ...current, blocks }, index);
      return;
    }
    if (event.type === "message_end" && typeof event.message === "object") {
      this.completedMessage(envelope, event.message);
      return;
    }
    if (event.type === "entry_appended") {
      const entry = event.entry;
      if (entry.type === "branch_summary") this.put({ id: entry.id, kind: "summary", summaryType: "branch", summary: entry.summary });
      if (entry.type === "custom_message" && entry.display) this.put({ id: entry.id, kind: "custom", label: entry.customType, blocks: displayBlocks(entry.content) });
      return;
    }
    if ((event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") && event.toolCallId && event.toolName) {
      // A script lists its other nested calls in its own details; only saved query evidence is kept.
      if (event.parentToolCallId && !(event.type === "tool_execution_end" && event.result.queryResult)) return;
      if (event.parentToolCallId && event.type === "tool_execution_end" && this.nestedQuery(envelope, event)) return;
      const index = this.tools.get(event.toolCallId);
      const previous = index === undefined ? undefined : (this.entries[index] as ToolEntry);
      // A direct query's saved reference arrives after its live completion; the shown text stays and gains the reference.
      const reference =
        event.type === "tool_execution_end" && event.result.queryResult && previous?.status === "complete" && previous.result?.content.length && !previous.result.queryResult
          ? { ...previous.result, queryResult: event.result.queryResult }
          : undefined;
      const rawResult = reference ?? (event.type === "tool_execution_update" ? event.partialResult : event.type === "tool_execution_end" ? event.result : previous?.result);
      const result = rawResult && !("nestedCalls" in rawResult) && previous?.result?.nestedCalls ? { ...rawResult, nestedCalls: previous.result.nestedCalls } : rawResult;
      this.put(
        {
          id: previous?.id ?? envelope.id,
          kind: "tool",
          toolCallId: event.toolCallId,
          ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
          name: event.toolName,
          status: event.type === "tool_execution_end" ? (event.isError ? "error" : "complete") : "running",
          startedAt: previous?.startedAt ?? envelope.createdAt,
          ...(event.type === "tool_execution_end" && (event.durationMs !== undefined || previous)
            ? { durationMs: event.durationMs ?? Math.max(0, Date.parse(envelope.createdAt) - Date.parse(previous!.startedAt)) }
            : {}),
          ...("args" in event ? { arguments: event.args } : previous?.arguments !== undefined ? { arguments: previous.arguments } : {}),
          ...(result ? { result } : previous?.result ? { result: previous.result } : {}),
          ...(previous?.nested ? { nested: previous.nested } : {}),
        },
        index,
      );
    }
  }
}

/** Only a cut-off reply needs a note of its own; aborted and failed rounds end with a round marker. */
export function assistantNotice(entry: AssistantEntry): string {
  return entry.stopReason === "length" ? "回复在完成前被截断" : "";
}

export interface RoundMarker {
  kind: "round";
  id: string;
  outcome: "complete" | "aborted" | "error";
  /** The latest round's failure: the Issue's lastError code. */
  errorCode?: string;
  /** The model's own error or abort text, when it gave one. */
  reason?: string;
  /** More content followed without new input (Pi's automatic retry, 继续处理 or 重试处理): the work went on. */
  continued?: true;
  at?: string;
  durationMs?: number;
}

/** `settled`: the group's round has ended, so a call still marked running never finished. */
export type ConversationRow = { kind: "entry"; id: string; entry: Exclude<ConversationEntry, ToolEntry> } | { kind: "tools"; id: string; tools: ToolEntry[]; settled?: boolean } | RoundMarker;

const roundStops = new Set(["stop", "length", "error", "aborted"]);
const failedStops = new Set(["error", "aborted"]);

function endTime(entry: ConversationEntry): number | undefined {
  const at = entry.kind === "tool" ? Date.parse(entry.startedAt) + (entry.durationMs ?? 0) : entry.kind === "user" || entry.kind === "assistant" ? Date.parse(entry.at ?? "") : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** Rows that show the same thing; reusing the earlier object keeps the keyed list from touching it again. */
function sameRow(left: ConversationRow, right: ConversationRow): boolean {
  if (left.kind === "entry" && right.kind === "entry") return left.entry === right.entry;
  if (left.kind === "tools" && right.kind === "tools")
    return left.settled === right.settled && left.tools.length === right.tools.length && left.tools.every((tool, index) => tool === right.tools[index]);
  if (left.kind === "round" && right.kind === "round")
    return (
      left.outcome === right.outcome &&
      left.errorCode === right.errorCode &&
      left.reason === right.reason &&
      left.continued === right.continued &&
      left.at === right.at &&
      left.durationMs === right.durationMs
    );
  return false;
}

/**
 * Display rows. Assistant messages without visible content (tool calls only) are skipped, so consecutive calls
 * across turns share one tool group. A round ends when its last assistant message stops before the next user
 * message (input sent while running continues the round), when anything other than a failed or aborted message's
 * own tool calls follows that message (a retry or continuation without new input), or, for the latest round, when
 * the Issue stops running. Input still queued or never delivered belongs to no round: it neither starts nor extends
 * one, and a round that ends after it is marked before it. Rows equal to one in `previous` reuse that object.
 */
export function conversationRows(
  entries: ConversationEntry[],
  latest: { running: boolean; lastError?: string | null } = { running: false },
  previous: readonly ConversationRow[] = [],
): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let group: ToolEntry[] | undefined;
  let round: { size: number; started?: number; ended?: number; last?: AssistantEntry; toolRows: Array<Extract<ConversationRow, { kind: "tools" }>> } = { size: 0, toolRows: [] };
  const closeRound = (final: boolean, continued = false): boolean => {
    const last = round.last;
    const stopped = last !== undefined && !last.streaming && roundStops.has(last.stopReason ?? "");
    if (!round.size || (!stopped && !final)) return false;
    const failure = final ? latest.lastError : undefined;
    const reason = last?.errorMessage && last.errorMessage !== "Request was aborted" ? last.errorMessage : undefined;
    rows.push({
      kind: "round",
      id: `round:${rows.at(-1)?.id ?? ""}`,
      outcome: failure || (stopped && last.stopReason === "error") ? "error" : stopped && last.stopReason === "aborted" ? "aborted" : "complete",
      ...(failure ? { errorCode: failure } : reason ? { reason } : {}),
      ...(continued ? { continued: true as const } : {}),
      ...(round.ended === undefined ? {} : { at: new Date(round.ended).toISOString() }),
      ...(round.started === undefined || round.ended === undefined ? {} : { durationMs: Math.max(0, round.ended - round.started) }),
    });
    for (const row of round.toolRows) row.settled = true;
    group = undefined;
    return true;
  };
  const startRound = (entry: ConversationEntry) => {
    const started = endTime(entry);
    round = { size: 0, toolRows: [], ...(started === undefined ? {} : { started }) };
  };
  // Undelivered input waits here until the next entry has decided whether the open round ended before it.
  let undelivered: ConversationRow[] = [];
  const placeUndelivered = () => {
    if (!undelivered.length) return;
    rows.push(...undelivered);
    undelivered = [];
    group = undefined;
  };
  for (const entry of entries) {
    if (entry.kind === "user" && entry.delivery) {
      undelivered.push({ kind: "entry", id: entry.id, entry });
      continue;
    }
    if (entry.kind === "user" && (closeRound(false) || !round.size)) startRound(entry);
    else if (
      entry.kind !== "user" &&
      round.last &&
      !round.last.streaming &&
      failedStops.has(round.last.stopReason ?? "") &&
      !(entry.kind === "tool" && round.last.toolCalls?.includes(entry.toolCallId))
    ) {
      if (closeRound(false, true)) startRound(entry);
    }
    placeUndelivered();
    round.size += 1;
    const ended = endTime(entry);
    if (ended !== undefined && (round.ended === undefined || ended > round.ended)) round.ended = ended;
    if (entry.kind === "assistant") round.last = entry;
    if (entry.kind === "tool") {
      if (group) group.push(entry);
      else {
        group = [entry];
        const row = { kind: "tools" as const, id: entry.id, tools: group };
        rows.push(row);
        round.toolRows.push(row);
      }
      continue;
    }
    if (entry.kind === "assistant" && !entry.blocks.some((block) => block.value.trim()) && !assistantNotice(entry)) continue;
    group = undefined;
    rows.push({ kind: "entry", id: entry.id, entry });
  }
  if (!latest.running) closeRound(true);
  placeUndelivered();
  if (!previous.length) return rows;
  const earlier = new Map(previous.map((row) => [row.id, row]));
  return rows.map((row) => {
    const reused = earlier.get(row.id);
    return reused && sameRow(reused, row) ? reused : row;
  });
}

export interface AgentActivity {
  text: string;
  tone: "info" | "warning" | "error";
}

/**
 * A model or Pi reason for display, as the retry notice and the round markers show it: a stable code reads as its
 * text, a provider message as its first line, bounded.
 */
export function reasonText(message: string | undefined): string {
  const line = message?.trim().split("\n", 1)[0] ?? "";
  if (/^[a-z][a-z0-9_]*$/.test(line)) return errorText(line);
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

export function activityForEvent(event: RunEvent["event"]): AgentActivity | null | undefined {
  if (event.type === "issue_run_state") return event.state === "queued" ? { text: "排队中，等待执行名额…", tone: "info" } : null;
  if (event.type === "agent_start" || event.type === "compaction_end" || event.type === "summarization_retry_finished") return null;
  if (event.type === "compaction_start") return { text: "正在压缩上下文…", tone: "info" };
  if (event.type === "auto_retry_start") {
    const reason = reasonText(event.errorMessage);
    return { text: `第 ${event.attempt}/${event.maxAttempts} 次重试${reason ? `（${reason}）` : ""}，${duration(event.delayMs)}后进行…`, tone: "warning" };
  }
  if (event.type === "auto_retry_end") return event.success ? null : { text: "重试失败", tone: "error" };
  if (event.type === "summarization_retry_scheduled") {
    return { text: `第 ${event.attempt}/${event.maxAttempts} 次重试上下文摘要…`, tone: "warning" };
  }
  if (event.type === "summarization_retry_attempt_start") return { text: "正在重建上下文摘要…", tone: "info" };
  // The bubble's 排队中 turning into 未送达 is easy to miss; the status line says it, and screen readers hear it.
  if (event.type === "issue_user_delivery" && event.state === "rejected") return { text: "排队的消息未送达（已取消）", tone: "warning" };
  return undefined;
}

export function duration(value: number | undefined): string {
  if (value === undefined) return "";
  if (value < 1_000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)}s`;
  const seconds = Math.round(value / 1_000);
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3_600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

export function resultText(entry: ToolEntry): string {
  return (
    entry.result?.content
      .filter((part): part is TextContent => part.type === "text")
      .map((part) => part.text)
      .join("\n") ?? ""
  );
}

/** Web labels also translate stable application error codes. */
export function roundLabel(marker: RoundMarker): string {
  const cause = marker.errorCode ? errorText(marker.errorCode) : reasonText(marker.reason);
  if (marker.outcome === "error" && marker.continued) return `出错${cause ? `：${cause.replace(/。$/, "")}` : ""}，随后继续`;
  if (marker.outcome === "error") return `✕ 失败${cause ? `：${cause}` : ""}`;
  if (marker.outcome === "aborted") return `已停止${cause ? `：${cause}` : ""}`;
  return "本轮结束";
}
