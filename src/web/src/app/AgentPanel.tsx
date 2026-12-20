import { Badge, Button } from "../ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover";
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from "solid-js";

import { sharedConfig } from "../../../../issue-pilot.config.ts";
import {
  agentStreamUrl,
  abortAgent,
  createAgentMessageId,
  sendAgentMessage,
  type AgentCostSource,
  type AgentFooterStats,
  type IssueDetail,
  type IssueStatus,
  type AgentRunState,
  type RunEvent,
} from "../data/client";
import { mergeMessageUpdates } from "../../../agent/event-display.ts";
import { contextTokens, mergeFooterUsage, validAssistantUsage } from "../../../agent/usage.ts";
import { ArrowDown, ChevronRight } from "../ui/icons";
import { IssueMarkdown } from "./IssueMarkdown";
import {
  activityForEvent,
  ConversationProjection,
  assistantNotice,
  conversationRows,
  duration,
  roundLabel,
  type AgentActivity,
  type AssistantEntry,
  type ConversationEntry,
  type ConversationRow,
  type RoundMarker,
} from "./conversation";
import { AgentStreamController } from "./agent-stream";
import { errorText, type ErrorTexts } from "./error-text";
import { coarsePointer, executionBadge, executionState, thinkingLevelLabel } from "./model";
import { revokeImages, type AgentDraftImage, type SubmittedAgentMessage, type AgentDraftStore } from "./agent-drafts";
import { ToolCall } from "./ToolCall";
import "./agent.css";

const sendErrors: ErrorTexts = { agent_session_changed: "会话已更新，请核对当前对话后再发送。", issue_already_running: "工单正在被其他操作处理，请稍后重试。" };

