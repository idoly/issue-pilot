import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Button, Modal, Select } from "../ui";
import { listIssueSessions, readIssueSession, type IssueDetail, type IssueSessionSummary } from "../data/client";
import { MessageSquare } from "../ui/icons";
import { useApplicationResources } from "./ApplicationResources";
import { createLatestTask } from "../data/latest";
import { ConversationProjection, type ConversationEntry } from "./conversation";
import { Conversation } from "./AgentPanel";
import { errorText, type ErrorTexts } from "./error-text";
import { localDateTime } from "./model";

/** History reads override the admission-oriented message: an unreadable archived file is not a lost input. */
const historyErrors: ErrorTexts = { agent_session_file_incomplete: "该历史会话文件不完整，无法显示对话。" };

/**
 * Read-only session history stays available in every Issue status once an earlier session exists; resetting belongs
 * to the edit dialog, where it is saved together with the edit.
 */
export function IssueSessionControls(props: { issue: IssueDetail }) {
  const { currentUser } = useApplicationResources();
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [sessions, setSessions] = createSignal<IssueSessionSummary[]>([]);
  const [selected, setSelected] = createSignal("");
  const [entries, setEntries] = createSignal<ConversationEntry[]>([]);
  const [nextOffset, setNextOffset] = createSignal<number | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const latest = createLatestTask();
  // Earlier sessions exist only after a reset or a scope change, which also changes the bound session. A failed check
  // still offers the button; the dialog then reports the error.
  const [hasHistory, setHasHistory] = createSignal(false);
  const historyCheck = createLatestTask();
  const historyKey = createMemo(() => JSON.stringify([props.issue.id, currentUser()?.subject ?? "", props.issue.resetVersion ?? null]));
  let checkedIssue = "";
  createEffect(historyKey, (key) => {
    const [issueKey, subject] = JSON.parse(key) as [string, string, string | null];
    if (issueKey !== checkedIssue) setHasHistory(false);
    checkedIssue = issueKey;
    historyCheck.cancel();
    if (!subject) return;
    const task = historyCheck.begin();
    void listIssueSessions(issueKey, task.signal)
      .then((values) => {
        if (task.isCurrent()) setHasHistory(values.some((session) => !session.current));
      })
      .catch(() => {
        if (task.isCurrent() && !task.signal.aborted) setHasHistory(true);
      })
      .finally(() => task.finish());
  });
  const closeHistory = () => {
    latest.cancel();
    setHistoryOpen(false);
    setBusy(false);
    setError("");
    setEntries([]);
    setSessions([]);
    setSelected("");
    setNextOffset(null);
  };
  createEffect(
    () => `${props.issue.id}:${currentUser()?.subject ?? ""}:${currentUser()?.role ?? ""}`,
    (key, previous) => {
      if (key !== previous) closeHistory();
    },
  );
  onCleanup(() => {
    latest.cancel();
    historyCheck.cancel();
  });
  const begin = () => latest.begin();
  const loadHistory = async () => {
    const task = begin();
    setHistoryOpen(true);
    setBusy(true);
    setError("");
    try {
      const values = await listIssueSessions(props.issue.id, task.signal);
      if (!task.isCurrent()) return;
      const history = values.filter((session) => !session.current);
      setSessions(history);
      setEntries([]);
      setNextOffset(null);
      const first = history[0]?.sessionId ?? "";
      setSelected(first);
      if (first) await read(first);
    } catch (cause) {
      if (task.isCurrent()) setError(errorText(cause, historyErrors));
    } finally {
      if (task.isCurrent()) setBusy(false);
      task.finish();
    }
  };
  const read = async (id: string, offset = 0) => {
    const task = begin();
    setSelected(id);
    setBusy(true);
    setError("");
    if (!offset) {
      setEntries([]);
      setNextOffset(null);
    }
    try {
      const page = await readIssueSession(props.issue.id, id, offset, task.signal);
      if (!task.isCurrent()) return;
      setEntries((current) => {
        const projection = new ConversationProjection(offset ? current : []);
        for (const event of page.events) projection.apply(event);
        return projection.snapshot();
      });
      setNextOffset(page.nextOffset);
    } catch (cause) {
      if (task.isCurrent()) setError(errorText(cause, historyErrors));
    } finally {
      if (task.isCurrent()) setBusy(false);
      task.finish();
    }
  };
  return (
    <>
      <Show when={hasHistory()}>
        <Button
          icon={<MessageSquare size={15} />}
          disabled={busy()}
          onClick={() => {
            void loadHistory();
          }}
        >
          历史会话
        </Button>
      </Show>
      <Modal open={historyOpen()} title="历史会话" width={900} onCancel={closeHistory} onOk={closeHistory} footer={<Button onClick={closeHistory}>关闭</Button>}>
        <div class="session-history-content">
          <p class="session-history-description">历史会话只读，新会话不会自动带入旧聊天。</p>
          <Show when={sessions().length}>
            <div class="session-history-toolbar">
              <Select
                aria-label="选择历史会话"
                value={selected()}
                disabled={busy()}
                options={sessions().map((session) => ({
                  value: session.sessionId,
                  label: `${localDateTime(session.createdAt)} · ${session.sessionId.slice(-8)}${session.incomplete ? " · 文件不完整" : ""}`,
                }))}
                onChange={(id) => {
                  if (typeof id === "string") void read(id);
                }}
              />
              <Button
                disabled={busy() || !selected()}
                onClick={() => {
                  void read(selected());
                }}
              >
                查看对话
              </Button>
            </div>
          </Show>
          <Show when={error()}>
            <div class="workspace-error" role="alert">
              {error()}
            </div>
            <Show when={!sessions().length}>
              <Button
                onClick={() => {
                  void loadHistory();
                }}
              >
                重新加载
              </Button>
            </Show>
          </Show>
          <Show when={busy()}>
            <div class="session-history-state" role="status">
              正在加载历史会话…
            </div>
          </Show>
          <Show when={!busy() && !error() && !entries().length}>
            <div class="session-history-state" role="status">
              {sessions().length ? "该会话暂无可显示的对话" : "暂无历史会话"}
            </div>
          </Show>
          <Show when={entries().length}>
            <div class="agent-panel session-history ip-scrollbar" role="region" aria-label="历史对话" aria-busy={busy() ? "true" : "false"} tabindex={0}>
              <Conversation issue={props.issue} entries={entries()} userSubject={currentUser()?.subject} />
            </div>
          </Show>
          <Show when={nextOffset() !== null}>
            <Button
              disabled={busy()}
              onClick={() => {
                void read(selected(), nextOffset()!);
              }}
            >
              加载更多
            </Button>
          </Show>
        </div>
      </Modal>
    </>
  );
}
