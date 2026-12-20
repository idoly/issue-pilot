import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

import { sharedConfig } from "../../issue-pilot.config.ts";
import type { RunEvent } from "./events.ts";

type ToolDisplayResult = { content: Array<TextContent | ImageContent>; displayTruncated?: boolean; structuredContent?: unknown };
type AgentEvent = RunEvent["event"];

export function boundedText(value: string, maximumCharacters: number): string {
  if (value.length <= maximumCharacters) return value;
  const marker = "\n…（显示已截断，保留开头和结尾）…\n";
  const visibleCharacters = maximumCharacters - marker.length;
  const leadingCharacters = Math.ceil(visibleCharacters / 2);
  return `${value.slice(0, leadingCharacters)}${marker}${value.slice(value.length - (visibleCharacters - leadingCharacters))}`;
}

// A display projection only: never modify the result retained by Pi or the event bus.
export function displayToolResult<T extends ToolDisplayResult>(result: T): T {
  // SDK partial results are untyped and may be absent before a tool has output.
  if (!result || !Array.isArray(result.content)) return result;
  const text = result.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const images = result.content.filter((part): part is ImageContent => part.type === "image");
  const displayedText = boundedText(text, sharedConfig.web.agentToolOutputCharacters);
  const display = { ...result };
  // This SDK-only duplicate is for nested execution, not a second unbounded Web payload.
  delete display.structuredContent;
  return {
    ...display,
    ...(text.length > sharedConfig.web.agentToolOutputCharacters ? { displayTruncated: true } : {}),
    content: [...(displayedText ? [{ type: "text" as const, text: displayedText }] : []), ...images],
  };
}

/** HTTP and MCP projection. The Web stream never carries turn_end/agent_end, but MCP issue_conversation replays them. */
export function agentDisplayEvent(envelope: RunEvent): RunEvent {
  const event = envelope.event;
  if (event.type === "tool_execution_end") return { ...envelope, event: { ...event, result: displayToolResult(event.result) } };
  if (event.type === "tool_execution_update") return { ...envelope, event: { ...event, partialResult: displayToolResult(event.partialResult) } };
  if ((event.type === "message_start" || event.type === "message_end") && event.message.role === "toolResult") return { ...envelope, event: { ...event, message: displayToolResult(event.message) } };
  if (event.type === "turn_end") return { ...envelope, event: { ...event, toolResults: event.toolResults.map(displayToolResult) } };
  if (event.type === "agent_end") return { ...envelope, event: { ...event, messages: event.messages.map((message) => (message.role === "toolResult" ? displayToolResult(message) : message)) } };
  return envelope;
}

type DisplayedResult = { details?: unknown; nestedCalls?: unknown };

/** Drops Pi details the Web never reads: the truncation report repeats the output, and nestedCalls replaces a script's own call list. */
function webToolResult<T extends DisplayedResult>(result: T): T {
  if (!result?.details || typeof result.details !== "object" || Array.isArray(result.details)) return result;
  const details = result.details as Record<string, unknown>;
  const dropCalls = result.nestedCalls !== undefined && "calls" in details;
  if (!("truncation" in details) && !dropCalls) return result;
  const { truncation: _truncation, calls, ...rest } = details;
  return { ...result, details: dropCalls || calls === undefined ? rest : { ...rest, calls } };
}

/**
 * The Web conversation's projection: the shared display bound, without fields the Web never reads (thinking
 * signatures, Pi truncation reports, a script's call list once nestedCalls records it). Saved query evidence keeps
 * only its reference, marked truncated: the expanded card reads the complete text. MCP keeps agentDisplayEvent.
 */
