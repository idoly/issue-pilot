import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Input } from "../ui";
import { Codicon } from "../ui/Codicon";
import { copyText } from "../ui/clipboard";
import {
  commitSourceChanges,
  discardSourcePaths,
  loadSourceCommit,
  loadSourceDiff,
  loadSourceHistory,
  loadSourceIssueDiff,
  type SourceCommit,
  type SourceCommitFile,
  type SourceHistoryCursor,
  type SourceIssueChanges,
  type SourceRepository,
} from "../data/client";
import { createLatestTask } from "../data/latest";
import { basename, directoryName, EditorFileIcon } from "./EditorIcons";
import { errorText } from "./error-text";
import { coarsePointer, relativeTime } from "./model";

/** A comparison the parent loads into the editor area: uncommitted changes, the Issue's cumulative change or one commit's change. */
export type CompareTarget = { kind: "working" | "issue"; repository: string; path: string } | { kind: "commit"; repository: string; path: string; revision: string };
export const compareKey = (target: CompareTarget) => `${target.kind}\0${target.repository}\0${target.kind === "commit" ? target.revision : ""}\0${target.path}`;

const changeLabel: Record<SourceCommitFile["status"], string> = { added: "Added", modified: "Modified", deleted: "Deleted", renamed: "Renamed", copied: "Copied" };
const statusLetter: Record<SourceCommitFile["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", copied: "C" };
const changedPaths = (files: SourceCommitFile[]) => [...new Set(files.flatMap((file) => (file.previousPath ? [file.previousPath, file.path] : [file.path])))];

/** A short commit hash with a copy button; the full hash is what gets copied. */
export function CopyHash(props: { hash: string }) {
  const [notice, setNotice] = createSignal("");
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  return (
    <span class="source-hash">
      <code title={props.hash}>{props.hash.slice(0, 8)}</code>
      <Button
        type="text"
        size="small"
        icon={<Codicon name="copy" size={14} />}
        aria-label={`Copy commit hash ${props.hash.slice(0, 8)}`}
        title="Copy full commit hash"
        onClick={() => {
          const hash = props.hash;
          copyText(hash).then(
            () => {
              if (!disposed && hash === props.hash) setNotice("Copied");
            },
            () => {
              if (!disposed && hash === props.hash) setNotice("Copy failed; select the hash and press Ctrl+C");
            },
          );
        }}
      />
      <Show when={notice()}>
        <span role="status">{notice()}</span>
      </Show>
    </span>
  );
}

function StatusLetter(props: { file: SourceCommitFile }) {
  return (
    <span class={`source-change-status ${props.file.status}`} title={changeLabel[props.file.status]}>
      <span class="source-git-letter" aria-hidden="true">
        {statusLetter[props.file.status]}
      </span>
    </span>
  );
}

