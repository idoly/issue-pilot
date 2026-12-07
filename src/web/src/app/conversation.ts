import type { AssistantMessage, ImageContent, NestedToolCalls, TextContent } from "@earendil-works/pi-ai";

import type { RunEvent } from "../data/client";
import type { QueryResultReference } from "../../../agent/query-results";

type ToolResult = { content: Array<TextContent | ImageContent>; details?: unknown; nestedCalls?: NestedToolCalls; displayTruncated?: boolean; queryResult?: QueryResultReference };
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
  hasToolCalls?: boolean;
  /** When the message completed; a streaming message has none yet. */
  at?: string;
}

export type ConversationEntry =
  | { id: string; kind: "user"; text: string; images?: ImageContent[]; at: string }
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
        ...(content.some((part) => part.type === "toolCall") ? { hasToolCalls: true } : {}),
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
      this.put({ id: envelope.id, kind: "user", text: event.message, ...(event.images?.length ? { images: event.images } : {}), at: envelope.createdAt });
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

export interface AgentActivity {
  text: string;
  tone: "info" | "warning" | "error";
}

export function activityForEvent(event: RunEvent["event"]): AgentActivity | null | undefined {
  if (event.type === "issue_run_state") return event.state === "queued" ? { text: "排队中，等待执行名额…", tone: "info" } : null;
  if (event.type === "agent_start" || event.type === "compaction_end" || event.type === "summarization_retry_finished") return null;
  if (event.type === "compaction_start") return { text: "正在压缩上下文…", tone: "info" };
  if (event.type === "auto_retry_start") return { text: `第 ${event.attempt}/${event.maxAttempts} 次重试，${duration(event.delayMs)}后进行…`, tone: "warning" };
  if (event.type === "auto_retry_end") return event.success ? null : { text: "重试失败", tone: "error" };
  if (event.type === "summarization_retry_scheduled") {
    return { text: `第 ${event.attempt}/${event.maxAttempts} 次重试上下文摘要…`, tone: "warning" };
  }
  if (event.type === "summarization_retry_attempt_start") return { text: "正在重建上下文摘要…", tone: "info" };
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
  at?: string;
  durationMs?: number;
}

export type ConversationRow = { kind: "entry"; id: string; entry: Exclude<ConversationEntry, ToolEntry> } | { kind: "tools"; id: string; tools: ToolEntry[] } | RoundMarker;

const roundStops = new Set(["stop", "length", "error", "aborted"]);

function endTime(entry: ConversationEntry): number | undefined {
  const at = entry.kind === "tool" ? Date.parse(entry.startedAt) + (entry.durationMs ?? 0) : entry.kind === "user" || entry.kind === "assistant" ? Date.parse(entry.at ?? "") : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/**
 * Display rows. Assistant messages without visible content (tool calls only) are skipped, so consecutive calls
 * across turns share one tool group. A round ends when its last assistant message stops before the next user
 * message (input sent while running continues the round), or, for the latest round, when the Issue stops running.
 */
export function conversationRows(entries: ConversationEntry[], latest: { running: boolean; lastError?: string | null } = { running: false }): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let group: ToolEntry[] | undefined;
  let round: { size: number; started?: number; ended?: number; last?: AssistantEntry } = { size: 0 };
  const closeRound = (final: boolean): boolean => {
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
      ...(round.ended === undefined ? {} : { at: new Date(round.ended).toISOString() }),
      ...(round.started === undefined || round.ended === undefined ? {} : { durationMs: Math.max(0, round.ended - round.started) }),
    });
    group = undefined;
    return true;
  };
  for (const entry of entries) {
    if (entry.kind === "user" && (closeRound(false) || !round.size)) {
      const started = endTime(entry);
      round = { size: 0, ...(started === undefined ? {} : { started }) };
    }
    round.size += 1;
    const ended = endTime(entry);
    if (ended !== undefined && (round.ended === undefined || ended > round.ended)) round.ended = ended;
    if (entry.kind === "assistant") round.last = entry;
    if (entry.kind === "tool") {
      if (group) group.push(entry);
      else {
        group = [entry];
        rows.push({ kind: "tools", id: entry.id, tools: group });
      }
      continue;
    }
    if (entry.kind === "assistant" && !entry.blocks.some((block) => block.value.trim()) && !assistantNotice(entry)) continue;
    group = undefined;
    rows.push({ kind: "entry", id: entry.id, entry });
  }
  if (!latest.running) closeRound(true);
  return rows;
}
