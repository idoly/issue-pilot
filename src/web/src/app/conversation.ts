import type { TextContent } from "@earendil-works/pi-ai";
import type { RunEvent } from "../data/client";
import type { ToolEntry, RoundMarker } from "../../../agent/terminal/projection.ts";
import { errorText } from "./error-text";
export * from "../../../agent/terminal/projection.ts";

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
