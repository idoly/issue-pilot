import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  UserMessageComponent,
  AssistantMessageComponent,
  ToolExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Text, Container } from "@earendil-works/pi-tui";
import { conversationRows, type ConversationEntry, type ToolEntry } from "./projection.ts";

// No text from a model, tool, or pasted draft is a terminal control stream. Preserve tabs
// and hard line breaks only. This projection never mutates Pi's persisted messages.
export function plainText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[^\t\n\x20-\x7e\u00a0-\uffff]/g, "");
}

const textBlock = (value: string) => ({ type: "text" as const, text: plainText(value) });
const image = "[图片]";

function tool(entry: ToolEntry, ui: TUI, unfinished: boolean) {
  const args = entry.arguments;
  // Pi's generic renderers pass top-level argument strings through as text; nested values are JSON.
  const safeArgs =
    args && typeof args === "object" && !Array.isArray(args)
      ? Object.fromEntries(Object.entries(args).map(([key, value]) => [plainText(key), typeof value === "string" ? plainText(value) : value]))
      : typeof args === "string"
        ? plainText(args)
        : args;
  // An empty display definition selects Pi's own collapsible header and result fallback.
  // Executable tools and extension callbacks never enter this process.
  const component = new ToolExecutionComponent(plainText(entry.name), entry.toolCallId, safeArgs, { showImages: false }, {}, ui, "");
  const result = entry.result;
  if (result || entry.status !== "running" || unfinished) {
    const content = (result?.content ?? []).map((part) => textBlock(part.type === "text" ? part.text : image));
    const notes = [];
    if (unfinished) notes.push("未完成");
    if (result?.queryResult) notes.push("已保存查询结果 · 在会话记录查看");
    else if (result?.displayTruncated) notes.push("显示已截断");
    if (entry.nested?.length) notes.push("内含 " + entry.nested.length + " 个查询结果 · 在会话记录查看");
    if (notes.length) content.unshift(textBlock(notes.join("\n")));
    component.updateResult(
      { content, isError: unfinished || entry.status === "error", ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }) },
      !unfinished && entry.status === "running",
    );
  }
  return component;
}

function display(entry: Exclude<ConversationEntry, ToolEntry>): Component {
  switch (entry.kind) {
    case "user": {
      const text = [plainText(entry.text), ...(entry.images ?? []).map(() => image)].join("\n");
      const component = new UserMessageComponent(text);
      if (entry.delivery) component.addChild(new Text(entry.delivery === "queued" ? "排队中" : "未送达（已取消）", 1, 0));
      return component;
    }
    case "assistant": {
      const component = new AssistantMessageComponent();
      // The display protocol intentionally omits provider metadata and usage. Pi's renderer
      // reads only content, stopReason and errorMessage, not the underlying request.
      const message = {
        role: "assistant",
        content: entry.blocks.map((block) => (block.type === "thinking" ? { type: "thinking", thinking: plainText(block.value) } : textBlock(block.value))),
        // The shared round marker below owns failures and cancellation, even for empty replies.
        stopReason: entry.stopReason === "length" ? "length" : "stop",
      } as AssistantMessage;
      component.updateContent(message, entry.streaming);
      return component;
    }
    case "summary": {
      const summary = plainText(entry.summary);
      return entry.summaryType === "branch"
        ? new BranchSummaryMessageComponent({ role: "branchSummary", summary, fromId: null, timestamp: 0 })
        : new CompactionSummaryMessageComponent({ role: "compactionSummary", summary, tokensBefore: entry.tokensBefore ?? 0, timestamp: 0 });
    }
    case "custom":
      return new CustomMessageComponent({
        role: "custom",
        customType: plainText(entry.label),
        display: true,
        timestamp: 0,
        content: entry.blocks.map((block) => textBlock(block.type === "text" ? block.value : image)),
      });
  }
}

/** ConversationProjection preserves identities for unmodified rows between frames. */
export class PiTranscript extends Container {
  private readonly rows = new WeakMap<ConversationEntry, Component>();
  private readonly unfinished = new WeakMap<ToolEntry, ToolExecutionComponent>();
  private expanded = false;

  toggleTools() {
    this.expanded = !this.expanded;
    for (const row of this.children) if (row instanceof ToolExecutionComponent) row.setExpanded(this.expanded);
  }

  update(entries: ConversationEntry[], ui: TUI, status: { running: boolean; lastError?: string | null }) {
    this.clear();
    const lines = conversationRows(entries, status);
    for (const item of lines) {
      if (item.kind === "round") {
        if (item.outcome !== "complete")
          this.addChild(
            new Text(
              plainText(
                [item.outcome === "aborted" ? "已停止" : "✕ 失败", item.errorCode ?? item.reason?.split("\n", 1)[0]?.slice(0, 120), item.continued ? "随后继续" : null].filter(Boolean).join(" · "),
              ),
              1,
              0,
            ),
          );
        continue;
      }
      if (item.kind === "tools") {
        for (const entry of item.tools) {
          const unfinished = !!item.settled && entry.status === "running";
          const cache = unfinished ? this.unfinished : this.rows;
          let component = cache.get(entry);
          if (!component) {
            const fresh = tool(entry, ui, unfinished);
            if (this.expanded) fresh.setExpanded(true);
            cache.set(entry, fresh);
            component = fresh;
          }
          this.addChild(component);
        }
        continue;
      }
      let row = this.rows.get(item.entry);
      if (!row) {
        row = display(item.entry);
        this.rows.set(item.entry, row);
      }
      this.addChild(row);
    }
    if (!status.running && status.lastError && !lines.some((line) => line.kind === "round" && line.errorCode)) this.addChild(new Text(plainText("✕ 失败 · " + status.lastError), 1, 0));
  }
}