export function webDisplayEvent(envelope: RunEvent): RunEvent {
  const displayed = agentDisplayEvent(envelope);
  const event = displayed.event;
  if ((event.type === "message_start" || event.type === "message_end") && event.message.role === "assistant") {
    if (!event.message.content.some((part) => part.type === "thinking" && part.thinkingSignature !== undefined)) return displayed;
    const content = event.message.content.map((part) => {
      if (part.type !== "thinking") return part;
      const { thinkingSignature: _signature, ...unsigned } = part;
      return unsigned;
    });
    return { ...displayed, event: { ...event, message: { ...event.message, content } } };
  }
  if (event.type === "message_end" && event.message.role === "toolResult") return { ...displayed, event: { ...event, message: webToolResult(event.message) } };
  if (event.type === "tool_execution_update") return { ...displayed, event: { ...event, partialResult: webToolResult(event.partialResult) } };
  if (event.type === "tool_execution_end") {
    const result = webToolResult(event.result);
    return { ...displayed, event: { ...event, result: result.queryResult ? { ...result, content: [], displayTruncated: true } : result } };
  }
  return displayed;
}

/**
 * Event types the Web conversation reads. Every type is classified, so a Pi upgrade that adds one fails
 * typechecking until it is. The others repeat messages the Web already has (turn_end, agent_end) or are SDK
 * state it does not show; the bus, the replay buffer and MCP still receive them.
 */
const webEventTypes: Record<AgentEvent["type"], boolean> = {
  agent_start: true,
  agent_end: false,
  agent_settled: false,
  turn_start: false,
  turn_end: false,
  message_start: true,
  message_update: true,
  message_end: true,
  tool_execution_start: true,
  tool_execution_update: true,
  tool_execution_end: true,
  queue_update: false,
  compaction_start: true,
  compaction_end: true,
  entry_appended: true,
  session_info_changed: false,
  thinking_level_changed: false,
  auto_retry_start: true,
  auto_retry_end: true,
  summarization_retry_scheduled: true,
  summarization_retry_attempt_start: true,
  summarization_retry_finished: true,
  bash_execution_update: false,
  session_bound: false,
  session_reset: true,
  issue_run_state: true,
  issue_user: true,
  issue_user_delivery: true,
  issue_status: true,
};

/** Whether the Web Agent stream forwards a live or current event: assistant text/thinking and visible messages only. Transcript replay is not filtered. */
export function webAgentEvent(event: AgentEvent): boolean {
  if (!webEventTypes[event.type]) return false;
  if (event.type === "message_start") return event.message.role === "assistant";
  if (event.type === "message_update") return event.assistantMessageEvent.type === "text_delta" || event.assistantMessageEvent.type === "thinking_delta";
  // The visible input is its issue-pilot-user admission; prompts and hidden custom messages are model-facing copies.
  // A live tool result message repeats its call's tool_execution_end, except for the nested calls Pi attaches to it.
  if (event.type === "message_end") {
    if (event.message.role === "toolResult") return event.message.nestedCalls !== undefined;
    return event.message.role !== "user" && !(event.message.role === "custom" && !event.message.display);
  }
  return true;
}

type MessageUpdateEvent = Extract<AgentEvent, { type: "message_update" }>;

/** Joins two deltas of one content block; the replay buffer and the Web's per-frame batch share it. */
export function mergeMessageUpdates(previous: RunEvent, next: RunEvent): RunEvent | undefined {
  if (previous.event.type !== "message_update" || next.event.type !== "message_update") return undefined;
  const previousUpdate = previous.event.assistantMessageEvent;
  const nextUpdate = next.event.assistantMessageEvent;
  if (!("delta" in previousUpdate) || !("delta" in nextUpdate) || typeof previousUpdate.delta !== "string" || typeof nextUpdate.delta !== "string") return undefined;
  if (previousUpdate.type !== nextUpdate.type || previousUpdate.contentIndex !== nextUpdate.contentIndex) return undefined;
  return {
    ...next,
    event: {
      ...next.event,
      assistantMessageEvent: { ...nextUpdate, delta: previousUpdate.delta + nextUpdate.delta },
    } as MessageUpdateEvent,
  };
}