// One formatter for every row: toLocaleTimeString with options builds a new one per call, which dominated long sessions.
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Local clock time of a message or round end; other days also show the date. */
function clockTime(value: string | undefined, now = new Date()): string {
  const date = value ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "";
  const time = timeFormat.format(date);
  return date.toDateString() === now.toDateString() ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function SessionSummaryEntry(props: { issue: IssueDetail; entry: Extract<ConversationEntry, { kind: "summary" }> }) {
  const label = () => (props.entry.summaryType === "compaction" ? "上下文已压缩" : "分支摘要");
  const description = () => (props.entry.summaryType === "compaction" ? `压缩前 ${(props.entry.tokensBefore ?? 0).toLocaleString()} tokens` : "");
  return (
    <Collapsible class="agent-summary" render={(attrs) => <section {...attrs} />}>
      <CollapsibleTrigger>
        <strong>{label()}</strong>
        <Show when={description()}>
          <span>{description()}</span>
        </Show>
        <ChevronRight size={14} />
      </CollapsibleTrigger>
      <CollapsiblePanel class="agent-summary-content">
        <IssueMarkdown issue={props.issue} source={props.entry.summary} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

function CustomMessageEntry(props: { issue: IssueDetail; entry: Extract<ConversationEntry, { kind: "custom" }> }) {
  return (
    <section class="agent-custom-message">
      <span class="agent-custom-label">{props.entry.label}</span>
      <For each={props.entry.blocks}>
        {(block) =>
          block.type === "text" ? (
            <IssueMarkdown issue={props.issue} source={block.value} />
          ) : (
            <img class="agent-inline-image" src={`data:${block.mimeType};base64,${block.data}`} alt="Custom message" />
          )
        }
      </For>
    </section>
  );
}

/** Streaming text goes through the same Markdown renderer, once per animation frame, so finishing does not reflow. */
function AssistantText(props: { issue: IssueDetail; value: string; streaming: boolean }) {
  return <IssueMarkdown issue={props.issue} source={props.value} cache={!props.streaming} />;
}

/** Thinking stays open while it is the block being streamed and folds once the answer or the message moves on. */
function ThinkingBlock(props: { issue: IssueDetail; value: string; live: boolean }) {
  const [open, setOpen] = createSignal(() => props.live);
  return (
    <details class="agent-thinking" open={open()} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>思考 · {props.value.length.toLocaleString()} 字</summary>
      <Show when={open()}>
        <AssistantText issue={props.issue} value={props.value} streaming={props.live} />
      </Show>
    </details>
  );
}

function AssistantMessage(props: { issue: IssueDetail; entry: AssistantEntry }) {
  // Every delta publishes a new entry; these memos keep unchanged blocks from rendering their Markdown again.
  const streaming = createMemo(() => props.entry.streaming === true);
  const lastBlock = createMemo(() => props.entry.blocks.length - 1);
  return (
    <div class="agent-message assistant">
      <For each={props.entry.blocks} keyed={(block) => block.contentIndex}>
        {(block, index) => (
          <Show when={block().type === "thinking"} fallback={<AssistantText issue={props.issue} value={block().value} streaming={streaming()} />}>
            {/* Some models send thinking without its text; there is nothing to show until text arrives. */}
            <Show when={block().value.trim()}>
              <ThinkingBlock issue={props.issue} value={block().value} live={streaming() && index() === lastBlock()} />
            </Show>
          </Show>
        )}
      </For>
      <Show when={assistantNotice(props.entry)}>{(notice) => <div class="agent-message-notice">{notice()}</div>}</Show>
    </div>
  );
}

export function ConversationItem(props: { issue: IssueDetail; entry: ConversationEntry; userSubject?: string }) {
  // Match render callbacks take an argument; zero-argument functions are accessors that can recreate DOM.
  return (
    <Switch>
      <Match when={props.entry.kind === "user"}>
        {(_matched) => {
          const entry = () => props.entry as Extract<ConversationEntry, { kind: "user" }>;
          return (
            <div class="agent-message user">
              <div class="agent-bubble">
                <IssueMarkdown issue={props.issue} source={entry().text} />
                <For each={entry().images ?? []}>{(image) => <img class="agent-inline-image" src={`data:${image.mimeType};base64,${image.data}`} alt="用户粘贴的图片" />}</For>
              </div>
              <Show when={entry().delivery}>
                {(delivery) => (
                  <span class={["agent-delivery", delivery()]} title={delivery() === "queued" ? "已接收，等待 Agent 处理" : "停止或范围变化后取消，Agent 没有收到这条消息"}>
                    {delivery() === "queued" ? "排队中" : "未送达（已取消）"}
                  </span>
                )}
              </Show>
              <Show when={clockTime(entry().at)}>
                <time class="agent-time" datetime={entry().at}>
                  {clockTime(entry().at)}
                </time>
              </Show>
            </div>
          );
        }}
      </Match>
      <Match when={props.entry.kind === "assistant"}>
        <AssistantMessage issue={props.issue} entry={props.entry as AssistantEntry} />
      </Match>
      <Match when={props.entry.kind === "tool"}>
        <ToolCall issue={props.issue} entry={props.entry as Extract<ConversationEntry, { kind: "tool" }>} userSubject={props.userSubject} />
      </Match>
      <Match when={props.entry.kind === "summary"}>
        <SessionSummaryEntry issue={props.issue} entry={props.entry as Extract<ConversationEntry, { kind: "summary" }>} />
      </Match>
      <Match when={props.entry.kind === "custom"}>
        <CustomMessageEntry issue={props.issue} entry={props.entry as Extract<ConversationEntry, { kind: "custom" }>} />
      </Match>
    </Switch>
  );
}

/** A round's end as plain text, so assistive technology reads it as it reads; the model's own reason is the label's title. */
function RoundEnd(props: { marker: RoundMarker }) {
  const facts = () => [duration(props.marker.durationMs), clockTime(props.marker.at)].filter(Boolean);
  return (
    <div class={["agent-round-end", props.marker.outcome, props.marker.continued && "continued"]}>
      <span title={props.marker.reason}>{roundLabel(props.marker)}</span>
      <For each={facts()}>{(fact) => <span>{fact}</span>}</For>
    </div>
  );
}

const rowOf = <K extends ConversationRow["kind"]>(row: ConversationRow, kind: K) => (row.kind === kind ? (row as Extract<ConversationRow, { kind: K }>) : undefined);

/** The transcript as display rows: consecutive tool calls share one group and finished rounds end with a marker. */
export function Conversation(props: { issue: IssueDetail; entries: ConversationEntry[]; running?: boolean; userSubject?: string }) {
  // Only the live panel knows whether the latest round still runs; history shows every round as finished.
  // Unchanged rows keep their objects, so a streaming delta re-renders only the rows it changed.
  const rows = createMemo<ConversationRow[]>((previous) =>
    conversationRows(props.entries, props.running === undefined ? { running: false } : { running: props.running, lastError: props.issue.workspace.lastError }, previous ?? []),
  );
  return (
    <For each={rows()} keyed={(row) => row.id}>
      {(row) => (
        <Switch>
          <Match when={rowOf(row(), "tools")}>
            {(group) => (
              <div class="agent-tools">
                <For each={group().tools} keyed={(tool) => tool.toolCallId}>
                  {(tool) => <ToolCall issue={props.issue} entry={tool()} settled={group().settled} userSubject={props.userSubject} />}
                </For>
              </div>
            )}
          </Match>
          <Match when={rowOf(row(), "round")}>{(marker) => <RoundEnd marker={marker()} />}</Match>
          <Match when={rowOf(row(), "entry")}>{(item) => <ConversationItem issue={props.issue} entry={item().entry} userSubject={props.userSubject} />}</Match>
        </Switch>
      )}
    </For>
  );
}

function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens < 10_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  return `${Math.round(tokens / 1_000_000)}M`;
}

const emptyFooter = (): AgentFooterStats => ({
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
});

function footerAfterEvent(current: AgentFooterStats, event: RunEvent["event"]): AgentFooterStats {
  const message = event.type === "message_end" && typeof event.message === "object" ? event.message : undefined;
  const usage =
    event.type === "entry_appended" && (event.entry.type === "usage" || event.entry.type === "compaction" || event.entry.type === "branch_summary")
      ? event.entry.usage
      : message?.role === "assistant" || message?.role === "toolResult"
        ? message.usage
        : undefined;
  if (!usage) return current;
  const next = mergeFooterUsage(current, usage);
  if (message?.role !== "assistant") return next;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  // Shared with the server snapshot: failed or empty requests cannot replace the last context estimate.
  const validContext = validAssistantUsage(message);
  return {
    ...next,
    latestCacheHitRate: promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : null,
    contextPercent: validContext && current.contextWindow > 0 ? (contextTokens(usage) / current.contextWindow) * 100 : current.contextPercent,
  };
}

const costSourceLabels: Record<AgentCostSource, string> = { provider: "供应商报告", estimated: "估算", unknown: "来源未标明", mixed: "混合来源" };

/** The status line keeps context share, tokens and cost; every metric and what it means is in its popover. */
function footerUsage(footer: AgentFooterStats): { summary: string; details: Array<{ label: string; value: string }> } {
  const contextPercent = footer.contextPercent === null ? "?" : `${footer.contextPercent.toFixed(1)}%`;
  const tokens = [footer.input ? `↑${formatTokens(footer.input)}` : "", footer.output ? `↓${formatTokens(footer.output)}` : ""].filter(Boolean).join(" ");
  const summary = [footer.contextWindow > 0 ? `上下文 ${footer.contextPercent === null ? "?" : `${Math.round(footer.contextPercent)}%`}` : "", tokens, footer.cost ? `$${footer.cost.toFixed(2)}` : ""];
  const details: Array<[label: string, value: string]> = [
    ["输入 Token（会话累计）", footer.input ? formatTokens(footer.input) : ""],
    ["输出 Token（会话累计）", footer.output ? formatTokens(footer.output) : ""],
    ["缓存读取 Token（会话累计）", footer.cacheRead ? formatTokens(footer.cacheRead) : ""],
    ["缓存写入 Token（会话累计）", footer.cacheWrite ? formatTokens(footer.cacheWrite) : ""],
    ["最近一次主模型请求的缓存命中率", footer.latestCacheHitRate !== null && (footer.cacheRead > 0 || footer.cacheWrite > 0) ? `${footer.latestCacheHitRate.toFixed(1)}%` : ""],
    ["会话累计费用，记录来源不等于最终账单", footer.cost ? `$${footer.cost.toFixed(3)}${footer.costSource === null ? "" : `（${costSourceLabels[footer.costSource]}）`}` : ""],
    ["上下文占用 / 模型上限", footer.contextWindow > 0 ? `${contextPercent} / ${formatTokens(footer.contextWindow)}，自动压缩${footer.autoCompact ? "已开启" : "已关闭"}` : ""],
  ];
  return {
    summary: summary.filter(Boolean).join(" · "),
    details: details.filter(([, value]) => value).map(([label, value]) => ({ label, value })),
  };
}

export function AgentPanel(props: {
  issue: IssueDetail;
  hidden?: boolean;
  /** Called when a tool finishes, the run state changes or the stream reconnects: workspace files may have changed. */
  onWorkspaceActivity?: () => void;
  drafts: AgentDraftStore;
  userSubject?: string;
  /** Mirrors the server role gate for code-writable Issues; omitting it leaves the composer to the server's answer. */
  codeWriteAllowed?: boolean;
}) {
  const [snapshot, setSnapshot] = createSignal<number>();
  const [sending, setSending] = createSignal(false);
  const [runState, setRunState] = createSignal<AgentRunState | undefined>(undefined);
  const processing = () => (runState() === undefined ? props.issue.agentRunning : runState() !== "idle");
  const [issueStatus, setIssueStatus] = createSignal<IssueStatus>(untrack(() => props.issue.status));
  const [error, setError] = createSignal("");
  /** Connection failures are not draft failures; a draft reload must not erase them. */
  const [streamError, setStreamError] = createSignal("");
  const draftStore = props.drafts;
  let sessionVersion: string;
  const activeRecord = createMemo(() => {
    draftStore.revision();
    return draftStore.get(props.issue.id);
  });
  let draftRecord = untrack(activeRecord);
  createEffect(activeRecord, (record) => draftStore.observe(record));
  const [submitted, setSubmitted] = createSignal<SubmittedAgentMessage | undefined>(draftRecord.submitted);
  const [draft, setDraftValue] = createSignal(draftRecord.text);
  const [images, setImagesValue] = createSignal<AgentDraftImage[]>(draftRecord.images);
  const setDraft = (value: string) => {
    draftRecord.text = value;
    setDraftValue(value);
  };
  const setImages = (value: AgentDraftImage[] | ((current: AgentDraftImage[]) => AgentDraftImage[])) => {
    const next = typeof value === "function" ? value(draftRecord.images) : value;
    draftRecord.images = next;
    setImagesValue(next);
  };
  const loadDraft = (record: typeof draftRecord) => {
    draftRecord = record;
    setDraftValue(draftRecord.text);
    setImagesValue(draftRecord.images);
    setError(draftRecord.error);
    setSending(draftRecord.sending);
    setSubmitted(draftRecord.submitted);
  };
  const [entries, setEntries] = createSignal<ConversationEntry[]>([]);
  let projection = new ConversationProjection();
  const [unread, setUnread] = createSignal(0);
  const [atLatest, setAtLatest] = createSignal(true);
  const [activity, setActivity] = createSignal<AgentActivity | null>(null);
  const [agent, setAgent] = createSignal({ provider: "", model: "", thinkingLevel: "" });
  const [footer, setFooter] = createSignal<AgentFooterStats>(emptyFooter());
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let transcript!: HTMLDivElement;
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let conversation!: HTMLDivElement;
  let followLatest = true;
  let followedTop = 0;
  let issueGeneration = 0;
  const unreadEntryIds = new Set<string>();
  let messageUpdateFrame: number | undefined;
  // Streaming deltas wait for the next animation frame, joined per content block, and apply in one pass.
  let pendingMessageUpdates: RunEvent[] = [];
  createEffect(
    () => ({ revision: draftStore.revision(), record: activeRecord() }),
    ({ record }) => loadDraft(record),
  );

  const codeWriteAllowed = () => props.codeWriteAllowed !== false;
  const canSend = () => issueStatus() !== "resolved" && codeWriteAllowed();
  // Check the live generation as well as Solid's last committed snapshot.
  const ready = () => {
    const generation = snapshot();
    return generation !== undefined && streamController.isCurrent(generation) && draftStore.isCurrent(props.issue.id, draftRecord) && !props.hidden;
  };
  const canDispatch = () => ready() && canSend();
  const canSubmit = () => canDispatch() && !sending() && !submitted() && (images().length > 0 || /\S/.test(draft()));
  const usage = createMemo(() => footerUsage(footer()));
  const issueState = () => executionState(props.issue);
  const clearUnread = () => {
    unreadEntryIds.clear();
    setUnread(0);
  };
  const setFollowLatest = (value: boolean) => {
    followLatest = value;
    setAtLatest(value);
  };
  const keepLatest = () => {
    if (!followLatest || props.hidden || !transcript.isConnected) return;
    followedTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight);
    transcript.scrollTo({ top: followedTop, behavior: "auto" });
  };
  const scrollLatest = () => {
    setFollowLatest(true);
    keepLatest();
    clearUnread();
  };
  createEffect(
    () => props.hidden,
    (hidden) => {
      if (hidden) return;
      const observer = new ResizeObserver(keepLatest);
      observer.observe(transcript);
      observer.observe(conversation);
      return () => observer.disconnect();
    },
  );
  /** Abort belongs to the Issue, not the panel which can already be displaying a different Issue. */
  const interrupt = () => {
    const key = props.issue.id;
    const record = draftRecord;
    if (record.aborting || !processing() || !ready()) return;
    record.aborting = true;
    void abortAgent(key, sessionVersion)
      .catch((failure: unknown) => {
        if (draftStore.isCurrent(key, record))
          record.error = failure instanceof Error && failure.message === "agent_session_changed" ? "会话已更新，未停止新会话。" : failure instanceof Error ? failure.message : "agent_abort_failed";
      })
      .finally(() => {
        record.aborting = false;
        draftStore.changed(record);
      });
  };
  const handlePanelKeyDown = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    // Portal events can reach the panel even though the native dialog owns keyboard interaction.
    if (event.target instanceof Element && event.target.closest("dialog[open]")) return;
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!processing() || !ready()) return;
    event.preventDefault();
    event.stopPropagation();
    interrupt();
  };
  const removeImage = (url: string) =>
    setImages((current) => {
      const removed = current.find((image) => image.url === url);
      if (removed) URL.revokeObjectURL(removed.url);
      return current.filter((image) => image.url !== url);
    });
  const updateConversation = (events: RunEvent[]) => {
    for (const event of events) projection.apply(event);
    const next = projection.snapshot();
    if (followLatest) {
      setEntries(next);
      return;
    }
    let added: ConversationEntry[] = [];
    const generation = issueGeneration;
    setEntries((current) => {
      // Live events replace entries in place or append them. Reconnect snapshots have their own path.
      if (next.length > current.length) added = next.slice(current.length);
      return next;
    });
    queueMicrotask(() => {
      if (generation !== issueGeneration || followLatest || !added.length) return;
      for (const { id } of added) unreadEntryIds.add(id);
      setUnread(unreadEntryIds.size);
    });
  };
  const applyPendingMessageUpdates = () => {
    const pending = pendingMessageUpdates;
    pendingMessageUpdates = [];
    if (pending.length) updateConversation(pending);
  };
  const flushMessageUpdates = () => {
    if (messageUpdateFrame !== undefined) window.cancelAnimationFrame(messageUpdateFrame);
    messageUpdateFrame = undefined;
    applyPendingMessageUpdates();
  };
  const discardMessageUpdates = () => {
    if (messageUpdateFrame !== undefined) window.cancelAnimationFrame(messageUpdateFrame);
    messageUpdateFrame = undefined;
    pendingMessageUpdates = [];
  };
  const append = (event: RunEvent) => {
    if (event.event.type === "message_update") {
      const last = pendingMessageUpdates.at(-1);
      const merged = last && mergeMessageUpdates(last, event);
      if (merged) pendingMessageUpdates[pendingMessageUpdates.length - 1] = merged;
      else pendingMessageUpdates.push(event);
      if (messageUpdateFrame === undefined)
        messageUpdateFrame = window.requestAnimationFrame(() => {
          messageUpdateFrame = undefined;
          applyPendingMessageUpdates();
        });
      return;
    }
    flushMessageUpdates();
    updateConversation([event]);
    setFooter((current) => footerAfterEvent(current, event.event));
    const type = event.event.type;
    if (event.event.type === "issue_run_state") setRunState(event.event.state);
    const nextActivity = activityForEvent(event.event);
    if (nextActivity !== undefined) setActivity(nextActivity);
    if (type === "issue_status") setIssueStatus(event.event.status === "complete" ? "pending" : "open");
  };
  const streamController = new AgentStreamController(agentStreamUrl, sharedConfig.web.agentStreamReconnectMs, sharedConfig.web.agentStreamStaleMs, {
    onConnection: (connected) => {
      if (!connected) setSnapshot(undefined);
    },
    onError: (reported) => {
      if (!reported && ["agent_event_connection_failed", "agent_event_protocol_error"].includes(streamError())) setStreamError("");
      else if (reported) setStreamError(reported);
    },
    onSessionBound: (version) => {
      sessionVersion = version;
    },
    onSnapshot: (payload, replay, generation) => {
      setSnapshot(generation);
      sessionVersion = payload.sessionVersion;
      // The snapshot is authoritative; deltas queued by the previous connection must not replay over it.
      discardMessageUpdates();
      projection = replay.projection;
      setEntries(projection.snapshot());
      setFooter(payload.footer);
      // A reconnect must not yank a reader who scrolled back through history.
      if (followLatest) clearUnread();
      setActivity(payload.runState === "queued" || payload.runState === "idle" ? (activityForEvent({ type: "issue_run_state", state: payload.runState }) ?? null) : replay.activity);
      setAgent(payload.agent);
      setIssueStatus(payload.issueStatus);
      setRunState(payload.runState);
      props.onWorkspaceActivity?.();
      queueMicrotask(keepLatest);
    },
    onEvent: (envelope) => {
      append(envelope);
      if (envelope.event.type === "tool_execution_end" || envelope.event.type === "issue_run_state") props.onWorkspaceActivity?.();
    },
  });
  createEffect(
    () => props.hidden,
    (hidden) => {
      const sync = () => streamController.setVisible(!document.hidden && !hidden);
      sync();
      document.addEventListener("visibilitychange", sync);
      return () => document.removeEventListener("visibilitychange", sync);
    },
  );
  const connect = (issueId: string, resetForIssue = false) => {
    if (resetForIssue) {
      // A new Issue always opens at its latest message, whatever the previous transcript's scroll was.
      setFollowLatest(true);
      followedTop = 0;
      discardMessageUpdates();
      projection = new ConversationProjection();
      setEntries([]);
      setFooter(emptyFooter());
      clearUnread();
      setStreamError("");
      setRunState(undefined);
      setActivity(null);
      setAgent({ provider: "", model: "", thinkingLevel: "" });
    }
    streamController.connect(issueId);
  };
  // Both first send and explicit retry dispatch the same immutable submission. Never regenerate a retry's ID or binding.
  const submit = (retry = false) => {
    const record = draftRecord;
    if (!canDispatch() || record.sending) return;
    let submission = record.submitted;
    if (retry !== Boolean(submission)) return;
    if (!submission) {
      const { text, images } = record;
      const message = text.trim() || (images.length ? "请分析这些图片。" : "");
      if (!message) return;
      if (message.length > sharedConfig.limits.agentMessageChars) {
        record.error = `消息共 ${message.length.toLocaleString()} 字符，超过 ${sharedConfig.limits.agentMessageChars.toLocaleString()} 字符上限，请分段发送。`;
        setError(record.error);
        return;
      }
      submission = { id: createAgentMessageId(), sessionVersion, text, message, images };
      record.submitted = submission;
      setDraft("");
      setImages([]);
    }
    record.sending = true;
    record.error = "";
    draftStore.changed(record);
    void dispatch(record, submission);
  };
  const dispatch = async (record: typeof draftRecord, submission: SubmittedAgentMessage) => {
    const { issueId } = record;
    const generation = snapshot()!;
    try {
      await sendAgentMessage(
        issueId,
        submission.message,
        submission.images.map(({ file }) => file),
        submission.id,
        submission.sessionVersion,
      );
      if (draftStore.isCurrent(issueId, record)) {
        revokeImages(submission.images);
        record.submitted = undefined;
      }
    } catch (cause) {
      if (!draftStore.isCurrent(issueId, record)) return;
      const code = cause instanceof Error ? cause.message : "agent_message_failed";
      if (code === "resolved_issue_cannot_run_agent" && streamController.isCurrent(generation) && props.issue.id === issueId) setIssueStatus("resolved");
      record.error = errorText(code, sendErrors);
    } finally {
      record.sending = false;
      draftStore.changed(record);
    }
  };
  const releaseSubmission = (restore: boolean) => {
    const value = draftRecord.submitted;
    if (!value || draftRecord.sending || (restore && (draftRecord.text || draftRecord.images.length))) return;
    if (restore) {
      draftRecord.text = value.text;
      draftRecord.images = value.images;
    } else revokeImages(value.images);
    draftRecord.submitted = undefined;
    draftRecord.error = "";
    draftStore.changed(draftRecord);
  };
  const pasteImages = (pastedImages: File[]) => {
    const limits = sharedConfig.limits.agentImage;
    const current = draftRecord.images;
    const accepted = pastedImages.filter((file) => ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type));
    if (accepted.length !== pastedImages.length) {
      setError("invalid_agent_image");
      return;
    }
    if (
      current.length + accepted.length > limits.files ||
      accepted.some((file) => file.size > limits.fileBytes) ||
      [...current.map(({ file }) => file), ...accepted].reduce((total, file) => total + file.size, 0) > limits.requestBytes
    ) {
      setError("agent_image_limit_exceeded");
      return;
    }
    setImages([...current, ...accepted.map((file) => ({ file, url: URL.createObjectURL(file) }))]);
  };
  createEffect(
    () => ({ id: props.issue.id, status: props.issue.status, record: activeRecord() }),
    ({ id, status, record }, previous) => {
      setIssueStatus(status);
      if (previous?.id === id && previous.record === record) {
        if (previous.status === "resolved" && status === "open") connect(id);
        return;
      }
      issueGeneration += 1;
      connect(id, true);
    },
  );
  onCleanup(() => {
    issueGeneration += 1;
    discardMessageUpdates();
    streamController.dispose();
  });

  return (
    <section class="agent-panel" aria-label={`${props.issue.id} Agent 会话`} tabindex={0} hidden={props.hidden} onKeyDown={handlePanelKeyDown}>
      {/* Shown only on narrow screens, where the conversation pane hides the details: the Issue stays identifiable. */}
      <div class="agent-issue-bar">
        <span class="issue-key">{props.issue.id}</span>
        <span class="agent-issue-bar-title" title={props.issue.title}>
          {props.issue.title}
        </span>
        <Badge status={executionBadge[issueState().key]} text={issueState().label} />
      </div>
      <div class="agent-transcript">
        <div
          ref={transcript}
          class="agent-scroll ip-scrollbar"
          tabindex={0}
          onScroll={(event) => {
            const { clientHeight, scrollHeight, scrollTop } = event.currentTarget;
            if (!clientHeight) return;
            const nearLatest = scrollHeight - clientHeight - scrollTop < 32;
            // A queued programmatic scroll can arrive after resize but before the ResizeObserver.
            if (followLatest && !nearLatest && followedTop > 0 && Math.abs(scrollTop - followedTop) < 1) return;
            setFollowLatest(nearLatest);
            if (nearLatest) {
              followedTop = scrollTop;
              clearUnread();
            }
          }}
        >
          <div ref={conversation} class="agent-conversation" role="log">
            <Conversation issue={props.issue} entries={entries()} running={processing()} userSubject={props.userSubject} />
            <Show when={!entries().length && !streamError()}>
              <div class="agent-empty">
                <Show when={snapshot()} fallback="正在加载对话…">
                  <span>还没有对话</span>
                </Show>
              </div>
            </Show>
          </div>
        </div>
        <Show when={!atLatest()}>
          <Button class={`agent-scroll-latest${unread() > 0 ? " has-unread" : ""}`} shape="round" size="small" icon={<ArrowDown size={14} />} onClick={scrollLatest}>
            {unread() > 0 ? `${unread()} 条新消息` : "回到最新"}
          </Button>
        </Show>
      </div>
      <div class="agent-dock ip-scrollbar">
        <Show when={submitted()}>
          {(value) => (
            <div class="agent-submitted" role="group" aria-label="已提交消息">
              <p>
                <strong>{sending() ? "正在发送" : "发送未确认"}</strong>
                <span title={value().message}>{value().message.split("\n", 1)[0]}</span>
                <For each={value().images}>{(image) => <img src={image.url} alt={image.file.name || "已提交图片"} />}</For>
              </p>
              <Show when={!sending()}>
                <div class="agent-submitted-actions">
                  <Button size="small" disabled={!canDispatch()} title="用原消息 ID 重发；已接收的消息不会再执行一次" onClick={() => submit(true)}>
                    重试（同一消息）
                  </Button>
                  <Button size="small" disabled={Boolean(draft() || images().length)} title="草稿为空时可放回" onClick={() => releaseSubmission(true)}>
                    放回草稿
                  </Button>
                  <Button size="small" type="text" onClick={() => releaseSubmission(false)}>
                    丢弃
                  </Button>
                </div>
              </Show>
            </div>
          )}
        </Show>
        <div class="agent-composer-gutter">
          <div class="agent-composer">
            <Show when={images().length}>
              <div class="agent-composer-images">
                <For each={images()}>
                  {(image) => (
                    <figure>
                      <img src={image.url} alt={image.file.name || "待发送图片"} />
                      <button type="button" aria-label={`移除图片 ${image.file.name || "未命名"}`} onClick={() => removeImage(image.url)}>
                        ×
                      </button>
                    </figure>
                  )}
                </For>
              </div>
            </Show>
            <Show when={activeRecord()} keyed>
              {(record) => (
                <textarea
                  rows={2}
                  aria-label="发送给 Agent"
                  placeholder={canSend() ? "补充消息或粘贴图片…" : undefined}
                  value={draft()}
                  disabled={!canDispatch()}
                  onInput={(event) => {
                    if (record === draftRecord && canDispatch()) setDraft(event.currentTarget.value);
                    else event.currentTarget.value = record.text;
                  }}
                  onPaste={(event) => {
                    if (record !== draftRecord || !canDispatch()) return;
                    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
                    if (!files.length) return;
                    event.preventDefault();
                    pasteImages(files);
                  }}
                  onKeyDown={(event) => {
                    if (record !== draftRecord || event.key !== "Enter" || event.shiftKey || event.isComposing || event.defaultPrevented || coarsePointer()) return;
                    event.preventDefault();
                    if (event.repeat) return;
                    submit();
                    // Input and Enter may share one Solid flush. Reflect a synchronous draft transfer now.
                    if (event.currentTarget.value !== record.text) event.currentTarget.value = record.text;
                  }}
                />
              )}
            </Show>
            <Show when={!canSend()}>
              <p class="agent-composer-notice" role="status">
                {issueStatus() === "resolved" ? "工单已解决，重开后可发送" : "开发工单只有开发角色可以发送消息；该工单的 Agent 会以开发人员的 Git 身份修改和推送代码。"}
              </p>
            </Show>
            <div class="agent-composer-actions">
              {/* Key hints only where the keys work: a disabled composer has none, and touch devices hide them. */}
              <span class="agent-composer-hints">
                <Show when={canDispatch()}>
                  Enter 发送 · Shift+Enter 换行
                  <Show when={processing()}>
                    <span title="停止当前处理并取消后续排队，保留未发送草稿"> · Esc 停止</span>
                  </Show>
                </Show>
              </span>
              <Show when={processing()}>
                <Button size="small" danger disabled={!ready()} onClick={interrupt}>
                  停止
                </Button>
              </Show>
              <Button type="primary" size="small" aria-label="发送消息" loading={sending()} disabled={!canSubmit()} onClick={() => submit()}>
                {sending() ? "发送中" : "发送"}
              </Button>
            </div>
          </div>
        </div>
        <Show when={streamError()}>
          <div class="agent-panel-error" role="alert">
            {errorText(streamError())}
          </div>
        </Show>
        <Show when={error()}>
          <div class="agent-panel-error" role="alert">
            {errorText(error())}
          </div>
        </Show>
        <footer class="agent-status">
          <div class="agent-status-run" role="status" aria-live="polite">
            <b title={`模型：${agent().model || "无模型"}`}>{agent().model || "无模型"}</b>
            <Show when={agent().thinkingLevel}>
              <span title="思考级别">· 思考：{thinkingLevelLabel(agent().thinkingLevel)}</span>
            </Show>
            <Show when={processing() || activity()}>
              <span class={["agent-activity", activity()?.tone ?? "info"]}>{activity()?.text ?? "处理中…"}</span>
            </Show>
          </div>
          {/* Hovering opens every metric as the tooltip did; pressing the summary opens it for keyboard and touch. */}
          <div class="agent-status-usage" role="group" aria-label="会话用量">
            <Show when={usage().details.length}>
              <Popover openOnHover>
                <PopoverTrigger class="agent-usage-trigger">{usage().summary}</PopoverTrigger>
                <PopoverContent class="agent-usage-panel" side="top" align="end" sideOffset={6}>
                  <PopoverTitle>会话用量</PopoverTitle>
                  <dl>
                    <For each={usage().details}>
                      {(line) => (
                        <div>
                          <dt>{line.label}</dt>
                          <dd>{line.value}</dd>
                        </div>
                      )}
                    </For>
                  </dl>
                </PopoverContent>
              </Popover>
            </Show>
          </div>
        </footer>
      </div>
    </section>
  );
}
