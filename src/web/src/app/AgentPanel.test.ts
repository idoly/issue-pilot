import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { createSignal, createStore, reconcile } from "solid-js";
import { marked } from "marked";

import { issuePilotConfig } from "../../../../issue-pilot.config";
import type { AgentFooterStats, AgentRunState, IssueDetail, IssueStatus, RunEvent } from "../data/client";
import { EventSourceMock } from "../test-setup";
import { AgentPanel, Conversation, ConversationItem } from "./AgentPanel";
import { AgentDraftStore } from "./agent-drafts";
import { activityForEvent, ConversationProjection, conversationRows, resultText, type ConversationEntry, type ToolEntry } from "./conversation";
import { describeTool } from "./tool-view";
import { errorText } from "./error-text";
import { settle } from "../test-settle";

function issueFixture(fields: Omit<Partial<IssueDetail>, "workspace"> & { workspace?: Partial<IssueDetail["workspace"]> } = {}): IssueDetail {
  const { workspace, ...rest } = fields;
  return {
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
    id: "ISSUE-20260810-001",
    title: "Fixture",
    description: "",
    editVersion: "a".repeat(64),
    priority: "p1",
    type: "defect_fix",
    status: "open",
    assignee: null,
    assigneeSubject: null,
    reporterSubject: "reporter",
    ccSubjects: [],
    service: { key: "service", name: "Service" },
    environmentKey: "dev",
    revision: "revision-1",
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
    workspaceStatus: workspace?.status ?? "ready",
    agentRunning: false,
    resolvedAt: null,
    repositories: [],
    attachments: [],
    collaboratingServices: [],
    relatedIssues: [],
    scopeTransitions: [],
    ccRecipients: [],
    workingDirectory: "/fixture/workspaces/issue",
    ...rest,
    workspace: { status: "ready", sourceAvailable: false, runtimeReady: true, lastError: null, retryable: false, ...workspace },
  };
}

/** The status line's usage details as "label：value" lines; presses the summary to open them when they are closed. */
function usageDetails(): string {
  const panel = document.querySelector(".agent-usage-panel");
  if (!panel) {
    const trigger = screen.getByRole("group", { name: "会话用量" }).querySelector("button");
    if (trigger) fireEvent.click(trigger);
    return "";
  }
  return [...panel.querySelectorAll("dl > div")].map((line) => `${line.querySelector("dt")!.textContent}：${line.querySelector("dd")!.textContent}`).join("\n");
}

const emptyFooter: AgentFooterStats = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  costSource: null,
  latestCacheHitRate: null,
  contextPercent: null,
  contextWindow: 0,
  autoCompact: true,
};

/** A complete snapshot_ready payload. */
function snapshot(fields: {
  agent?: { provider: string; model: string; thinkingLevel: string };
  footer?: AgentFooterStats;
  runState: AgentRunState;
  issueStatus: IssueStatus;
  issueRevision?: string;
}) {
  return { agent: { provider: "", model: "", thinkingLevel: "" }, footer: emptyFooter, issueRevision: "revision-1", ...fields };
}

function applyAgentEvent(entries: ConversationEntry[], event: RunEvent): ConversationEntry[] {
  const projection = new ConversationProjection(entries);
  projection.apply(event);
  return projection.snapshot();
}

function event(payload: RunEvent["event"], id: string = crypto.randomUUID()): RunEvent {
  return { id, issueId: "63ccbb08-d769-47b6-87a6-e93acea184f7", createdAt: "2026-08-06T00:00:00.000Z", event: payload };
}

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return { role: "assistant", content, api: "openai-responses", provider: "test", model: "test-model", usage, stopReason, timestamp: Date.now() };
}