/** Source Control for the selected repository: its uncommitted changes, commit-all and commit history. */
export function SourceControlView(props: {
  issueKey: string;
  repositories: SourceRepository[];
  repository: string;
  visible: boolean;
  /** A development Issue lists its cumulative change from the recorded base; prod/test snapshots have none. */
  development: boolean;
  writable: boolean;
  /** A non-developer on a code-writable Issue sees the role notice instead of write controls. */
  roleRestricted: boolean;
  agentRunning: boolean;
  /** The editor has unsaved text or a write is in flight; Git writes wait for it. */
  blocked: boolean;
  /** Advances on Agent activity, Issue updates, saves and path changes. */
  refreshVersion: number;
  comparisonKey: string;
  onSelectRepository: (name: string) => void;
  onCompare: (target: CompareTarget) => void;
  /** Runs a source write through the parent, which serializes it with saves and refreshes these lists and the editor. */
  mutate: (operation: () => Promise<unknown>, changesFiles: boolean) => Promise<boolean>;
}) {
  const [changes, setChanges] = createSignal<SourceCommitFile[]>([], { name: "sourceChanges" });
  const [changesError, setChangesError] = createSignal("");
  const [commits, setCommits] = createSignal<SourceCommit[]>([], { name: "sourceCommits" });
  const [historyCursor, setHistoryCursor] = createSignal<SourceHistoryCursor | null>(null);
  const [historyError, setHistoryError] = createSignal("");
  const [historyLoading, setHistoryLoading] = createSignal(false);
  const [commitFiles, setCommitFiles] = createSignal<Record<string, SourceCommitFile[] | undefined>>({});
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({});
  const [issueChanges, setIssueChanges] = createSignal<SourceIssueChanges | null>(null, { name: "sourceIssueChanges" });
  const [issueChangesError, setIssueChangesError] = createSignal("");
  const [message, setMessage] = createSignal("");
  const [messageError, setMessageError] = createSignal("");
  const changesTask = createLatestTask(),
    issueTask = createLatestTask(),
    historyTask = createLatestTask(),
    filesTask = createLatestTask();
  onCleanup(() => {
    changesTask.cancel();
    issueTask.cancel();
    historyTask.cancel();
    filesTask.cancel();
  });
  const writeBlocked = () => props.blocked || props.agentRunning || !props.writable;

  const refreshChanges = async (issueKey: string, repository: string) => {
    const request = changesTask.begin();
    try {
      const result = await loadSourceDiff(issueKey, repository, "", request.signal);
      if (!request.isCurrent()) return;
      const current = changes();
      // Unchanged rows keep their objects so the list does not re-render on every activity.
      if (
        current.length !== result.files.length ||
        result.files.some((file, index) => file.path !== current[index]!.path || file.previousPath !== current[index]!.previousPath || file.status !== current[index]!.status)
      )
        setChanges(result.files);
      setChangesError(result.truncated ? "Too many changes; narrow the scope" : "");
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) setChangesError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  const refreshIssueChanges = async (issueKey: string, repository: string) => {
    const request = issueTask.begin();
    try {
      const result = await loadSourceIssueDiff(issueKey, repository, request.signal);
      if (!request.isCurrent()) return;
      setIssueChanges(result);
      setIssueChangesError(result.truncated ? "Too many changed files; showing a subset" : "");
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) setIssueChangesError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  /** Reads the first history page; it replaces the list only when the branch tip moved. */
  const refreshHistory = async (issueKey: string, repository: string) => {
    const request = historyTask.begin();
    setHistoryLoading(false);
    try {
      const page = await loadSourceHistory(issueKey, repository, "", request.signal);
      if (!request.isCurrent()) return;
      setHistoryError("");
      if (commits()[0]?.hash !== page.commits[0]?.hash || !commits().length) {
        setCommits(page.commits);
        setHistoryCursor(page.nextCursor);
      }
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) setHistoryError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  const loadMoreHistory = async () => {
    const cursor = historyCursor(),
      repository = props.repository;
    if (!cursor || historyLoading()) return;
    const request = historyTask.begin();
    setHistoryLoading(true);
    try {
      const page = await loadSourceHistory(props.issueKey, repository, "", request.signal, cursor);
      if (!request.isCurrent()) return;
      const existing = new Set(commits().map((commit) => commit.hash));
      const added = page.commits.filter((commit) => !existing.has(commit.hash));
      if (!added.length && page.truncated) throw new Error("The history changed; refresh and try again.");
      setCommits((value) => [...value, ...added]);
      setHistoryCursor(page.nextCursor);
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) setHistoryError(errorText(cause));
    } finally {
      if (request.isCurrent()) setHistoryLoading(false);
      request.finish();
    }
  };
  const toggleCommit = async (commit: SourceCommit) => {
    const open = !expanded()[commit.hash];
    setExpanded((value) => ({ ...value, [commit.hash]: open }));
    if (!open || commitFiles()[commit.hash]) return;
    const repository = props.repository;
    const request = filesTask.begin();
    try {
      const result = await loadSourceCommit(props.issueKey, repository, commit.hash, "", request.signal);
      if (!request.isCurrent()) return;
      setCommitFiles((value) => ({ ...value, [commit.hash]: result.files }));
      if (result.truncated) setHistoryError("Too many commit files; showing a subset");
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) {
        setHistoryError(errorText(cause));
        setExpanded((value) => ({ ...value, [commit.hash]: false }));
      }
    } finally {
      request.finish();
    }
  };

  // The selected repository owns every list here; switching it starts over. A hidden view keeps its
  // lists and reads again once shown.
  let listedRepository = "";
  const refreshInput = createMemo(() => ({ issueKey: props.issueKey, repository: props.repository, visible: props.visible, development: props.development, version: props.refreshVersion }), {
    equals: (left, right) =>
      left.issueKey === right.issueKey && left.repository === right.repository && left.visible === right.visible && left.development === right.development && left.version === right.version,
  });
  createEffect(refreshInput, ({ issueKey, repository, visible, development }) => {
    if (listedRepository !== `${issueKey}\0${repository}`) {
      listedRepository = `${issueKey}\0${repository}`;
      changesTask.cancel();
      issueTask.cancel();
      historyTask.cancel();
      filesTask.cancel();
      setChanges([]);
      setChangesError("");
      setIssueChanges(null);
      setIssueChangesError("");
      setCommits([]);
      setHistoryCursor(null);
      setHistoryError("");
      setHistoryLoading(false);
      setCommitFiles({});
      setExpanded({});
    }
    if (!visible || !repository) return;
    void refreshChanges(issueKey, repository);
    if (development) void refreshIssueChanges(issueKey, repository);
    void refreshHistory(issueKey, repository);
    // Changes made outside the Agent (another viewer or an operator) appear on return to the tab.
    const refresh = () => {
      if (!document.hidden) void refreshChanges(issueKey, repository);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  });

  const commit = async (event?: Event) => {
    event?.preventDefault();
    if (writeBlocked() || !changes().length) return;
    if (!message().trim()) {
      setMessageError("Enter a commit message");
      return;
    }
    setMessageError("");
    const issueKey = props.issueKey,
      repository = props.repository,
      text = message();
    if (await props.mutate(() => commitSourceChanges(issueKey, repository, text), false)) setMessage("");
  };
  const discard = async (file: SourceCommitFile) => {
    if (writeBlocked() || !window.confirm(`Discard uncommitted changes in ${file.path}?`)) return;
    const issueKey = props.issueKey,
      repository = props.repository;
    await props.mutate(() => discardSourcePaths(issueKey, repository, changedPaths([file])), true);
  };
  const sortedChanges = createMemo(() => [...changes()].sort((left, right) => left.path.localeCompare(right.path)));

  return (
    <div class="source-control" hidden={!props.visible}>
      <div class="source-section-title">Repositories</div>
      <div class="source-repository-list">
        <For each={props.repositories}>
          {(row) => (
            <button
              type="button"
              class={{ selected: row.name === props.repository }}
              aria-label={`Repository ${row.name}`}
              aria-pressed={row.name === props.repository ? "true" : "false"}
              onClick={() => props.onSelectRepository(row.name)}
            >
              <Codicon name="repo" />
              <span>{row.name}</span>
              <small>{row.branch}</small>
            </button>
          )}
        </For>
      </div>
      <section class="source-git-pane" aria-label="Uncommitted changes">
        <div class="source-section-title">
          <span>Source Control</span>
          <span class="source-change-count">{changes().length}</span>
        </div>
        <Show when={props.roleRestricted}>
          <div class="source-git-notice" role="status">
            Only developers can edit or commit code for development issues.
          </div>
        </Show>
        <Show when={props.writable}>
          <form class="source-commit-form" onSubmit={(event) => void commit(event)}>
            <Input
              aria-label="Commit message"
              placeholder={coarsePointer() ? "Commit message" : "Commit message (Ctrl+Enter to commit)"}
              value={message()}
              onValueChange={setMessage}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") void commit(event);
              }}
            />
            <Button htmlType="submit" type="primary" disabled={writeBlocked() || !changes().length}>
              Commit All
            </Button>
            <Show when={props.agentRunning}>
              <span class="source-save-hint">Agent is running; commit when it finishes</span>
            </Show>
            <Show when={messageError()}>
              <span class="source-git-error" role="alert">
                {messageError()}
              </span>
            </Show>
          </form>
        </Show>
        <Show when={changesError()}>
          <div class="source-git-error" role="alert">
            {changesError()}
          </div>
        </Show>
        <For each={sortedChanges()} fallback={<p class="source-empty-list">No uncommitted changes</p>}>
          {(file) => (
            <div class={{ "source-change": true, selected: props.comparisonKey === compareKey({ kind: "working", repository: props.repository, path: file.path }) }}>
              <button
                type="button"
                aria-label={`View diff ${file.path}`}
                title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                onClick={() => props.onCompare({ kind: "working", repository: props.repository, path: file.path })}
              >
                <EditorFileIcon path={file.path} />
                <span class="source-change-name">{basename(file.path)}</span>
                <span class="source-change-directory">{directoryName(file.path)}</span>
              </button>
              <Show when={props.writable}>
                <Button type="text" size="small" aria-label={`Discard ${file.path}`} title="Discard changes" disabled={writeBlocked()} onClick={() => void discard(file)}>
                  Discard
                </Button>
              </Show>
              <StatusLetter file={file} />
            </div>
          )}
        </For>
      </section>
      <Show when={props.development}>
        <section class="source-issue-changes" aria-label="Issue changes">
          <div class="source-section-title">
            <span>Issue changes</span>
            <Show when={issueChanges()}>
              {(value) => (
                <Show when={value().versionBranch} fallback={<small title={`Baseline commit ${value().base}`}>Baseline {value().base.slice(0, 8)}</small>}>
                  {(branch) => (
                    <small title={`Against version branch ${branch()}: compared from this issue's merge base ${value().base}, excluding changes merged from other child issues`}>
                      Version branch {value().base.slice(0, 8)}
                    </small>
                  )}
                </Show>
              )}
            </Show>
            <span class="source-change-count">{issueChanges()?.files.length ?? 0}</span>
          </div>
          <Show when={issueChangesError()}>
            <div class="source-git-error" role="alert">
              {issueChangesError()}
            </div>
          </Show>
          <For each={issueChanges()?.files ?? []} fallback={<p class="source-empty-list">{issueChanges() ? "No changes against the baseline" : ""}</p>}>
            {(file) => (
              <div class={{ "source-change": true, selected: props.comparisonKey === compareKey({ kind: "issue", repository: props.repository, path: file.path }) }}>
                <button
                  type="button"
                  aria-label={`View issue changes for ${file.path}`}
                  title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                  onClick={() => props.onCompare({ kind: "issue", repository: props.repository, path: file.path })}
                >
                  <EditorFileIcon path={file.path} />
                  <span class="source-change-name">{basename(file.path)}</span>
                  <span class="source-change-directory">{directoryName(file.path)}</span>
                </button>
                <span class="source-line-counts">
                  <Show when={file.additions !== null}>
                    <span class="added">+{file.additions}</span>
                  </Show>
                  <Show when={file.deletions !== null && file.deletions > 0}>
                    <span class="removed">−{file.deletions}</span>
                  </Show>
                </span>
                <StatusLetter file={file} />
              </div>
            )}
          </For>
        </section>
      </Show>
      <section class="source-history" aria-label="Commit history">
        <div class="source-section-title">Commit history</div>
        <Show when={historyError()}>
          <div class="source-git-error" role="alert">
            {historyError()}
          </div>
        </Show>
        <div>
          <For each={commits()} fallback={<p class="source-empty-list">No commits</p>}>
            {(commit) => (
              <div class="source-history-commit">
                <button
                  type="button"
                  class="source-history-row"
                  aria-label={`${commit.subject}, ${commit.author}`}
                  aria-expanded={expanded()[commit.hash] ? "true" : "false"}
                  title={`${commit.subject}\n${commit.author} · ${commit.hash}`}
                  onClick={() => void toggleCommit(commit)}
                >
                  <Codicon name={expanded()[commit.hash] ? "chevron-down" : "chevron-right"} size={14} />
                  <span class="source-history-subject">{commit.subject}</span>
                  <small>
                    {commit.author} · {relativeTime(commit.date)} · {commit.shortHash}
                  </small>
                </button>
                <Show when={expanded()[commit.hash]}>
                  <div class="source-history-files" role="group" aria-label={`Files in ${commit.subject}`}>
                    <div class="source-history-meta">
                      Commit <CopyHash hash={commit.hash} />
                    </div>
                    <Show when={commitFiles()[commit.hash]} fallback={<p class="source-empty-list">Loading…</p>}>
                      {(files) => (
                        <For each={files()} fallback={<p class="source-empty-list">No file changes</p>}>
                          {(file) => (
                            <div
                              class={{ "source-change": true, selected: props.comparisonKey === compareKey({ kind: "commit", repository: props.repository, path: file.path, revision: commit.hash }) }}
                            >
                              <button
                                type="button"
                                aria-label={`Commit file ${file.path}`}
                                title={`${changeLabel[file.status]}：${file.previousPath ? `${file.previousPath} → ` : ""}${file.path}`}
                                onClick={() => props.onCompare({ kind: "commit", repository: props.repository, path: file.path, revision: commit.hash })}
                              >
                                <EditorFileIcon path={file.path} />
                                <span class="source-change-name">{basename(file.path)}</span>
                                <span class="source-change-directory">{directoryName(file.path)}</span>
                              </button>
                              <StatusLetter file={file} />
                            </div>
                          )}
                        </For>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </For>
          <Show when={historyCursor()}>
            <Button class="source-history-more" loading={historyLoading()} onClick={() => void loadMoreHistory()}>
              Load earlier commits
            </Button>
          </Show>
        </div>
      </section>
    </div>
  );
}