describe("Agent conversation state", () => {
  it("keeps published conversation snapshots unchanged across later deltas and tool completions", () => {
    const projection = new ConversationProjection();
    projection.apply(event({ type: "message_start", message: assistant([], "pending") }, "assistant"));
    projection.apply(event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "first" } }));
    projection.apply(event({ type: "tool_execution_start", toolCallId: "tool", toolName: "read", args: { path: "file.txt" } }, "tool-start"));
    const published = projection.snapshot();
    const saved = structuredClone(published);
    Object.freeze(published);
    projection.apply(event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " second" } }));
    projection.apply(event({ type: "tool_execution_end", toolCallId: "tool", toolName: "read", result: { content: [{ type: "text", text: "complete" }] }, isError: false }));
    expect(published).toEqual(saved);
    const next = projection.snapshot();
    expect(next).toMatchObject([
      { id: "assistant", blocks: [{ value: "first second" }] },
      { id: "tool-start", status: "complete", arguments: { path: "file.txt" } },
    ]);
    const resumed = new ConversationProjection(next);
    resumed.apply(event({ type: "message_end", message: assistant([{ type: "text", text: "finished" }], "stop") }));
    expect(resumed.snapshot()[0]).toMatchObject({ id: "assistant", blocks: [{ value: "finished" }], stopReason: "stop" });
    expect(next[0]).toMatchObject({ streaming: true, blocks: [{ value: "first second" }] });
  });

  it("preserves tool identities and order when a large replay completes calls in reverse order", () => {
    const projection = new ConversationProjection();
    for (let index = 0; index < 5_000; index++)
      projection.apply(
        event({ type: "message_end", message: assistant([{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: `${index}.txt` } }], "toolUse") }, `message-${index}`),
      );
    for (let index = 4_999; index >= 0; index--)
      projection.apply(event({ type: "tool_execution_end", toolCallId: `call-${index}`, toolName: "read", result: { content: [{ type: "text", text: `result-${index}` }] }, isError: false }));
    const entries = projection.snapshot();
    expect(entries).toHaveLength(10_000);
    for (let index = 0; index < 5_000; index++) {
      expect(entries[index * 2 + 1]).toMatchObject({
        id: `message-${index}:call-${index}`,
        kind: "tool",
        status: "complete",
        arguments: { path: `${index}.txt` },
        result: { content: [{ type: "text", text: `result-${index}` }] },
      });
    }
  });

  it("Escape cancels the visible active Issue once without clearing its draft; ignores composition, modifiers and hidden panels", async () => {
    const issue = issueFixture({
      id: "ISSUE-20260810-099",
      title: "Cancel",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "open",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      agentRunning: true,
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    let resolve!: (response: Response) => void;
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockReturnValue(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    );
    const [hidden, setHidden] = createSignal(false);
    const view = render(() =>
      AgentPanel({
        drafts: new AgentDraftStore(),
        issue,
        get hidden() {
          return hidden();
        },
      }),
    );
    try {
      const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
      fireEvent.input(editor, { target: { value: "keep this unsent draft" } });
      fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
      fireEvent.keyDown(editor, { key: "Escape", ctrlKey: true });
      fireEvent.keyDown(editor, { key: "Escape", repeat: true });
      expect(fetchRequest).not.toHaveBeenCalled();
      fireEvent.keyDown(editor, { key: "Escape" });
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(fetchRequest).toHaveBeenCalledOnce();
      expect(fetchRequest.mock.calls[0]?.[0]).toBe(`/api/issues/${issue.id}/abort`);
      expect(fetchRequest.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(editor.value).toBe("keep this unsent draft");
      resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await settle();
      setHidden(true);
      await waitFor(() => expect(view.container.querySelector(".agent-panel")?.hasAttribute("hidden")).toBe(true));
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(fetchRequest).toHaveBeenCalledOnce();
    } finally {
      resolve(new Response(null, { status: 200 }));
      view.unmount();
      fetchRequest.mockRestore();
    }
  });
  it("keeps the server's display projection as is instead of bounding tool output a second time", () => {
    const source = `${"a".repeat(30_000)}${"b".repeat(30_000)}`;
    const entries = applyAgentEvent(
      [],
      event({ type: "tool_execution_end", toolCallId: "call-large", toolName: "sls", result: { content: [{ type: "text", text: source }], displayTruncated: true }, isError: false }),
    );
    const tool = entries[0] as ToolEntry;
    expect(resultText(tool)).toBe(source);
    expect(tool.result?.displayTruncated).toBe(true);
  });

  it("marks display truncation before opening a tool and clears it for a complete shorter result", async () => {
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Truncation",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    // The server bounds the text and flags it; the row says so before the card opens.
    const bounded = { content: [{ type: "text" as const, text: "bounded head\n…（显示已截断，保留开头和结尾）…\nbounded tail" }], displayTruncated: true };
    const [entries, setEntries] = createSignal(applyAgentEvent([], event({ type: "tool_execution_update", toolCallId: "bounded", toolName: "fixture", args: {}, partialResult: bounded })));
    const view = render(() =>
      ConversationItem({
        issue,
        get entry() {
          return entries()[0]!;
        },
      }),
    );
    try {
      const card = view.container.querySelector("details")!;
      expect(card.open).toBe(false);
      expect(view.container.querySelector("pre")).toBeNull();
      expect(card.querySelector("summary")?.textContent).toContain("显示已截断");
      card.open = true;
      fireEvent(card, new Event("toggle"));
      await waitFor(() => expect(view.container.querySelector("pre")?.textContent).toContain("显示已截断"));
      setEntries((current) =>
        applyAgentEvent(
          current,
          event({ type: "tool_execution_end", toolCallId: "bounded", toolName: "fixture", result: { content: [{ type: "text", text: "Complete short result" }] }, isError: false }),
        ),
      );
      await screen.findByText("Complete short result");
      expect(view.container.querySelector("details")).toBe(card);
      expect(card.open).toBe(true);
      expect(card.textContent).not.toContain("显示已截断");
    } finally {
      view.unmount();
    }
  });

  it("uses SDK tool duration when replaying a completed tool without a start event", () => {
    const entries = applyAgentEvent(
      [],
      event({ type: "tool_execution_end", toolCallId: "replayed", toolName: "dms", result: { content: [{ type: "text", text: "ok" }] }, isError: false, durationMs: 4500 }),
    );
    expect(entries[0]).toMatchObject({ kind: "tool", durationMs: 4500, status: "complete" });
  });

  it("assembles Pi streaming events and replaces them with the final message", () => {
    let entries = applyAgentEvent([], event({ type: "message_start", message: assistant([], "pending") }, "message-1"));
    entries = applyAgentEvent(entries, event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "检查" } }));
    entries = applyAgentEvent(entries, event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "完成" } }));
    expect(entries).toEqual([{ id: "message-1", kind: "assistant", blocks: [{ contentIndex: 0, type: "text", value: "检查完成" }], streaming: true }]);

    entries = applyAgentEvent(entries, event({ type: "message_end", message: assistant([{ type: "text", text: "检查已完成" }], "stop") }));
    expect(entries).toEqual([{ id: "message-1", kind: "assistant", blocks: [{ contentIndex: 0, type: "text", value: "检查已完成" }], stopReason: "stop", at: "2026-08-06T00:00:00.000Z" }]);
  });

  it("keeps sparse Pi content indexes out of the rendered block array", () => {
    let entries = applyAgentEvent([], event({ type: "message_start", message: assistant([], "pending") }, "message-1"));
    entries = applyAgentEvent(entries, event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 3, delta: "Visible answer" } }));
    entries = applyAgentEvent(entries, event({ type: "message_update", usage, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Inspecting" } }));
    entries = applyAgentEvent(entries, event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 3, delta: " complete" } }));

    expect(entries).toEqual([
      {
        id: "message-1",
        kind: "assistant",
        blocks: [
          { contentIndex: 0, type: "thinking", value: "Inspecting" },
          { contentIndex: 3, type: "text", value: "Visible answer complete" },
        ],
        streaming: true,
      },
    ]);
  });

  it("keeps thinking separate from visible answer text", () => {
    const entries = applyAgentEvent(
      [],
      event(
        {
          type: "message_end",
          message: assistant(
            [
              { type: "thinking", thinking: "Inspect tests" },
              { type: "text", text: "Tests pass" },
            ],
            "stop",
          ),
        },
        "message-1",
      ),
    );
    expect(entries[0]).toEqual({
      id: "message-1",
      kind: "assistant",
      blocks: [
        { contentIndex: 0, type: "thinking", value: "Inspect tests" },
        { contentIndex: 1, type: "text", value: "Tests pass" },
      ],
      stopReason: "stop",
      at: "2026-08-06T00:00:00.000Z",
    });
  });

  it("shows a thinking block only once it has text", async () => {
    const [entry, setEntry] = createSignal<Extract<ConversationEntry, { kind: "assistant" }>>({
      id: "message-1",
      kind: "assistant",
      blocks: [
        { contentIndex: 0, type: "thinking", value: "" },
        { contentIndex: 1, type: "thinking", value: "  " },
        { contentIndex: 2, type: "text", value: "Answer" },
      ],
      streaming: true,
    });
    const view = render(() =>
      ConversationItem({
        issue: issueFixture(),
        get entry() {
          return entry();
        },
      }),
    );
    try {
      await screen.findByText("Answer");
      expect(view.container.querySelector(".agent-thinking")).toBeNull();
      setEntry((current) => ({ ...current, blocks: [{ ...current.blocks[0]!, value: "Reasoning" }, ...current.blocks.slice(1)] }));
      await waitFor(() => expect(view.container.querySelectorAll(".agent-thinking")).toHaveLength(1));
      expect(view.container.querySelector(".agent-thinking summary")?.textContent).toBe("思考 · 9 字");
    } finally {
      view.unmount();
    }
  });

  it("describes Pi compaction and retry activity", () => {
    expect(activityForEvent(event({ type: "compaction_start", reason: "threshold" }).event)).toEqual({ text: "正在压缩上下文…", tone: "info" });
    // The notice says why Pi retries: a stable code through its text, a provider message by its first line.
    expect(activityForEvent(event({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 2_000, errorMessage: "overloaded" }).event)).toEqual({
      text: "第 2/3 次重试（overloaded），2.0s后进行…",
      tone: "warning",
    });
    expect(activityForEvent(event({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1_000, errorMessage: "model_response_failed" }).event)).toMatchObject({
      text: `第 1/3 次重试（${errorText("model_response_failed")}），1.0s后进行…`,
    });
    expect(activityForEvent(event({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1_000, errorMessage: `529 ${"x".repeat(200)}\nbody` }).event)).toMatchObject({
      text: `第 1/3 次重试（529 ${"x".repeat(116)}…），1.0s后进行…`,
    });
    expect(activityForEvent(event({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1_000, errorMessage: "" }).event)).toMatchObject({ text: "第 1/3 次重试，1.0s后进行…" });
    expect(activityForEvent(event({ type: "auto_retry_end", success: true, attempt: 2 }).event)).toBeNull();
  });

  it("updates one tool row from Pi start through partial and final result", () => {
    let entries = applyAgentEvent([], event({ type: "tool_execution_start", toolCallId: "call-1", toolName: "db", args: { statement: "SELECT 1" } }));
    entries = applyAgentEvent(
      entries,
      event({ type: "tool_execution_update", toolCallId: "call-1", toolName: "db", args: { statement: "SELECT 1" }, partialResult: { content: [{ type: "text", text: "running" }] } }),
    );
    entries = applyAgentEvent(entries, event({ type: "tool_execution_end", toolCallId: "call-1", toolName: "db", result: { content: [{ type: "text", text: "done" }] }, isError: false }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "tool", toolCallId: "call-1", status: "complete", arguments: { statement: "SELECT 1" }, result: { content: [{ text: "done" }] } });
  });

  it("projects codemode calls from the parent's persisted details without duplicate live rows", () => {
    let entries = applyAgentEvent([], event({ type: "tool_execution_start", toolCallId: "script", toolName: "codemode", args: { code: "return await tools.service_query({});" } }));
    const parent = entries;
    entries = applyAgentEvent(entries, event({ type: "tool_execution_start", parentToolCallId: "script", toolCallId: "script/1", toolName: "service_query", args: {} }));
    entries = applyAgentEvent(
      entries,
      event({
        type: "tool_execution_end",
        parentToolCallId: "script",
        toolCallId: "script/1",
        toolName: "service_query",
        result: { content: [{ type: "text", text: "intermediate data" }], details: undefined },
        isError: false,
      }),
    );
    expect(entries).toBe(parent);
    const calls = [
      { id: "script/1", name: "service_query", args: '{"capability":"sls","logstore":"app"}', status: "ok" as const, durationMs: 15 },
      { id: "script/2", name: "service_query", args: "{", status: "error" as const, error: "invalid_service_query_input" },
      { id: "script/3", name: "read", args: '{"path":"notes.md"}', status: "ok" as const },
    ];
    entries = applyAgentEvent(
      entries,
      event({ type: "tool_execution_end", toolCallId: "script", toolName: "codemode", result: { content: [{ type: "text", text: "Summary" }], details: { calls } }, isError: false }),
    );
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain("intermediate data");
    const view = describeTool(entries[0] as ToolEntry);
    expect(view).toMatchObject({ verb: "codemode", target: "3 次调用：service_query×2, read", inputs: [{ lang: "js", text: "return await tools.service_query({});", folded: true }] });
    expect(view.body.kind === "codemode" && view.body.calls.map((call) => [call.status, call.view.verb, call.view.target, call.error])).toEqual([
      ["ok", "SLS", "app", undefined],
      ["error", "查询", "", "invalid_service_query_input"],
      ["ok", "read", "notes.md", undefined],
    ]);
  });

  it("keeps saved nested query evidence on its script's row instead of a separate card", () => {
    const parent = event({ type: "tool_execution_start", toolCallId: "script", toolName: "codemode", args: { code: "return 1" } }, "parent");
    const result = { content: [{ type: "text" as const, text: "{}" }], details: { provider: "aliyun-sls-cli" }, queryResult: { sessionId: "session", entryId: "saved" } };
    const saved = event({ type: "tool_execution_end", parentToolCallId: "script", toolCallId: "script/1", toolName: "service_query", result, isError: false, durationMs: 9 }, "saved");
    const calls = [{ id: "script/1", name: "service_query", args: '{"capability":"sls","logstore":"app"}', status: "ok" as const, durationMs: 9 }];
    const end = event({ type: "tool_execution_end", toolCallId: "script", toolName: "codemode", result: { content: [{ type: "text", text: "done" }], details: { calls } }, isError: false });
    const entries = [parent, saved, saved, end].reduce(applyAgentEvent, [] as ConversationEntry[]);
    expect(entries).toHaveLength(1);
    const script = entries[0] as ToolEntry;
    expect(script.nested).toMatchObject([{ toolCallId: "script/1", parentToolCallId: "script", result: { queryResult: { entryId: "saved" } } }]);
    const view = describeTool(script);
    expect(view.body.kind === "codemode" && view.body.calls[0]?.entry).toMatchObject({ toolCallId: "script/1", arguments: { capability: "sls", logstore: "app" } });
  });

  it("appends visible user messages and images", () => {
    expect(applyAgentEvent([], event({ type: "issue_user", message: "继续检查", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] }))).toMatchObject([
      { kind: "user", text: "继续检查", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] },
    ]);
  });

  it("projects official compaction, branch and custom session messages", () => {
    let entries = applyAgentEvent([], event({ type: "message_end", message: { role: "compactionSummary", summary: "Earlier context", tokensBefore: 42_000, timestamp: Date.now() } }));
    entries = applyAgentEvent(entries, event({ type: "message_end", message: { role: "branchSummary", summary: "Alternate approach", fromId: "branch-1", timestamp: Date.now() } }));
    entries = applyAgentEvent(entries, event({ type: "message_end", message: { role: "custom", customType: "notice", content: "Injected context", display: true, timestamp: Date.now() } }));
    expect(entries).toMatchObject([
      { kind: "summary", summaryType: "compaction", summary: "Earlier context", tokensBefore: 42_000 },
      { kind: "summary", summaryType: "branch", summary: "Alternate approach" },
      { kind: "custom", label: "notice", blocks: [{ type: "text", value: "Injected context" }] },
    ]);
  });

  it("formats consecutive repository reads like Pi CLI", () => {
    const pathsAndRanges = [
      ["/home/idoly/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/user-message.js", 1, 180],
      ["/home/idoly/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js", 1, 260],
      ["/home/idoly/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js", 1, 150],
      ["/home/idoly/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js", 3390, 55],
      ["/home/idoly/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js", 1, 180],
    ] as const;
    const labels = pathsAndRanges.map(([path, offset, limit], index) => {
      const view = describeTool({
        id: `tool-${index}`,
        kind: "tool",
        toolCallId: `call-${index}`,
        name: "read",
        status: "complete",
        startedAt: "2026-08-06T00:00:00.000Z",
        arguments: { path, offset, limit },
      });
      return `${view.verb} ${view.target}${view.extra}`;
    });

    expect(labels).toEqual([
      "read ~/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/user-message.js:1-180",
      "read ~/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js:1-260",
      "read ~/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js:1-150",
      "read ~/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:3390-3444",
      "read ~/issue-pilot/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js:1-180",
    ]);
  });

  it("uses the current issue workspace as tilde", () => {
    const entry = {
      id: "tool-1",
      kind: "tool",
      toolCallId: "call-1",
      name: "read",
      status: "complete",
      startedAt: "2026-08-06T00:00:00.000Z",
      arguments: {
        path: "/fixture/data/workspaces/ISSUE-20260807-001/srm-api-manage/src/PurchaseOrderServiceImpl.java",
        offset: 2940,
        limit: 220,
      },
    } satisfies ConversationEntry;
    expect(describeTool(entry, "/fixture/data/workspaces/ISSUE-20260807-001")).toMatchObject({ target: "~/srm-api-manage/src/PurchaseOrderServiceImpl.java", extra: ":2940-3159" });
    expect(describeTool(entry, "/fixture/data/workspaces/ISSUE-20260807-00").target).toContain("/fixture/data/workspaces/ISSUE-20260807-001/");
    expect(describeTool(entry, "/fixture/data/workspaces/ISSUE-20260807-002").target).toContain("/fixture/data/workspaces/ISSUE-20260807-001/");
  });

  it("uses Pi read range defaults", () => {
    const entry = {
      id: "tool-1",
      kind: "tool",
      toolCallId: "call-1",
      name: "read",
      status: "complete",
      startedAt: "2026-08-06T00:00:00.000Z",
      arguments: { path: "src/index.ts", limit: 20 },
    } satisfies ConversationEntry;
    expect(describeTool(entry)).toMatchObject({ verb: "read", target: "src/index.ts", extra: ":1-20" });
  });

  it("keeps SDK tool cards compact, lazily mounts retained output and preserves expansion across updates", async () => {
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Tool card",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const initial: Extract<ConversationEntry, { kind: "tool" }> = {
      id: "tool-1",
      kind: "tool",
      toolCallId: "call-1",
      name: "bash",
      status: "running",
      startedAt: "2026-08-06T00:00:00.000Z",
      durationMs: 3700,
      arguments: { command: "npm test" },
      result: {
        content: [{ type: "text", text: `\u001b[31m${Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join("\n")}\u001b[0m` }],
        details: { fullOutputPath: "/state/workspaces/issue-20260810-001/full.log" },
        nestedCalls: { calls: [{ id: "nested", name: "service_query", status: "unfinished" }], complete: false },
      },
    };
    const [entry, setEntry] = createStore(initial);
    const view = render(() => ConversationItem({ issue, entry }));
    try {
      const card = view.container.querySelector("details")!;
      expect(card.open).toBe(false);
      expect(card.querySelector("summary")?.getAttribute("aria-label")).toBe("工具 $ npm test");
      expect(view.container.querySelector("pre")).toBeNull();
      card.open = true;
      fireEvent(card, new Event("toggle"));
      await screen.findByText("嵌套调用记录不完整");
      expect(view.container.querySelector("pre.bash")?.textContent).toBe("npm test");
      const output = view.container.querySelector(".agent-terminal")!;
      expect(output.textContent).toContain("line 1\n");
      expect(output.textContent).toContain("line 24");
      expect(output.textContent).not.toContain("\u001b");
      expect(screen.getByRole("button", { name: "展开全部" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "完整输出" }).getAttribute("href")).toBe(`/api/issues/${issue.id}/files/download?path=full.log`);
      setEntry(
        reconcile({
          ...initial,
          status: "error",
          durationMs: 3800,
          result: {
            ...initial.result!,
            content: [{ type: "text", text: `${initial.result!.content[0]!.type === "text" ? initial.result!.content[0].text : ""}\n\nCommand exited with code 2` }],
            details: { fullOutputPath: "https://external.example/private.log" },
            nestedCalls: { calls: [{ id: "nested", name: "service_query", status: "ok" }], complete: true },
          },
        }),
      );
      await screen.findByText("失败");
      expect(view.container.querySelector("details")).toBe(card);
      expect(card.open).toBe(true);
      expect(view.container.querySelector(".agent-terminal")).toBe(output);
      expect(output.textContent).not.toContain("Command exited");
      expect(card.querySelector("summary")?.textContent).toContain("exit 2");
      expect(card.querySelector(".agent-tool-footer")?.textContent).toBe("exit 2 · 3.8s");
      expect(screen.queryByText("嵌套调用记录不完整")).toBeNull();
      expect(screen.queryByRole("link", { name: "完整输出" })).toBeNull();
      card.open = false;
      fireEvent(card, new Event("toggle"));
      await waitFor(() => expect(view.container.querySelector("pre")).toBeNull());
      expect(screen.getByText("失败")).toBeTruthy();
    } finally {
      view.unmount();
    }
  });

  for (const metadataFirst of [false, true])
    it(`retains SDK nested-call metadata ${metadataFirst ? "before" : "after"} the tool completion without duplicate cards`, () => {
      const nestedCalls = { calls: [{ id: "nested", name: "read", status: "unfinished" as const }], complete: false };
      const completion = event({
        type: "tool_execution_end",
        toolCallId: "parent",
        toolName: "custom",
        isError: false,
        durationMs: 123,
        result: { content: [{ type: "text", text: "parent result" }] },
      });
      const metadata = event({
        type: "message_end",
        message: { role: "toolResult", toolCallId: "parent", toolName: "custom", content: [{ type: "text", text: "parent result" }], nestedCalls, isError: false, timestamp: 1, durationMs: 123 },
      });
      const entries = (metadataFirst ? [metadata, completion] : [completion, metadata]).reduce(applyAgentEvent, [] as ConversationEntry[]);
      expect(entries).toHaveLength(1);
      const entry = entries[0] as ToolEntry;
      expect(entry.result?.nestedCalls?.calls).toEqual(nestedCalls.calls);
      expect(entry.result?.nestedCalls?.complete).toBe(false);
      expect(entry.durationMs).toBe(123);
      expect(resultText(entry)).toBe("parent result");
    });

  it("completes a running tool from its saved result when the end event was missed after a reconnect", () => {
    // Parallel tools: the snapshot has the assistant tool call but neither the fast tool's end event nor its result.
    const call = event({ type: "message_end", message: assistant([{ type: "toolCall", id: "fast-read", name: "read", arguments: { path: "a.txt" } }], "toolUse") });
    const result = event({
      type: "message_end",
      message: { role: "toolResult", toolCallId: "fast-read", toolName: "read", content: [{ type: "text", text: "file text" }], isError: false, timestamp: 1 },
    });
    const entries = [call, result].reduce(applyAgentEvent, [] as ConversationEntry[]);
    const tool = entries.find((entry) => entry.kind === "tool") as Extract<ConversationEntry, { kind: "tool" }>;
    expect(tool.status).toBe("complete");
    expect(resultText(tool)).toBe("file text");
    expect(entries.filter((entry) => entry.kind === "tool")).toHaveLength(1);
  });

  it("does not replace a completed tool's recorded result with its saved result message", () => {
    const completion = event({ type: "tool_execution_end", toolCallId: "done", toolName: "read", isError: false, durationMs: 50, result: { content: [{ type: "text", text: "live result" }] } });
    const saved = event({
      type: "message_end",
      message: { role: "toolResult", toolCallId: "done", toolName: "read", content: [{ type: "text", text: "saved result" }], isError: false, timestamp: 1 },
    });
    const entries = [completion, saved].reduce(applyAgentEvent, [] as ConversationEntry[]);
    const tool = entries[0] as Extract<ConversationEntry, { kind: "tool" }>;
    expect(resultText(tool)).toBe("live result");
    expect(tool.durationMs).toBe(50);
  });

  it("leaves Enter to the touch keyboard on coarse pointers and sends with the button", async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => Object.assign(matchMedia(query), { matches: query === "(pointer: coarse)" }));
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
    const view = render(() => AgentPanel({ issue: issueFixture(), drafts: new AgentDraftStore() }));
    try {
      const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
      fireEvent.input(editor, { target: { value: "first line" } });
      // Not prevented: the browser inserts the newline.
      expect(fireEvent.keyDown(editor, { key: "Enter", code: "Enter" })).toBe(true);
      await settle();
      expect(fetchRequest).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
      await waitFor(() => expect(fetchRequest).toHaveBeenCalledOnce());
    } finally {
      view.unmount();
      vi.restoreAllMocks();
    }
  });

  it("checks expanded pasted text before sending and preserves the draft", async () => {
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "open",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const fetchRequest = vi.spyOn(globalThis, "fetch");
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    fireEvent.paste(editor, { clipboardData: { files: [], getData: () => "a".repeat(issuePilotConfig.limits.agentMessageChars + 1) } });
    await waitFor(() => expect(editor.value).toContain("[paste #1"));
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
    expect(await screen.findByText(/超过 50,000 字符上限/)).toBeTruthy();
    expect(editor.value).toContain("[paste #1");
    expect(fetchRequest).not.toHaveBeenCalled();
    view.unmount();
  });

  it("previews pasted images and sends multipart input with the button, without sending on composition or Shift+Enter", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "open",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clipboard-image");
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "clipboard.png", { type: "image/png" });
    fireEvent.paste(editor, { clipboardData: { files: [image], getData: () => "" } });
    expect(await screen.findByAltText("clipboard.png")).toBeTruthy();
    expect(createObjectUrl).toHaveBeenCalledWith(image);
    fireEvent.input(editor, { target: { value: "检查这张图片" } });
    await waitFor(() => expect(editor.value).toBe("检查这张图片"));
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter", isComposing: true });
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter", shiftKey: true });
    expect(fetchRequest).not.toHaveBeenCalled();
    const send = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(fetchRequest).toHaveBeenCalledTimes(1));
    const body = fetchRequest.mock.calls[0]?.[1]?.body;
    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).get("message")).toBe("检查这张图片");
    expect((body as FormData).getAll("images")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByAltText("clipboard.png")).toBeNull());
    await waitFor(() => expect(revokeObjectUrl).toHaveBeenCalledWith("blob:clipboard-image"));
    view.unmount();
  });

  for (const [code, status, warning] of [
    ["issue_already_running", 409, "工单正在被其他操作处理，请稍后重试。"],
    ["resolved_issue_cannot_run_agent", 409, "工单已解决，请先重开后再发送。"],
    ["agent_session_file_incomplete", 500, "会话文件不完整，消息未接收。请保留草稿并联系管理员检查会话文件。"],
    ["agent_session_file_missing", 500, "会话文件缺失，消息未接收。请保留草稿并联系管理员检查会话绑定。"],
    ["issue_root_missing", 500, "工单目录缺失，消息未接收。请保留草稿并联系管理员恢复原目录。"],
    ["invalid_issue_root", 500, "工单目录异常，消息未接收。请保留草稿并联系管理员检查目录。"],
  ] as const)
    it(`keeps the draft and pasted image after ${code}`, async () => {
      const issue = issueFixture({
        id: "ISSUE-20260810-001",
        title: "Test",
        description: "",
        editVersion: "a".repeat(64),
        priority: "p1",
        type: "defect_fix",
        status: "open",
        assignee: null,
        assigneeSubject: null,
        service: { key: "service", name: "Service" },
        updatedAt: new Date().toISOString(),
        repositories: [],
        attachments: [],
        environmentKey: "dev",
        workingDirectory: "/fixture/workspaces/issue",
        workspace: { status: "ready", sourceAvailable: false },
      });
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:uncertain-image");
      const fetchRequest = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: code }), { status }));
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      try {
        const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
        const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "uncertain.png", { type: "image/png" });
        fireEvent.paste(editor, { clipboardData: { files: [image], getData: () => "" } });
        await screen.findByAltText("uncertain.png");
        fireEvent.input(editor, { target: { value: "check the uncertain operation" } });
        await waitFor(() => expect(editor.value).toBe("check the uncertain operation"));
        fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
        expect(await screen.findByText(warning)).toBeTruthy();
        expect(editor.value).toBe("");
        expect(screen.getByText("check the uncertain operation")).toBeTruthy();
        expect(screen.getByAltText("uncertain.png")).toBeTruthy();
        expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(code === "resolved_issue_cannot_run_agent");
        const retry = screen.getByRole("button", { name: "重试（同一消息）" });
        expect(retry).toHaveProperty("disabled", code === "resolved_issue_cannot_run_agent");
        expect(fetchRequest).toHaveBeenCalledTimes(1);
      } finally {
        view.unmount();
      }
    });

  it("retries the retained payload under its original admission ID on explicit request", async () => {
    const issue = issueFixture();
    const fetchRequest = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const panel = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    try {
      const editor = screen.getByLabelText("发送给 Agent");
      fireEvent.input(editor, { target: { value: "retained input" } });
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
      fireEvent.click(await screen.findByRole("button", { name: "重试（同一消息）" }));
      await waitFor(() => expect(screen.queryByLabelText("已提交消息")).toBeNull());
      const requests = fetchRequest.mock.calls.map(([, init]) => ({ id: new Headers(init?.headers).get("x-issue-pilot-message-id"), body: init?.body }));
      expect(requests[0]?.id).toBeTruthy();
      expect(requests).toEqual([requests[0], requests[0]]);
    } finally {
      panel.unmount();
    }
  });

  it("reports workspace activity for tool completions, run-state changes and snapshots only", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const onWorkspaceActivity = vi.fn<() => void>();
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore(), onWorkspaceActivity }));
    try {
      const source = EventSourceMock.instances[0]!;
      source.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
      await waitFor(() => expect(onWorkspaceActivity).toHaveBeenCalledTimes(1));
      source.emit("message", event({ type: "tool_execution_start", toolCallId: "edit", toolName: "edit", args: {} }));
      source.emit("message", event({ type: "tool_execution_end", toolCallId: "edit", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false }));
      source.emit("message", event({ type: "issue_run_state", state: "idle" }));
      await waitFor(() => expect(onWorkspaceActivity).toHaveBeenCalledTimes(3));
    } finally {
      view.unmount();
    }
  });

  it("names the Issue, its title and its state in the narrow-screen identity row", () => {
    EventSourceMock.instances.length = 0;
    for (const [fields, state] of [
      [{ title: "Narrow fixture", workspace: { status: "failed" as const } }, "执行失败"],
      [{ title: "Version fixture", versionName: "1.2.0" }, "进行中"],
    ] as const) {
      const view = render(() => AgentPanel({ issue: issueFixture(fields), drafts: new AgentDraftStore() }));
      const bar = view.container.querySelector(".agent-issue-bar")!;
      expect(bar.querySelector(".issue-key")?.textContent).toBe("ISSUE-20260810-001");
      expect(bar.querySelector(".agent-issue-bar-title")?.textContent).toBe(fields.title);
      expect(bar.querySelector(".ui-badge")?.textContent).toBe(state);
      view.unmount();
    }
  });

  it("updates auxiliary SDK usage without changing the main context or reconnecting", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    const source = EventSourceMock.instances[0]!;
    source.emit(
      "snapshot_ready",
      snapshot({
        agent: { provider: "test", model: "model", thinkingLevel: "medium" },
        footer: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, cost: 0.1, costSource: "unknown", latestCacheHitRate: 90, contextPercent: 10, contextWindow: 10_000, autoCompact: true },
        runState: "idle",
        issueStatus: "pending",
      }),
    );
    const usageGroup = () => screen.getByRole("group", { name: "会话用量" });
    await waitFor(() => expect(usageGroup().textContent?.trim()).toBe("上下文 10% · ↑100 ↓10 · $0.10"));
    expect(view.container.querySelector(".agent-status-run")?.textContent).toContain("model· 思考：中");
    // The summary is a button, so keyboard and touch open the same details a pointer sees.
    await waitFor(() => expect(usageDetails()).toContain("缓存读取 Token（会话累计）：900"));
    expect(screen.getByRole("dialog", { name: "会话用量" })).toBeTruthy();
    expect(usageGroup().querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    fireEvent.input(editor, { target: { value: "draft survives usage updates" } });
    for (const [index, kind] of ["cache_warm", "native_auxiliary"].entries())
      source.emit(
        "message",
        event(
          {
            type: "entry_appended",
            entry: {
              type: "usage",
              id: `usage-${index}`,
              parentId: null,
              timestamp: new Date().toISOString(),
              kind,
              provider: "test",
              model: "model",
              usage: { ...usage, cacheRead: 100, totalTokens: 100, cost: { ...usage.cost, cacheRead: 0.02, total: 0.02 } },
            },
          },
          `auxiliary-${index}`,
        ),
      );
    await waitFor(() => expect(usageDetails()).toContain("缓存读取 Token（会话累计）：1.1k"));
    expect(usageGroup().querySelector("button")?.textContent?.trim()).toBe("上下文 10% · ↑100 ↓10 · $0.14");
    expect(usageDetails()).toBe(
      [
        "输入 Token（会话累计）：100",
        "输出 Token（会话累计）：10",
        "缓存读取 Token（会话累计）：1.1k",
        "最近一次主模型请求的缓存命中率：90.0%",
        "会话累计费用，记录来源不等于最终账单：$0.140（来源未标明）",
        "上下文占用 / 模型上限：10.0% / 10k，自动压缩已开启",
      ].join("\n"),
    );
    expect(editor.value).toBe("draft survives usage updates");
    expect(EventSourceMock.instances).toHaveLength(1);
    view.unmount();
  });

  for (const [stopReason, contextTokens] of [
    ["error", 50],
    ["aborted", 50],
    ["stop", 0],
  ] as const)
    it(`preserves the last context estimate for ${stopReason} with ${contextTokens} usage tokens while accumulating its cost`, async () => {
      EventSourceMock.instances.length = 0;
      const issue = issueFixture({
        id: "ISSUE-20260810-001",
        title: "Context usage",
        description: "",
        editVersion: "a".repeat(64),
        priority: "p1",
        type: "defect_fix",
        status: "pending",
        assignee: null,
        assigneeSubject: null,
        service: { key: "service", name: "Service" },
        updatedAt: new Date().toISOString(),
        repositories: [],
        attachments: [],
        environmentKey: "dev",
        workingDirectory: "/fixture/workspaces/issue",
        workspace: { status: "ready", sourceAvailable: false },
      });
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      const usageTitle = usageDetails;
      try {
        const source = EventSourceMock.instances[0]!;
        source.emit(
          "snapshot_ready",
          snapshot({
            footer: {
              input: 100,
              output: 0,
              cacheRead: 900,
              cacheWrite: 0,
              cost: 0.1,
              costSource: "unknown",
              latestCacheHitRate: 90,
              contextPercent: 10,
              contextWindow: 10_000,
              autoCompact: true,
            },
            runState: "running",
            issueStatus: "pending",
          }),
        );
        await waitFor(() => expect(usageTitle()).toContain("上下文占用 / 模型上限：10.0% / 10k"));
        source.emit(
          "message",
          event({
            type: "message_end",
            message: {
              ...assistant([], stopReason),
              usage: {
                ...usage,
                input: contextTokens,
                totalTokens: contextTokens,
                cost: { ...usage.cost, total: 0.2 },
              },
            },
          }),
        );
        await waitFor(() => expect(usageTitle()).toContain("$0.300（来源未标明）"));
        expect(usageTitle()).toContain("上下文占用 / 模型上限：10.0% / 10k");

        source.emit(
          "message",
          event({
            type: "message_end",
            message: {
              ...assistant([], "stop"),
              usage: { ...usage, input: 2_000, totalTokens: 2_000 },
            },
          }),
        );
        await waitFor(() => expect(usageTitle()).toContain("上下文占用 / 模型上限：20.0% / 10k"));
        expect(usageTitle()).toContain("$0.300（来源未标明）");
      } finally {
        view.unmount();
      }
    });

  for (const [flag, costSource, label] of [
    [true, "provider", "供应商报告"],
    [false, "estimated", "估算"],
    [undefined, "unknown", "来源未标明"],
  ] as const)
    it(`keeps ${costSource} cost provenance consistent across snapshots, live entry types and reconnect`, async () => {
      EventSourceMock.instances.length = 0;
      const issue = issueFixture({
        id: "ISSUE-20260810-001",
        title: "Cost source",
        description: "",
        editVersion: "a".repeat(64),
        priority: "p1",
        type: "defect_fix",
        status: "pending",
        assignee: null,
        assigneeSubject: null,
        service: { key: "service", name: "Service" },
        updatedAt: new Date().toISOString(),
        repositories: [],
        attachments: [],
        environmentKey: "dev",
        workingDirectory: "/fixture/workspaces/issue",
        workspace: { status: "ready", sourceAvailable: false },
      });
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      const cost = (text: string) => waitFor(() => expect(usageDetails()).toContain(`会话累计费用，记录来源不等于最终账单：${text}`));
      try {
        const source = EventSourceMock.instances[0]!;
        const footer = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1, costSource, latestCacheHitRate: null, contextPercent: null, contextWindow: 0, autoCompact: true };
        const charged = { ...usage, cost: { ...usage.cost, total: 0.1, ...(flag === undefined ? {} : { totalFromProvider: flag }) } };
        const base = { parentId: null, timestamp: new Date().toISOString() };
        source.emit("snapshot_ready", snapshot({ footer, runState: "idle", issueStatus: "pending" }));
        await cost(`$0.100（${label}）`);
        source.emit("message", event({ type: "entry_appended", entry: { ...base, type: "usage", id: "auxiliary", kind: "auxiliary", provider: "test", model: "model", usage: charged } }));
        source.emit("message", event({ type: "message_end", message: { ...assistant([], "stop"), usage: charged } }));
        source.emit("message", event({ type: "message_end", message: { role: "toolResult", toolCallId: "nested", toolName: "fixture", content: [], isError: false, usage: charged, timestamp: 1 } }));
        source.emit(
          "message",
          event({ type: "entry_appended", entry: { ...base, type: "compaction", id: "compaction", summary: "Summary", firstKeptEntryId: "compaction", tokensBefore: 0, usage: charged } }),
        );
        source.emit("message", event({ type: "entry_appended", entry: { ...base, type: "branch_summary", id: "branch", fromId: "previous", summary: "Branch", usage: charged } }));
        await cost(`$0.600（${label}）`);
        source.emit(
          "message",
          event({
            type: "entry_appended",
            entry: { ...base, type: "usage", id: "zero", kind: "zero", provider: "test", model: "model", usage: { ...charged, cost: { ...charged.cost, total: 0, totalFromProvider: !flag } } },
          }),
        );
        await cost(`$0.600（${label}）`);
        const mixed = event({
          type: "entry_appended",
          entry: { ...base, type: "usage", id: "mixed", kind: "other", provider: "test", model: "model", usage: { ...charged, cost: { ...charged.cost, totalFromProvider: !flag } } },
        });
        source.emit("message", mixed);
        await cost("$0.700（混合来源）");
        source.emit("message", event({ type: "session_reset" }));
        await waitFor(() => expect(EventSourceMock.instances).toHaveLength(2));
        const resumed = EventSourceMock.instances[1]!;
        resumed.emit("message", mixed);
        resumed.emit("snapshot_ready", snapshot({ footer: { ...footer, cost: 0.7, costSource: "mixed" }, runState: "idle", issueStatus: "pending" }));
        await cost("$0.700（混合来源）");
        expect(usageDetails()).not.toContain("$0.800");
      } finally {
        view.unmount();
      }
    });

  it("distinguishes a queued Issue from an executing round across reconnect and live transitions", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Queued",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    try {
      const source = EventSourceMock.instances[0]!;
      expect(screen.queryByText(/Esc 停止/)).toBeNull();
      source.emit("message", event({ type: "auto_retry_end", success: false, attempt: 3 }));
      source.emit("snapshot_ready", snapshot({ runState: "queued", issueStatus: "pending" }));
      await screen.findByText("排队中，等待执行名额…");
      expect(screen.getByTitle("停止当前处理并取消后续排队，保留未发送草稿").textContent).toContain("Esc 停止");
      expect(screen.queryByText("处理中…")).toBeNull();
      expect(screen.queryByText("重试失败")).toBeNull();
      source.emit("message", event({ type: "issue_run_state", state: "running" }));
      await screen.findByText("处理中…");
      expect(screen.getByText(/Esc 停止/)).toBeTruthy();
      expect(screen.queryByText("排队中，等待执行名额…")).toBeNull();
      source.emit("message", event({ type: "issue_status", status: "complete" }));
      source.emit("message", event({ type: "agent_settled", aborted: false }));
      await settle();
      expect(screen.getByText("处理中…")).toBeTruthy();
      expect(screen.getByText(/Esc 停止/)).toBeTruthy();
      source.emit("message", event({ type: "issue_run_state", state: "queued" }));
      await screen.findByText("排队中，等待执行名额…");
      source.emit("message", event({ type: "issue_run_state", state: "idle" }));
      await waitFor(() => expect(screen.queryByText("排队中，等待执行名额…")).toBeNull());
      expect(screen.queryByText("处理中…")).toBeNull();
      expect(screen.queryByText(/Esc 停止/)).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("renders the real EventSource lifecycle and active transcript", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "in_progress",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "running", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    const source = EventSourceMock.instances[0]!;
    expect(source.url).toBe("/api/issues/ISSUE-20260810-001/agent-stream");
    source.emit("open");
    source.emit("message", event({ type: "message_end", message: assistant([{ type: "text", text: "Rendered from Pi" }], "stop") }, "message-live"));
    source.emit("ready", { agent: { provider: "stale", model: "stale-model", thinkingLevel: "high" }, runState: "idle", issueStatus: "resolved" });
    await settle();
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByText("无模型")).toBeTruthy();
    expect(EventSourceMock.instances).toHaveLength(1);
    source.emit(
      "snapshot_ready",
      snapshot({
        agent: { provider: "test", model: "model", thinkingLevel: "medium" },
        footer: {
          input: 11_000_000,
          output: 1_300_000,
          cacheRead: 498_000_000,
          cacheWrite: 0,
          cost: 385.206,
          costSource: "unknown",
          latestCacheHitRate: 95,
          contextPercent: 32.9,
          contextWindow: 272_000,
          autoCompact: true,
        },
        runState: "idle",
        issueStatus: "in_progress",
      }),
    );
    await waitFor(() => expect(screen.getByText("Rendered from Pi")).toBeTruthy());
    expect(EventSourceMock.instances).toHaveLength(1);
    source.emit("message", event({ type: "issue_status", status: "complete" }, "status-live"));
    const panel = screen.getByRole("region", { name: "ISSUE-20260810-001 Agent 会话" });
    const transcript = panel.querySelector(".agent-scroll") as HTMLDivElement;
    let viewportHeight = 300;
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, get: () => viewportHeight },
      scrollTop: { configurable: true, value: 0, writable: true },
      scrollTo: {
        configurable: true,
        value: ({ top }: ScrollToOptions) => {
          transcript.scrollTop = top!;
        },
      },
    });
    fireEvent.keyDown(panel, { key: "Enter" });
    expect(transcript.scrollTop).toBe(700);
    viewportHeight = 200;
    // A scroll event for the old bottom position reaches the panel before resize observation.
    fireEvent.scroll(transcript);
    await settle();
    expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();
    transcript.scrollTop = 0;
    fireEvent.scroll(transcript);
    source.emit("message", event({ type: "issue_user", message: "Arrived after scrolling" }, "message-unread"));
    await waitFor(() => expect(screen.getByRole("button", { name: "1 条新消息" })).toBeTruthy());
    expect(screen.getByRole("group", { name: "会话用量" }).textContent?.trim()).toBe("上下文 33% · ↑11M ↓1.3M · $385.21");
    expect(screen.getByText("model")).toBeTruthy();
    const composer = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    fireEvent.input(composer, { target: { value: "draft survives replay" } });
    source.emit("message", event({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result: undefined }, "compaction-reconnect"));
    await waitFor(() => expect(EventSourceMock.instances).toHaveLength(2));
    expect(source.closed).toBe(true);
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).value).toBe("draft survives replay");
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.queryByLabelText("放大 Agent")).toBeNull();
    view.unmount();
    expect(source.closed).toBe(true);

    const resolvedView = render(() => AgentPanel({ issue: { ...issue, status: "resolved" }, drafts: new AgentDraftStore() }));
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(true);
    resolvedView.unmount();
  });

  it("reconnects the conversation when a resolved Issue is reopened", async () => {
    EventSourceMock.instances.length = 0;
    const initial = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "resolved",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const [issue, setIssue] = createSignal<IssueDetail>(initial);
    const view = render(() =>
      AgentPanel({
        drafts: new AgentDraftStore(),
        get issue() {
          return issue();
        },
      }),
    );
    const first = EventSourceMock.instances[0]!;
    first.emit("open");
    first.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "resolved" }));
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(true);

    setIssue({ ...initial, status: "open" });

    await waitFor(() => expect(EventSourceMock.instances).toHaveLength(2));
    expect(first.closed).toBe(true);
    expect(first.closeCalls).toBe(1);
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(false);
    const second = EventSourceMock.instances[1]!;
    expect(second.url).toBe(first.url);
    second.emit("open");
    second.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "open" }));
    expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(false);

    view.unmount();
    expect(second.closed).toBe(true);
  });

  it("focuses the conversation without hijacking native tool-card keyboard focus", async () => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "pending",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "prod",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    const panel = screen.getByRole("region", { name: "ISSUE-20260810-001 Agent 会话" });
    const conversation = panel.querySelector(".agent-conversation") as HTMLDivElement;
    const scroller = panel.querySelector(".agent-scroll") as HTMLDivElement;
    const scrollTo = vi.spyOn(scroller, "scrollTo");
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 900 });

    fireEvent.click(conversation);
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: " ", code: "Space" });
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.keyDown(panel, { key: "Enter", code: "Enter" });
    expect(scrollTo).toHaveBeenCalledWith({ top: 900, behavior: "auto" });

    const editor = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    editor.focus();
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const source = EventSourceMock.instances[0]!;
    source.emit("open");
    source.emit("message", event({ type: "tool_execution_end", toolCallId: "keyboard-tool", toolName: "read", result: { content: [] }, isError: false }));
    source.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
    await waitFor(() => expect(panel.querySelector("summary.agent-tool-head")).toBeTruthy());
    const summary = panel.querySelector("summary.agent-tool-head") as HTMLElement;
    scrollTo.mockClear();
    summary.focus();
    fireEvent.click(summary);
    expect(document.activeElement).toBe(summary);
    fireEvent.keyDown(summary, { key: "Enter", code: "Enter" });
    expect(scrollTo).not.toHaveBeenCalled();
    view.unmount();
  });

  it("preserves completed message nodes and selection when another assistant message starts", async ({ onTestFinished }) => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Selection fixture",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "in_progress",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "running", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    onTestFinished(() => {
      window.getSelection()?.removeAllRanges();
      view.unmount();
    });
    const source = EventSourceMock.instances[0]!;
    source.emit("open");
    source.emit("message", event({ type: "message_end", message: assistant([{ type: "text", text: "Stable completed text" }], "stop") }, "completed"));
    source.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "in_progress" }));
    const paragraph = await screen.findByText("Stable completed text");
    const text = paragraph.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 6);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    source.emit("message", event({ type: "message_start", message: assistant([], "pending") }, "next-start"));
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Growing" } }, "next-delta"));
    await screen.findByText("Growing");
    expect(screen.getByText("Stable completed text")).toBe(paragraph);
    expect(paragraph.firstChild).toBe(text);
    expect(window.getSelection()?.toString()).toBe("Stable");
  });

  it("batches streaming deltas per frame and flushes them before the final message", async ({ onTestFinished }) => {
    EventSourceMock.instances.length = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frameId += 1;
      frames.set(frameId, callback);
      return frameId;
    });
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const markdownParse = vi.spyOn(marked, "parse");
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "in_progress",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "running", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    onTestFinished(() => {
      view.unmount();
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
      markdownParse.mockRestore();
    });
    const source = EventSourceMock.instances[0]!;
    source.emit("open");
    source.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "in_progress" }));
    await settle();
    const scroller = view.container.querySelector(".agent-scroll") as HTMLDivElement;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 0, writable: true },
    });
    fireEvent.scroll(scroller);
    source.emit("message", event({ type: "message_start", message: assistant([], "pending") }, "stream-start"));
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "First " } }, "stream-first"));
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "second" } }, "stream-second"));
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "Reasoning" } }, "stream-thinking"));

    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("First second")).toBeNull();
    const scheduled = frames.get(frameId)!;
    frames.delete(frameId);
    scheduled(performance.now());
    await waitFor(() => expect(screen.getByText("First second")).toBeTruthy());
    expect(screen.getByRole("button", { name: "1 条新消息" })).toBeTruthy();
    // Streaming text uses the final Markdown renderer, once per frame, so finishing does not reflow the message.
    const answer = view.container.querySelector(".agent-message.assistant > .markdown-body")!;
    expect(answer.textContent?.trim()).toBe("First second");
    expect(markdownParse).toHaveBeenCalledTimes(2);
    const assistantNode = view.container.querySelector(".agent-message.assistant");
    const thinking = view.container.querySelector<HTMLDetailsElement>(".agent-thinking")!;
    expect(thinking.open).toBe(true);
    expect(thinking.querySelector("summary")?.textContent).toBe("思考 · 9 字");
    expect(thinking.querySelector(".markdown-body")?.textContent?.trim()).toBe("Reasoning");
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " queued" } }, "stream-queued"));
    expect(requestFrame).toHaveBeenCalledTimes(2);
    frames.get(frameId)!(performance.now());
    frames.delete(frameId);
    await screen.findByText("First second queued");
    expect(view.container.querySelector(".agent-message.assistant")).toBe(assistantNode);
    expect(view.container.querySelector(".agent-message.assistant > .markdown-body")).toBe(answer);
    expect(view.container.querySelector(".agent-thinking")).toBe(thinking);
    expect(markdownParse).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 10; index += 1) {
      source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "!" } }, `stream-${index}`));
      source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "?" } }, `stream-extra-${index}`));
      frames.get(frameId)!(performance.now());
      frames.delete(frameId);
      await screen.findByText(`First second queued${"!?".repeat(index + 1)}`);
      expect(view.container.querySelector(".agent-message.assistant")).toBe(assistantNode);
      expect(view.container.querySelector(".agent-message.assistant > .markdown-body")).toBe(answer);
    }
    // One render per frame, however many deltas arrived in it.
    expect(markdownParse).toHaveBeenCalledTimes(13);
    source.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " discarded" } }, "stream-discarded"));
    expect(requestFrame).toHaveBeenCalledTimes(13);
    source.emit(
      "message",
      event(
        {
          type: "message_end",
          message: assistant(
            [
              { type: "text", text: 'Final response<img src="x" onerror="alert(1)">' },
              { type: "thinking", thinking: "Final reasoning" },
            ],
            "stop",
          ),
        },
        "stream-final",
      ),
    );
    await waitFor(() => expect(screen.getByText("Final response")).toBeTruthy());
    expect(view.container.querySelector(".agent-message.assistant > .markdown-body")).toBe(answer);
    expect(cancelFrame).toHaveBeenCalledWith(frameId);
    expect(view.container.querySelector(".agent-message.assistant")).toBe(assistantNode);
    // Thinking folds to its summary once the message is complete.
    await waitFor(() => expect(thinking.open).toBe(false));
    expect(thinking.querySelector("summary")?.textContent).toBe("思考 · 15 字");
    expect(screen.queryByText("Final reasoning")).toBeNull();
    thinking.open = true;
    fireEvent(thinking, new Event("toggle"));
    await screen.findByText("Final reasoning");
    expect(view.container.querySelector(".markdown-body img")?.hasAttribute("onerror")).toBe(false);
    expect(screen.queryByText("First second queued")).toBeNull();
    expect(screen.getByRole("button", { name: "1 条新消息" })).toBeTruthy();
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(screen.queryByRole("button", { name: "1 条新消息" })).toBeNull());
  });

  it("discards pending streaming deltas when a reconnect snapshot replaces the conversation", async ({ onTestFinished }) => {
    EventSourceMock.instances.length = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frameId += 1;
      frames.set(frameId, callback);
      return frameId;
    });
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Test",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "in_progress",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "running", sourceAvailable: false },
    });
    const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
    onTestFinished(() => {
      view.unmount();
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
    });
    const first = EventSourceMock.instances[0]!;
    first.emit("open");
    first.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "in_progress" }));
    first.emit("message", event({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ghost" } }, "ghost"));
    expect(requestFrame).toHaveBeenCalledTimes(1);
    const staleFrame = frames.get(frameId)!;
    first.emit("message", event({ type: "session_reset" }, "reset"));
    await waitFor(() => expect(EventSourceMock.instances).toHaveLength(2));
    const second = EventSourceMock.instances[1]!;
    second.emit("open");
    second.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "in_progress" }));
    // Simulate the frame that was already queued in the browser when the snapshot landed.
    staleFrame(performance.now());
    await settle();
    expect(screen.queryByText("ghost")).toBeNull();
    expect(cancelFrame).toHaveBeenCalledWith(frameId);
  });

  it("keeps unsent drafts across panel remounts and clears them when the identity changes", async ({ onTestFinished }) => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-001",
      title: "Draft fixture",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "open",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    const drafts = new AgentDraftStore();
    const first = render(() => AgentPanel({ issue, drafts }));
    const firstEditor = first.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    fireEvent.input(firstEditor, { target: { value: "unsent question" } });
    expect(firstEditor.value).toBe("unsent question");
    first.unmount();
    EventSourceMock.instances.length = 0;
    const second = render(() => AgentPanel({ issue, drafts }));
    onTestFinished(() => second.unmount());
    const secondEditor = second.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    expect(secondEditor.value).toBe("unsent question");
    drafts.clearAll();
    await waitFor(() => expect((second.getByLabelText("发送给 Agent") as HTMLTextAreaElement).value).toBe(""));
  });

  it("shows an in-flight send after a remount and surfaces its failure there without another remount", async ({ onTestFinished }) => {
    EventSourceMock.instances.length = 0;
    const issue = issueFixture({
      id: "ISSUE-20260810-002",
      title: "Pending send fixture",
      description: "",
      editVersion: "a".repeat(64),
      priority: "p1",
      type: "defect_fix",
      status: "open",
      assignee: null,
      assigneeSubject: null,
      service: { key: "service", name: "Service" },
      updatedAt: new Date().toISOString(),
      repositories: [],
      attachments: [],
      environmentKey: "dev",
      workingDirectory: "/fixture/workspaces/issue",
      workspace: { status: "ready", sourceAvailable: false },
    });
    let respond!: (response: Response) => void;
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    onTestFinished(() => fetchRequest.mockRestore());
    const drafts = new AgentDraftStore();
    const first = render(() => AgentPanel({ issue, drafts }));
    const firstEditor = first.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    fireEvent.input(firstEditor, { target: { value: "slow question" } });
    await waitFor(() => expect(firstEditor.value).toBe("slow question"));
    fireEvent.keyDown(firstEditor, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(fetchRequest).toHaveBeenCalledTimes(1));
    // Navigate away while the message is still in flight, then come back.
    first.unmount();
    EventSourceMock.instances.length = 0;
    const second = render(() => AgentPanel({ issue, drafts }));
    onTestFinished(() => second.unmount());
    const secondEditor = second.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    expect(secondEditor.disabled).toBe(false);
    fireEvent.input(secondEditor, { target: { value: "new independent draft" } });
    respond(new Response(JSON.stringify({ error: "agent_session_file_missing" }), { status: 409 }));
    await second.findByText("会话文件缺失，消息未接收。请保留草稿并联系管理员检查会话绑定。");
    expect(secondEditor.value).toBe("new independent draft");
    expect(second.getByText("slow question")).toBeTruthy();
    expect(secondEditor.disabled).toBe(false);
    expect(second.getByText("会话文件缺失，消息未接收。请保留草稿并联系管理员检查会话绑定。")).toBeTruthy();
    const messageId = new Headers(fetchRequest.mock.calls[0]![1]!.headers).get("X-Issue-Pilot-Message-Id");
    expect(messageId).toBeTruthy();
    // The retained message is never resent on its own: retry under the same ID, restore into an empty draft, or discard.
    expect(second.getByRole("button", { name: "重试（同一消息）" })).toBeTruthy();
    expect(second.getByRole("button", { name: "放回草稿" })).toHaveProperty("disabled", true);
    fireEvent.click(second.getByRole("button", { name: "丢弃" }));
    await waitFor(() => expect(second.queryByText("slow question")).toBeNull());
    expect(secondEditor.value).toBe("new independent draft");
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

  for (const code of ["agent_session_file_missing", "resolved_issue_cannot_run_agent"])
    it(`discards the old identity's failed send after ${code} without restoring images or disabling the new editor`, async ({ onTestFinished }) => {
      const issue = issueFixture({
        id: "ISSUE-20260810-003",
        title: "Identity send fixture",
        description: "",
        editVersion: "a".repeat(64),
        priority: "p1",
        type: "defect_fix",
        status: "open",
        assignee: null,
        assigneeSubject: null,
        service: { key: "service", name: "Service" },
        updatedAt: new Date().toISOString(),
        repositories: [],
        attachments: [],
        environmentKey: "dev",
        workingDirectory: "/fixture/workspaces/issue",
        workspace: { status: "ready", sourceAvailable: false },
      });
      const drafts = new AgentDraftStore();
      let respond!: (response: Response) => void;
      const fetchRequest = vi.spyOn(globalThis, "fetch").mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve;
          }),
      );
      const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:old-identity");
      const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const view = render(() => AgentPanel({ issue, drafts }));
      onTestFinished(() => {
        view.unmount();
        fetchRequest.mockRestore();
        createUrl.mockRestore();
        revokeUrl.mockRestore();
      });
      const editor = view.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
      const image = new File(["fixture image"], "old.png", { type: "image/png" });
      fireEvent.paste(editor, { clipboardData: { files: [image], getData: () => "" } });
      await view.findByAltText("old.png");
      const old = drafts.get(issue.id);
      fireEvent.input(editor, { target: { value: "old identity's question" } });
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(fetchRequest).toHaveBeenCalledOnce());
      drafts.clearAll();
      await waitFor(() => expect(editor.disabled).toBe(false));
      fireEvent.input(editor, { target: { value: "new identity's draft" } });
      respond(new Response(JSON.stringify({ error: code }), { status: 409 }));
      await waitFor(() => expect(old.sending).toBe(false));
      expect(revokeUrl).toHaveBeenCalledWith("blob:old-identity");
      expect(old.images).toEqual([]);
      expect(editor.disabled).toBe(false);
      expect(editor.value).toBe("new identity's draft");
      expect(drafts.get(issue.id).error).toBe("");
    });

  it("reconnects with one close and atomically replaces the replayed transcript", async () => {
    vi.useFakeTimers();
    try {
      EventSourceMock.instances.length = 0;
      const issue = issueFixture({
        id: "ISSUE-20260810-001",
        title: "Test",
        description: "",
        editVersion: "a".repeat(64),
        priority: "p1",
        type: "defect_fix",
        status: "pending",
        assignee: null,
        assigneeSubject: null,
        service: { key: "service", name: "Service" },
        updatedAt: new Date().toISOString(),
        repositories: [],
        attachments: [],
        environmentKey: "prod",
        workingDirectory: "/fixture/workspaces/issue",
        workspace: { status: "ready", sourceAvailable: false },
      });
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      const first = EventSourceMock.instances[0]!;
      first.emit("open");
      first.emit("message", event({ type: "message_end", message: assistant([{ type: "text", text: "Stable before disconnect" }], "stop") }, "message-before"));
      first.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByText("Stable before disconnect")).toBeTruthy();

      first.emit("error");
      first.emit("error");
      expect(first.closeCalls).toBe(1);
      expect(screen.getByText("Stable before disconnect")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(issuePilotConfig.web.agentStreamReconnectMs);
      expect(EventSourceMock.instances).toHaveLength(2);
      expect(first.closeCalls).toBe(1);

      const second = EventSourceMock.instances[1]!;
      second.emit("open");
      second.emit("message", event({ type: "message_end", message: assistant([{ type: "text", text: "Replayed after reconnect" }], "stop") }, "message-after"));
      expect(screen.getByText("Stable before disconnect")).toBeTruthy();
      expect(screen.queryByText("Replayed after reconnect")).toBeNull();
      expect(screen.queryByText("正在加载对话…")).toBeNull();
      expect(screen.queryByText("还没有对话")).toBeNull();
      second.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.queryByText("Stable before disconnect")).toBeNull();
      expect(screen.getByText("Replayed after reconnect")).toBeTruthy();

      view.unmount();
      expect(first.closeCalls).toBe(1);
      expect(second.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Agent conversation loading", () => {
  const issue = issueFixture({
    id: "ISSUE-20261107-001",
    title: "Conversation replay",
    description: "",
    editVersion: "a".repeat(64),
    priority: "p2",
    type: "defect_fix",
    status: "pending",
    assignee: null,
    assigneeSubject: null,
    service: { key: "service", name: "Service" },
    updatedAt: "2026-11-07T00:00:00Z",
    repositories: [],
    attachments: [],
    environmentKey: "prod",
    workingDirectory: "/fixture/workspaces/issue",
    workspace: { status: "ready", sourceAvailable: false },
  });

  for (const hasHistory of [false, true])
    it(`waits for snapshot_ready before displaying ${hasHistory ? "replayed history" : "an empty conversation"}`, async () => {
      vi.useFakeTimers();
      EventSourceMock.instances.length = 0;
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      try {
        const source = EventSourceMock.instances[0]!;
        expect(screen.queryByText("还没有对话")).toBeNull();
        source.emit("open");
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.queryByText("还没有对话")).toBeNull();
        expect(screen.getByText("正在加载对话…")).toBeTruthy();
        if (hasHistory) source.emit("message", event({ type: "issue_user", message: "Previously saved question" }, "saved-question"));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.queryByText("Previously saved question")).toBeNull();
        expect(screen.queryByText("还没有对话")).toBeNull();
        expect(screen.getByText("正在加载对话…")).toBeTruthy();
        source.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.queryByText("正在加载对话…")).toBeNull();
        expect(screen.queryByText("Previously saved question") !== null).toBe(hasHistory);
        expect(screen.queryByText("还没有对话") !== null).toBe(!hasHistory);
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    });

  for (const failure of ["connection", "snapshot"])
    it(`preserves a ${failure} failure until a reconnect supplies a valid snapshot`, async () => {
      vi.useFakeTimers();
      EventSourceMock.instances.length = 0;
      const view = render(() => AgentPanel({ issue, drafts: new AgentDraftStore() }));
      try {
        const first = EventSourceMock.instances[0]!;
        first.emit("open");
        if (failure === "connection") first.emit("error");
        else first.emit("snapshot_ready", { runState: "invalid" });
        await vi.advanceTimersByTimeAsync(0);
        const diagnostic = screen.getByRole("alert").textContent;
        expect(diagnostic).toBeTruthy();
        expect(screen.queryByText("还没有对话")).toBeNull();
        expect(screen.queryByText("正在加载对话…")).toBeNull();
        first.emit("snapshot_ready", {});
        await vi.advanceTimersByTimeAsync(issuePilotConfig.web.agentStreamReconnectMs);
        const second = EventSourceMock.instances[1]!;
        second.emit("open");
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.getByRole("alert").textContent).toBe(diagnostic);
        expect(screen.queryByText("还没有对话")).toBeNull();
        second.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText("还没有对话")).toBeTruthy();
        expect(screen.queryByText("正在加载对话…")).toBeNull();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    });

  it("says what a version's empty conversation is for", async () => {
    EventSourceMock.instances.length = 0;
    const view = render(() => AgentPanel({ issue: { ...issue, versionName: "v8.6.0" }, drafts: new AgentDraftStore() }));
    try {
      const source = EventSourceMock.instances[0]!;
      source.emit("open");
      source.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "open" }));
      expect(await screen.findByText("还没有对话")).toBeTruthy();
      expect(view.container.querySelector(".agent-empty")?.textContent).toBe("还没有对话在这里与 Agent 讨论版本规划、范围和发布说明");
    } finally {
      view.unmount();
    }
  });

  it("requires the new Issue snapshot and ignores readiness from the old stream", async () => {
    vi.useFakeTimers();
    EventSourceMock.instances.length = 0;
    const [current, setCurrent] = createSignal<IssueDetail>(issue);
    const view = render(() =>
      AgentPanel({
        drafts: new AgentDraftStore(),
        get issue() {
          return current();
        },
      }),
    );
    try {
      const first = EventSourceMock.instances[0]!;
      first.emit("open");
      first.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByText("还没有对话")).toBeTruthy();
      setCurrent({ ...issue, id: "ISSUE-20261107-002" });
      await vi.advanceTimersByTimeAsync(0);
      const second = EventSourceMock.instances[1]!;
      second.emit("open");
      first.emit("open");
      first.emit("snapshot_ready", {});
      first.emit("error");
      await vi.advanceTimersByTimeAsync(0);
      expect(first.closed).toBe(true);
      expect(screen.queryByText("还没有对话")).toBeNull();
      expect(screen.getByText("正在加载对话…")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      second.emit("message", event({ type: "issue_user", message: "New Issue question" }, "new-question"));
      second.emit("snapshot_ready", snapshot({ runState: "idle", issueStatus: "pending" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByText("New Issue question")).toBeTruthy();
      expect(screen.queryByText("还没有对话")).toBeNull();
      expect(screen.queryByText("正在加载对话…")).toBeNull();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("disables the composer for a non-developer on a code-writable Issue without touching analysis Issues", async () => {
    const issue = issueFixture();
    const denied = render(() => AgentPanel({ issue, drafts: new AgentDraftStore(), codeWriteAllowed: false }));
    const composer = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    expect(composer.disabled).toBe(true);
    // One explanation, linked to the composer; no placeholder repeats it and no key hints offer keys that do nothing.
    expect(composer.hasAttribute("placeholder")).toBe(false);
    expect(document.getElementById(composer.getAttribute("aria-describedby")!)?.textContent).toContain("开发工单只有开发角色可以发送消息");
    expect(screen.getAllByText(/只有开发角色|仅开发角色/)).toHaveLength(1);
    expect(screen.queryByText(/Enter 发送/)).toBeNull();
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true);
    denied.unmount();

    const analysis = issueFixture({ environmentKey: "prod" });
    const allowed = render(() => AgentPanel({ issue: analysis, drafts: new AgentDraftStore(), codeWriteAllowed: true }));
    const analysisComposer = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    expect(analysisComposer.disabled).toBe(false);
    expect(analysisComposer.hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByText(/开发工单只有开发角色可以发送消息/)).toBeNull();
    expect(screen.getByText(/Enter 发送/)).toBeTruthy();
    allowed.unmount();
  });
});

describe("Conversation rows", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 8, 1, 0, seconds)).toISOString();
  const envelope = (payload: RunEvent["event"], id: string, seconds: number): RunEvent => ({ id, issueId: "issue", createdAt: at(seconds), event: payload });
  const call = (id: string, path: string) => ({ type: "toolCall" as const, id, name: "read", arguments: { path } });
  const done = (id: string, seconds: number) =>
    envelope({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false, durationMs: 1_000 }, `${id}-end`, seconds);
  const round = [
    envelope({ type: "issue_user", message: "Check it" }, "question", 0),
    envelope({ type: "message_end", message: assistant([call("a", "a.ts")], "toolUse") }, "turn-1", 5),
    done("a", 6),
    envelope({ type: "message_end", message: assistant([call("b", "b.ts")], "toolUse") }, "turn-2", 10),
    done("b", 11),
    envelope({ type: "message_end", message: assistant([{ type: "text", text: "Done." }], "stop") }, "answer", 134),
  ];
  const project = (events: RunEvent[]) => events.reduce(applyAgentEvent, [] as ConversationEntry[]);

  it("skips tool-call-only messages so calls across turns share one group, then ends the round", () => {
    const rows = conversationRows(project(round));
    expect(rows.map((row) => (row.kind === "tools" ? `tools:${row.tools.map((tool) => tool.toolCallId).join(",")}` : row.kind === "entry" ? row.entry.kind : row.outcome))).toEqual([
      "user",
      "tools:a,b",
      "assistant",
      "complete",
    ]);
    expect(rows.at(-1)).toMatchObject({ kind: "round", outcome: "complete", durationMs: 134_000, at: at(134) });
  });

  it("keeps the latest round open while it runs and marks a failure with the Issue's error", () => {
    expect(conversationRows(project(round), { running: true }).map((row) => row.kind)).toEqual(["entry", "tools", "entry"]);
    const failed = [...round.slice(0, 3), envelope({ type: "message_end", message: { ...assistant([], "error"), errorMessage: "529 overloaded" } }, "failure", 20)];
    expect(conversationRows(project(failed), { running: false, lastError: "model_response_failed" }).at(-1)).toMatchObject({ kind: "round", outcome: "error", errorCode: "model_response_failed" });
    // Earlier rounds keep the model's own error; the Issue's lastError only describes the latest one.
    const older = conversationRows(project([...failed, envelope({ type: "issue_user", message: "Try again" }, "again", 30)]), { running: true, lastError: "model_response_failed" });
    expect(older.find((row) => row.kind === "round")).toMatchObject({ outcome: "error", reason: "529 overloaded" });
    const aborted = [...round.slice(0, 3), envelope({ type: "message_end", message: { ...assistant([], "aborted"), errorMessage: "Request was aborted" } }, "abort", 20)];
    expect(conversationRows(project(aborted)).at(-1)).toMatchObject({ kind: "round", outcome: "aborted", durationMs: 20_000 });
    expect(conversationRows(project(aborted)).at(-1)).not.toHaveProperty("reason");
  });

  it("continues a round when input arrives while it is still working", () => {
    const steered = [...round.slice(0, 3), envelope({ type: "issue_user", message: "Also check c" }, "steer", 7), ...round.slice(3)];
    const rows = conversationRows(project(steered));
    expect(rows.filter((row) => row.kind === "round")).toEqual([expect.objectContaining({ outcome: "complete", durationMs: 134_000 })]);
  });

  it("ends a failed or aborted round when a retry continues without new input, keeping that message's own calls in it", () => {
    const aborted = [
      ...round.slice(0, 3),
      envelope({ type: "message_end", message: { ...assistant([{ type: "text", text: "Reading b" }, call("b", "b.ts")], "aborted"), errorMessage: "Request was aborted" } }, "abort", 20),
    ];
    const retried = [...aborted, envelope({ type: "message_end", message: assistant([{ type: "text", text: "Continued." }], "stop") }, "retry", 60)];
    const rows = conversationRows(project(retried));
    expect(rows.map((row) => (row.kind === "tools" ? `tools:${row.tools.map((tool) => tool.toolCallId).join(",")}` : row.kind === "entry" ? row.entry.kind : row.outcome))).toEqual([
      "user",
      "tools:a",
      "assistant",
      "tools:b",
      "aborted",
      "assistant",
      "complete",
    ]);
    expect(rows[4]).toMatchObject({ kind: "round", outcome: "aborted", continued: true, durationMs: 20_000 });
    expect(rows[6]).toMatchObject({ kind: "round", outcome: "complete", durationMs: 0 });
    // The aborted message's call never ran: its finished round settles it, while a running round does not.
    expect(rows[3]).toMatchObject({ kind: "tools", settled: true });
    expect(conversationRows(project(aborted), { running: true }).find((row) => row.kind === "tools" && row.tools[0]!.toolCallId === "b")).not.toHaveProperty("settled");
    const failed = [...round.slice(0, 3), envelope({ type: "message_end", message: { ...assistant([], "error"), errorMessage: "529 overloaded" } }, "failure", 20), done("c", 30)];
    // An attempt the work went on from (Pi's automatic retry) is marked as continued, not as a failed round.
    expect(conversationRows(project(failed)).filter((row) => row.kind === "round")).toMatchObject([{ outcome: "error", reason: "529 overloaded", continued: true }, { outcome: "complete" }]);
    expect(conversationRows(project(failed.slice(0, -1))).at(-1)).not.toHaveProperty("continued");
  });

  it("keeps queued and undelivered input out of rounds", () => {
    const kinds = (rows: ReturnType<typeof conversationRows>) => rows.map((row) => (row.kind === "tools" ? "tools" : row.kind === "entry" ? row.entry.kind : row.outcome));
    const queued = envelope({ type: "issue_user", message: "Waiting for a slot", delivery: "queued" }, "queued", 200);
    const cancelled = envelope({ type: "issue_user", message: "Stopped before it ran", delivery: "rejected" }, "cancelled", 210);
    // Input waiting while idle neither starts a round of its own nor moves the finished round's marker below it.
    const waiting = conversationRows(project([...round, queued]));
    expect(kinds(waiting)).toEqual(["user", "tools", "assistant", "complete", "user"]);
    expect(waiting[3]).toMatchObject({ kind: "round", outcome: "complete", durationMs: 134_000, at: at(134) });
    expect(kinds(conversationRows(project([...round, cancelled])))).toEqual(["user", "tools", "assistant", "complete", "user"]);
    // The latest round keeps the Issue's error even when undelivered input follows it.
    const failed = [...round.slice(0, 3), envelope({ type: "message_end", message: { ...assistant([], "error"), errorMessage: "529 overloaded" } }, "failure", 20), cancelled];
    expect(conversationRows(project(failed), { running: false, lastError: "model_response_failed" }).at(-2)).toMatchObject({ kind: "round", outcome: "error", errorCode: "model_response_failed" });
    // A later delivered message starts the next round from its own time, not the undelivered one's.
    const next = [
      ...round,
      cancelled,
      envelope({ type: "issue_user", message: "Again" }, "again", 300),
      envelope({ type: "message_end", message: assistant([{ type: "text", text: "Fine." }], "stop") }, "fine", 310),
    ];
    const rows = conversationRows(project(next));
    expect(kinds(rows)).toEqual(["user", "tools", "assistant", "complete", "user", "user", "assistant", "complete"]);
    expect(rows.at(-1)).toMatchObject({ durationMs: 10_000 });
    // Input queued while the round runs stays where it was sent and the round goes on around it.
    const steered = [...round.slice(0, 3), envelope({ type: "issue_user", message: "Later", delivery: "queued" }, "later", 7), ...round.slice(3)];
    expect(kinds(conversationRows(project(steered)))).toEqual(["user", "tools", "user", "tools", "assistant", "complete"]);
    expect(conversationRows(project(steered)).at(-1)).toMatchObject({ durationMs: 134_000 });
    expect(kinds(conversationRows(project([...round.slice(0, 3), queued]), { running: true }))).toEqual(["user", "tools", "user"]);
  });

  it("words round markers as the retry notice does and keeps the model's own reason in the title", () => {
    const longReason = `Provider returned 500: ${"upstream overloaded ".repeat(10)}\n{"error":"details"}`;
    const failure = (reason: string, id: string, seconds: number) => envelope({ type: "message_end", message: { ...assistant([], "error"), errorMessage: reason } }, id, seconds);
    const entries = project([
      ...round.slice(0, 3),
      failure(longReason, "provider", 20),
      done("c", 30),
      failure("model_response_idle_timeout", "timeout", 40),
      done("d", 50),
      envelope({ type: "message_end", message: { ...assistant([{ type: "text", text: "Stopping" }], "aborted"), errorMessage: "Request was aborted" } }, "abort", 60),
    ]);
    const view = render(() => Conversation({ issue: issueFixture(), entries }));
    try {
      const markers = [...view.container.querySelectorAll(".agent-round-end")];
      const labels = markers.map((marker) => marker.querySelector("span")!);
      expect(labels.map((label) => label.textContent)).toEqual([
        `出错：${longReason.split("\n", 1)[0]!.slice(0, 120)}…，随后继续`,
        "出错：等待模型输出超时，本轮已停止。请先核对已完成的操作，再决定是否重试，随后继续",
        "已停止",
      ]);
      expect(labels.map((label) => label.getAttribute("title"))).toEqual([longReason, "model_response_idle_timeout", null]);
    } finally {
      view.unmount();
    }
  });

  it("reuses unchanged rows so a streaming delta re-renders only what it changed", () => {
    const streaming = new ConversationProjection(project(round.slice(0, 5)));
    const first = conversationRows(streaming.snapshot(), { running: true });
    streaming.apply(envelope({ type: "message_start", message: assistant([], "stop") }, "stream", 20));
    streaming.apply(envelope({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Partial" } }, "delta", 21));
    const next = conversationRows(streaming.snapshot(), { running: true }, first);
    expect(next.slice(0, first.length)).toEqual(first);
    first.forEach((row, index) => expect(next[index]).toBe(row));
    expect(next).toHaveLength(first.length + 1);
  });

  it("shows a running call of a finished round as unfinished", async () => {
    EventSourceMock.instances.length = 0;
    const view = render(() => AgentPanel({ issue: issueFixture(), drafts: new AgentDraftStore() }));
    try {
      const source = EventSourceMock.instances[0]!;
      source.emit("message", round[0]!);
      source.emit("message", envelope({ type: "message_end", message: { ...assistant([call("a", "a.ts")], "aborted"), errorMessage: "Request was aborted" } }, "abort", 5));
      source.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "open" }));
      await waitFor(() => expect(view.container.querySelector(".agent-tool .agent-tool-state")?.textContent).toBe("执行中"));
      source.emit("message", event({ type: "issue_run_state", state: "idle" }));
      await waitFor(() => expect(view.container.querySelector(".agent-tool .agent-tool-state")?.textContent).toBe("未完成"));
      expect(view.container.querySelector(".agent-tool")?.classList.contains("running")).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it("marks input that waits for a round, drops the mark once started and shows cancelled input as not delivered", async () => {
    EventSourceMock.instances.length = 0;
    const view = render(() => AgentPanel({ issue: issueFixture({ agentRunning: true }), drafts: new AgentDraftStore() }));
    try {
      const source = EventSourceMock.instances[0]!;
      source.emit("message", envelope({ type: "issue_user", message: "Replayed cancelled", delivery: "rejected" }, "old", 0));
      source.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "open" }));
      source.emit("message", envelope({ type: "issue_user", message: "Pulled later", delivery: "queued" }, "pulled", 1));
      source.emit("message", envelope({ type: "issue_user", message: "Cancelled later", delivery: "queued" }, "cancelled", 2));
      const bubble = async (text: string) => (await screen.findByText(text)).closest(".agent-message.user")!;
      expect((await bubble("Replayed cancelled")).querySelector(".agent-delivery")?.textContent).toBe("未送达（已取消）");
      expect((await bubble("Pulled later")).querySelector(".agent-delivery")?.textContent).toBe("排队中");
      source.emit("message", event({ type: "issue_user_delivery", entryId: "pulled", state: "started" }));
      source.emit("message", event({ type: "issue_user_delivery", entryId: "cancelled", state: "rejected" }));
      await waitFor(async () => expect((await bubble("Pulled later")).querySelector(".agent-delivery")).toBeNull());
      expect((await bubble("Cancelled later")).querySelector(".agent-delivery")?.textContent).toBe("未送达（已取消）");
      // The status line, a live region, also says it, so the change is not only a label under a bubble.
      await waitFor(() => expect(view.container.querySelector('.agent-status-run[aria-live="polite"]')?.textContent).toContain("排队的消息未送达（已取消）"));
    } finally {
      view.unmount();
    }
  });

  it("renders the round end and the user message time, and stops a running round from the composer", async () => {
    EventSourceMock.instances.length = 0;
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const view = render(() => AgentPanel({ issue: issueFixture({ agentRunning: true }), drafts: new AgentDraftStore() }));
    try {
      const source = EventSourceMock.instances[0]!;
      for (const item of round.slice(0, 5)) source.emit("message", item);
      source.emit("snapshot_ready", snapshot({ runState: "running", issueStatus: "open" }));
      await screen.findByText("Check it");
      expect(view.container.querySelectorAll(".agent-tools")).toHaveLength(1);
      expect(view.container.querySelectorAll(".agent-tools .agent-tool")).toHaveLength(2);
      expect(view.container.querySelector(".agent-message.user time")?.getAttribute("datetime")).toBe(at(0));
      expect(view.container.querySelector(".agent-round-end")).toBeNull();
      // The visible text is the accessible name (WCAG 2.5.3).
      const stop = screen.getByRole("button", { name: "停止" });
      expect(stop.hasAttribute("aria-label")).toBe(false);
      fireEvent.click(stop);
      expect(fetchRequest).toHaveBeenCalledOnce();
      expect(fetchRequest.mock.calls[0]?.[0]).toBe("/api/issues/ISSUE-20260810-001/abort");
      source.emit("message", round[5]!);
      source.emit("message", event({ type: "issue_run_state", state: "idle" }));
      const marker = await waitFor(() => {
        const found = view.container.querySelector(".agent-round-end");
        expect(found).toBeTruthy();
        return found!;
      });
      // Plain text that reads as shown, not a separator whose label may go unread.
      expect(marker.hasAttribute("role")).toBe(false);
      expect(marker.textContent).toContain("本轮结束");
      expect(marker.textContent).toContain("2m14s");
      expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    } finally {
      view.unmount();
      fetchRequest.mockRestore();
    }
  });
});
