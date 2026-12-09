import "./code-browser.css";
import { Toolbar, ToolbarButton } from "@ui-sdk/solid/toolbar";
import { Toggle } from "@ui-sdk/solid/toggle";
import { Menu, MenuTrigger, MenuContent, MenuItem } from "@ui-sdk/solid/menu";
import { createEffect, createMemo, createSignal, For, lazy, onCleanup, Show, untrack } from "solid-js";
import { AsyncBoundary, Button, Input, Modal } from "../ui";
import { Code2, Download, File, GitBranch, PanelBottom, PanelRight, Search, X, Plus, Pencil, Trash2 } from "../ui/icons";
import { Codicon } from "../ui/Codicon";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { sourceLanguageName } from "./source-language";
import { basename, directoryName, EditorFileIcon } from "./EditorIcons";
import { relativeTime } from "./model";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { SearchView, type SearchMatch } from "./SearchView";
import { compareKey, CopyHash, SourceControlView, type CompareTarget } from "./SourceControlView";
import {
  createSourceDirectory,
  createSourceFile,
  deleteSourcePath,
  errorMessage,
  issueWorkFileUrl,
  loadSourceBlame,
  loadSourceCommitFile,
  loadSourceDiffFile,
  loadSourceFile,
  loadSourceIssueDiffFile,
  loadSourceRepositories,
  loadSourceTree,
  renameSourcePath,
  saveSourceFile,
  type SourceBlame,
  type SourceFile,
  type SourceRepository,
  type SourceTreeEntry,
} from "../data/client";
import { createLatestTask } from "../data/latest";
import type { EnvironmentKind } from "../../../domain/contracts";
import type { SourceReveal } from "./SourceText";
import { errorText } from "./error-text";

// The code editor keeps Monaco's English messages; no localization table is loaded.
const SourceText = lazy(async () => ({ default: (await import("./SourceText")).SourceText }));
const SourceDiff = lazy(async () => ({ default: (await import("./SourceDiff")).SourceDiff }));

function Directory(props: { issueKey: string; repository: string; path: string; version: number; selected: string; recursive?: boolean; onSelect: (entry: SourceTreeEntry) => void }) {
  const [entries, setEntries] = createSignal<SourceTreeEntry[]>([]);
  const [error, setError] = createSignal("");
  // Only the first read shows a placeholder; a refresh keeps the listed entries until the new ones land.
  const [loaded, setLoaded] = createSignal(false);
  let controller: AbortController | undefined;
  // A memo keeps the effect from re-running when a parent re-render publishes identical props; an effect
  // that returned early would already have run its cleanup and abort the in-flight request.
  let directoryInput!: { issueKey: string; repository: string; path: string };
  const directoryKey = createMemo(() => {
    directoryInput = { issueKey: props.issueKey, repository: props.repository, path: props.path };
    return JSON.stringify([props.issueKey, props.repository, props.path, props.version]);
  });
  createEffect(directoryKey, () => {
    const value = directoryInput;
    controller?.abort();
    const request = new AbortController();
    controller = request;
    void loadSourceTree(value.issueKey, value.repository, value.path, request.signal)
      .then((tree) => {
        if (request.signal.aborted) return;
        setEntries(tree.entries);
        setError(tree.truncated ? "Too many directory entries; open a subdirectory" : "");
      })
      .catch((cause) => {
        if (!request.signal.aborted) setError(errorText(cause));
      })
      .finally(() => {
        if (!request.signal.aborted) setLoaded(true);
      });
  });
  onCleanup(() => controller?.abort());
  return (
    <ul class="source-tree" aria-label={props.path || "Repository files"}>
      <Show when={!loaded()}>
        <li class="muted">Loading…</li>
      </Show>
      <Show when={error()}>
        <li role="alert">{error()}</li>
      </Show>
      <For each={entries()} keyed={(entry) => entry.path}>
        {(entry) => {
          const [override, setOverride] = createSignal<boolean | undefined>(undefined);
          const [recursive, setRecursive] = createSignal(false);
          const expanded = () => override() ?? (props.recursive || (props.path !== "" && entries().length === 1 && entry().type === "directory"));
          return (
            <li>
              <button
                type="button"
                class={props.selected === entry().path ? "selected" : ""}
                title={entry().path}
                disabled={entry().type !== "file" && entry().type !== "directory"}
                aria-expanded={entry().type === "directory" ? (expanded() ? "true" : "false") : undefined}
                onClick={(event) => {
                  props.onSelect(entry());
                  if (entry().type === "directory") {
                    const next = !expanded();
                    setOverride(next);
                    setRecursive(next && event.altKey);
                  }
                }}
              >
                <span class="source-tree-arrow">{entry().type === "directory" ? expanded() ? <Codicon name="chevron-down" /> : <Codicon name="chevron-right" /> : null}</span>
                <EditorFileIcon path={entry().path} directory={entry().type === "directory"} expanded={expanded()} />
                <span>{entry().name}</span>
              </button>
              <Show when={entry().type === "directory" && expanded()}>
                <Directory {...props} path={entry().path} recursive={recursive() || props.recursive} />
              </Show>
            </li>
          );
        }}
      </For>
    </ul>
  );
}

export type SourcePanel = "navigation" | "details" | "agent";
type View = "files" | "search" | "changes";
type PathAction = { kind: "file" | "directory" | "rename" | "delete"; repository: string; path: string; directory: boolean };
type Comparison = { key: string; title: string; repository: string; path: string; canOpen: boolean; before: string; after: string };
const normalizedText = (value: string) => value.replace(/\r\n/g, "\n");
// The editor works in LF and saves back uniformly; files with mixed or bare-CR endings stay read-only rather than rewritten.
const lineEndings = (value: string): "LF" | "CRLF" | "mixed" => {
  const crlf = value.includes("\r\n");
  if (/\r(?!\n)/.test(value) || (crlf && /(^|[^\r])\n/.test(value))) return "mixed";
  return crlf ? "CRLF" : "LF";
};

export default function CodeBrowser(props: {
  issueKey: string;
  repositoryVersion?: string;
  contentVersion?: string;
  /** Advances when Agent tools finish or the run state changes; refreshes the change list and the open file instead of polling Git. */
  workspaceActivity?: number;
  environment?: EnvironmentKind;
  resolved?: boolean;
  /** Source writes reserve the Issue; while the Agent runs they would fail with issue_already_running. */
  agentRunning?: boolean;
  /** Mirrors the server role gate: a code-writable Issue's source belongs to developers. */
  codeWriteAllowed?: boolean;
  /** Each new object reveals that repository in Explorer (from the working directory list). */
  revealRepository?: { repository: string };
  agentOpen: boolean;
  detailsOpen: boolean;
  onClose: () => void;
  onToggleAgent: () => void;
  onToggleDetails: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onResize?: (panel: SourcePanel, size: number) => void;
}) {
  const [repositories, setRepositories] = createSignal<SourceRepository[]>([], { name: "sourceRepositories" });
  // The repository Source Control shows and new paths default to; opening a file selects its repository.
  const [repository, setRepository] = createSignal("", { name: "sourceRepository" });
  const [view, setView] = createSignal<View>(untrack(() => props.environment) === "dev" ? "changes" : "files", { name: "sourceView" });
  const [selected, setSelected] = createSignal<{ repository: string; path: string; directory: boolean }>({ repository: "", path: "", directory: true });
  // The open file and the repository it was read from; saves and disk checks always use that pair.
  const [file, setFile] = createSignal<SourceFile | null>(null, { name: "sourceFile" });
  const [fileRepository, setFileRepository] = createSignal("");
  const [draft, setDraft] = createSignal("", { name: "sourceDraft" });
  /** The disk version that differs from the open file while the draft is dirty. */
  const [conflict, setConflict] = createSignal<SourceFile | null>(null);
  /** A selected file the editor cannot show (binary or over the size limit); it stays downloadable. */
  const [unavailable, setUnavailable] = createSignal<{ repository: string; path: string; message: string } | null>(null);
  const [comparison, setComparison] = createSignal<Comparison | null>(null, { name: "sourceComparison" });
  const [blame, setBlame] = createSignal<SourceBlame | null>(null);
  const [blameStatus, setBlameStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [fileLoading, setFileLoading] = createSignal(false);
  const [panelLoading, setPanelLoading] = createSignal(false);
  const [mutating, setMutating] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  // treeVersion re-reads expanded directories; changesVersion re-reads Source Control's lists.
  const [treeVersion, setTreeVersion] = createSignal(0, { name: "sourceTreeVersion" });
  const [changesVersion, setChangesVersion] = createSignal(0, { name: "sourceChangesVersion" });
  const [cursor, setCursor] = createSignal({ line: 1, column: 1 });
  const [reveal, setReveal] = createSignal<SourceReveal>({ focus: false });
  // Each file's cursor and scroll for this session; reopening a file returns to them.
  const viewStates = new Map<string, unknown>();
  const [action, setAction] = createSignal<PathAction | null>(null);
  const [pathDraft, setPathDraft] = createSignal("");
  // Narrow screens show the navigation as a drawer over the editor; tapping the active view toggles it.
  const [navigationOpen, setNavigationOpen] = createSignal(true);
  const narrowScreen = () => typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches;
  const busy = () => mutating() || saving();
  // Independent lanes: the repository list, the open file, a comparison, and the open file's disk check.
  const repositoryTask = createLatestTask(),
    fileTask = createLatestTask(),
    panelTask = createLatestTask(),
    diskTask = createLatestTask();
  // Writes are never aborted; their results apply only while the same Issue and repository set remain loaded.
  let scope = 0,
    loadedIssue = "";
  let savingRequest: { owner: number } | undefined;
  let diskTimer: ReturnType<typeof setTimeout> | undefined;
  // Blame per line of the open file version; Git writes and Agent activity can move lines into commits, so they clear it.
  const blameCache = new Map<number, SourceBlame>();
  let blameCacheFile = "";
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let comparisonToolbar!: HTMLDivElement;
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let rootElement: HTMLElement | undefined;

  const currentRepository = createMemo(() => repositories().find((row) => row.name === (fileRepository() || repository())));
  const roleRestricted = () => props.codeWriteAllowed === false;
  // The server refuses every source mutation from a non-developer; the UI hides the same actions.
  const repoWritable = (name: string) => !roleRestricted() && repositories().find((row) => row.name === name)?.access === "write";
  const editable = () => repoWritable(fileRepository()) && lineEndings(file()?.content ?? "") !== "mixed";
  const dirty = () => Boolean(file() && normalizedText(file()!.content) !== draft());
  // The first reason the open file cannot be written; the chip and Monaco's read-only message show it.
  const readOnlyReason = () => {
    const current = currentRepository();
    if (props.environment === "prod" || props.environment === "test")
      return `${props.environment === "prod" ? "Production snapshot" : "Test snapshot"}${current?.baseCommit ? ` ${current.baseCommit.slice(0, 8)}` : ""}`;
    if (props.resolved) return "Resolved";
    if (roleRestricted()) return "Not a developer";
    if (current?.access !== "write") return "Development snapshot";
    if (lineEndings(file()?.content ?? "") === "mixed") return "Mixed line endings";
    return "";
  };
  const canSave = () => editable() && dirty() && !props.agentRunning && !busy() && !fileLoading();
  createEffect(dirty, (value) => {
    props.onDirtyChange?.(value);
  });
  const report = (cause: unknown) => setError(errorText(cause));
  const mayLeave = () => {
    if (!dirty()) return true;
    if (!window.confirm("This file has unsaved changes. Discard them?")) return false;
    setDraft(normalizedText(file()!.content));
    return true;
  };
  const panelRange = (panel: SourcePanel) => {
    const root = rootElement?.getBoundingClientRect();
    if (!root) return { current: 0, minimum: 0, maximum: 0 };
    const navigation = rootElement?.querySelector(".source-navigation")?.getBoundingClientRect().width ?? 300;
    const details = rootElement?.querySelector(".source-details-caption")?.getBoundingClientRect().width ?? 0;
    if (panel === "navigation") return { current: navigation, minimum: 120, maximum: Math.max(120, root.width - details - 220) };
    if (panel === "details") return { current: details, minimum: 240, maximum: Math.max(240, root.width - navigation - 220) };
    const top = rootElement?.querySelector(".source-agent-caption")?.getBoundingClientRect().top ?? root.bottom - 22;
    return { current: root.bottom - 22 - top, minimum: 120, maximum: Math.max(120, root.height - 216) };
  };
  const resetFile = () => {
    fileTask.cancel();
    panelTask.cancel();
    diskTask.cancel();
    savingRequest = undefined;
    setSaving(false);
    setConflict(null);
    setUnavailable(null);
    setFile(null);
    setFileRepository("");
    setDraft("");
    setComparison(null);
    setBlame(null);
    setSelected({ repository: "", path: "", directory: true });
    setFileLoading(false);
    setPanelLoading(false);
  };

  createEffect(
    () => ({ issueKey: props.issueKey, version: props.repositoryVersion }),
    (value, previous) => {
      // Parents may replace the Issue object with identical content; only a real repository change resets state.
      if (previous && value.issueKey === previous.issueKey && value.version === previous.version) return;
      const request = repositoryTask.begin();
      scope++;
      savingRequest = undefined;
      setSaving(false);
      setMutating(false);
      setLoading(true);
      setError("");
      if (loadedIssue !== value.issueKey) {
        resetFile();
        viewStates.clear();
        setRepositories([]);
        setRepository("");
        loadedIssue = value.issueKey;
      }
      void loadSourceRepositories(value.issueKey, request.signal)
        .then((rows) => {
          if (!request.isCurrent()) return;
          const previousRows = repositories();
          const kept = (name: string) => rows.some((row) => row.name === name && row.url === (previousRows.find((old) => old.name === name)?.url ?? row.url));
          setRepositories(rows);
          if (file() && !kept(fileRepository())) {
            if (dirty()) setError("The repository changed; your unsaved content is still in the editor. Copy or save it first.");
            else resetFile();
          }
          if (!kept(repository())) setRepository(rows[0]?.name ?? "");
          setTreeVersion((current) => current + 1);
          setChangesVersion((current) => current + 1);
        })
        .catch((cause) => {
          if (request.isCurrent() && !request.signal.aborted) report(cause);
        })
        .finally(() => {
          if (request.isCurrent()) setLoading(false);
          request.finish();
        });
    },
  );
  createEffect(
    () => props.revealRepository,
    (target) => {
      if (!target) return;
      setView("files");
      setNavigationOpen(true);
      setRepository(target.repository);
      setSelected({ repository: target.repository, path: "", directory: true });
      queueMicrotask(() =>
        [...(rootElement?.querySelectorAll(".source-repository-root") ?? [])].find((root) => root.getAttribute("aria-label") === `Repository ${target.repository}`)?.scrollIntoView({ block: "start" }),
      );
    },
  );
  onCleanup(() => {
    scope++;
    repositoryTask.cancel();
    fileTask.cancel();
    panelTask.cancel();
    diskTask.cancel();
    clearTimeout(diskTimer);
  });
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (dirty()) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  window.addEventListener("beforeunload", beforeUnload);
  onCleanup(() => window.removeEventListener("beforeunload", beforeUnload));

  const loadFile = async (path: string, target: { repository: string; line?: number; column?: number; length?: number; focus?: boolean }) => {
    const name = target.repository;
    const request = fileTask.begin();
    // A comparison still loading must not replace the file the user opened after it.
    panelTask.cancel();
    setPanelLoading(false);
    setFileLoading(true);
    setError("");
    setComparison(null);
    setSelected({ repository: name, path, directory: false });
    try {
      const loaded = await loadSourceFile(props.issueKey, name, path, request.signal);
      if (!request.isCurrent()) return;
      diskTask.cancel();
      setRepository(name);
      setFileRepository(name);
      setFile(loaded);
      setDraft(normalizedText(loaded.content));
      setConflict(null);
      setUnavailable(null);
      setBlame(null);
      if (narrowScreen()) setNavigationOpen(false);
      // A search result names its position; any other opening returns to where the file was left.
      setReveal(target.line === undefined ? { focus: target.focus ?? false } : { line: target.line, column: target.column ?? 1, length: target.length ?? 0, focus: target.focus ?? false });
      return loaded;
    } catch (cause) {
      if (!request.isCurrent() || request.signal.aborted) return;
      const code = errorMessage(cause);
      if (code !== "source_file_binary" && code !== "source_file_too_large") return report(cause);
      // The user already chose to leave the previous file; this one is offered as a download instead.
      diskTask.cancel();
      setRepository(name);
      setFile(null);
      setDraft("");
      setConflict(null);
      setFileRepository(name);
      setUnavailable({ repository: name, path, message: errorText(cause) });
      if (narrowScreen()) setNavigationOpen(false);
    } finally {
      if (request.isCurrent()) setFileLoading(false);
      request.finish();
    }
  };
  const openFile = (...args: Parameters<typeof loadFile>) => {
    if (busy() || !mayLeave()) return;
    return loadFile(...args);
  };
  const compare = async (target: CompareTarget) => {
    // A pending file load must not repopulate the editor after this comparison owns the panel.
    fileTask.cancel();
    setFileLoading(false);
    const request = panelTask.begin();
    setError("");
    setPanelLoading(true);
    try {
      let sides: { before: string | null; after: string | null }, label: string;
      if (target.kind === "commit") {
        const result = await loadSourceCommitFile(props.issueKey, target.repository, target.revision, target.path, request.signal);
        sides = { before: result.before?.content ?? null, after: result.after?.content ?? null };
        label = `Commit ${target.revision.slice(0, 8)}`;
      } else if (target.kind === "issue") {
        const result = await loadSourceIssueDiffFile(props.issueKey, target.repository, target.path, request.signal);
        sides = result;
        label = `Issue changes (${result.versionBranch ? "version branch" : "baseline"} ${result.base.slice(0, 8)})`;
      } else {
        const result = await loadSourceDiffFile(props.issueKey, target.repository, target.path, request.signal);
        sides = { before: result.before?.content ?? null, after: result.after?.content ?? null };
        label = "Uncommitted changes";
      }
      if (!request.isCurrent()) return;
      if (narrowScreen()) setNavigationOpen(false);
      setComparison({
        key: compareKey(target),
        title: `${basename(target.path)} · ${label}`,
        repository: target.repository,
        path: target.path,
        canOpen: sides.after !== null,
        before: sides.before ?? "",
        after: sides.after ?? "",
      });
    } catch (cause) {
      if (request.isCurrent() && !request.signal.aborted) report(cause);
    } finally {
      if (request.isCurrent()) setPanelLoading(false);
      request.finish();
    }
  };
  /** Runs one source write: refuses while another write, the Agent or a role gate would refuse it, then refreshes. */
  const mutate = async (operation: () => Promise<unknown>, repositoryName: string, changesFiles: boolean): Promise<boolean> => {
    if (busy() || props.agentRunning || !repoWritable(repositoryName)) return false;
    const owner = scope;
    setMutating(true);
    setError("");
    try {
      await operation();
      if (owner !== scope) return false;
      blameCache.clear();
      setChangesVersion((value) => value + 1);
      if (changesFiles) {
        setTreeVersion((value) => value + 1);
        void checkDisk();
      }
      return true;
    } catch (cause) {
      if (owner === scope) report(cause);
      return false;
    } finally {
      if (owner === scope) setMutating(false);
    }
  };

  const writeDraft = async (current: SourceFile, sha256: string) => {
    if (savingRequest) return;
    const owner = scope,
      content = draft(),
      name = fileRepository(),
      task = { owner };
    savingRequest = task;
    // A disk check already in flight compares against the version this save replaces.
    diskTask.cancel();
    setSaving(true);
    setError("");
    let changedOnDisk = false;
    try {
      const saved = await saveSourceFile(props.issueKey, name, current.path, current.content.includes("\r\n") ? content.replace(/\n/g, "\r\n") : content, sha256);
      // A comparison leaves this file open, so the saved content still owns the buffer.
      if (owner !== scope || file() !== current) return;
      // Saving an existing file changes no directory listing; only Source Control re-reads.
      setFile(saved);
      setConflict(null);
      setChangesVersion((value) => value + 1);
    } catch (cause) {
      if (owner !== scope || file() !== current) return;
      if (errorMessage(cause) === "source_file_changed") changedOnDisk = true;
      else report(cause);
    } finally {
      if (savingRequest === task) {
        savingRequest = undefined;
        // The save settled: release the editor even when another view superseded its result.
        if (owner === scope) setSaving(false);
        // The refusal kept the draft; read the disk version it conflicts with.
        if (owner === scope && changedOnDisk && file() === current) void checkDisk();
      }
    }
  };
  const save = () => {
    const current = file();
    if (current && canSave() && !conflict()) void writeDraft(current, current.sha256);
  };
  // Reads the open file again when something else may have written it: a clean editor follows the disk
  // silently, a dirty one keeps the draft and shows the conflict bar.
  const checkDisk = async () => {
    clearTimeout(diskTimer);
    const current = file();
    if (!current || savingRequest) return;
    const request = diskTask.begin();
    try {
      const disk = await loadSourceFile(props.issueKey, fileRepository(), current.path, request.signal);
      if (!request.isCurrent() || file() !== current || savingRequest) return;
      if (disk.sha256 === current.sha256) return;
      // A draft that already equals the disk content (an earlier save's own write) adopts it as the base.
      if (!dirty() || normalizedText(disk.content) === draft()) {
        setFile(disk);
        setDraft(normalizedText(disk.content));
        setConflict(null);
      } else setConflict(disk);
    } catch (cause) {
      if (!request.isCurrent() || request.signal.aborted) return;
      // A file removed under a clean editor closes; a dirty one keeps its draft and says why saving fails.
      if (errorMessage(cause) === "source_path_not_found" && !dirty()) resetFile();
      else report(cause);
    } finally {
      request.finish();
    }
  };
  function scheduleDiskCheck() {
    clearTimeout(diskTimer);
    diskTimer = setTimeout(() => void checkDisk(), sharedConfig.web.sourceDiskCheckDebounceMs);
  }
  const showConflict = () => {
    const current = file(),
      disk = conflict();
    if (!current || !disk) return;
    panelTask.cancel();
    setComparison({
      key: "conflict",
      title: `${basename(current.path)} · Disk version ↔ my draft`,
      repository: fileRepository(),
      path: current.path,
      canOpen: true,
      before: normalizedText(disk.content),
      after: draft(),
    });
  };
  const overwriteDisk = async () => {
    const current = file();
    if (!current || !canSave()) return;
    // Re-read for the current hash so the write still carries the optimistic check against the version it replaces.
    try {
      const disk = await loadSourceFile(props.issueKey, fileRepository(), current.path);
      if (file() !== current) return;
      setConflict(null);
      setComparison(null);
      await writeDraft(current, disk.sha256);
    } catch (cause) {
      if (file() === current) report(cause);
    }
  };
  const discardDraft = async () => {
    const current = file();
    if (!current) return;
    try {
      const disk = await loadSourceFile(props.issueKey, fileRepository(), current.path);
      if (file() !== current) return;
      setFile(disk);
      setDraft(normalizedText(disk.content));
      setConflict(null);
      setComparison(null);
    } catch (cause) {
      if (file() === current) report(cause);
    }
  };

  createEffect(
    () => props.workspaceActivity,
    (value, previous) => {
      if (value === previous) return;
      blameCache.clear();
      setChangesVersion((current) => current + 1);
      scheduleDiskCheck();
    },
  );
  createEffect(
    () => props.contentVersion,
    (value, previous) => {
      if (value === previous) return;
      blameCache.clear();
      setTreeVersion((current) => current + 1);
      setChangesVersion((current) => current + 1);
      scheduleDiskCheck();
    },
  );

  let blameInput!: { issueKey: string; repository: string; file: SourceFile | null; line: number; dirty: boolean; comparison: boolean };
  const blameKey = createMemo(() => {
    blameInput = { issueKey: props.issueKey, repository: fileRepository(), file: file(), line: cursor().line, dirty: dirty(), comparison: Boolean(comparison()) };
    return JSON.stringify([blameInput.issueKey, blameInput.repository, blameInput.file?.path ?? "", blameInput.file?.sha256 ?? "", blameInput.line, blameInput.dirty, blameInput.comparison]);
  });
  createEffect(blameKey, () => {
    const value = blameInput;
    setBlame(null);
    if (!value.file || value.comparison) {
      setBlameStatus("");
      return;
    }
    if (value.dirty) {
      setBlameStatus("Unsaved changes");
      return;
    }
    const fileKey = JSON.stringify([value.issueKey, value.repository, value.file.path, value.file.sha256]);
    if (fileKey !== blameCacheFile) {
      blameCache.clear();
      blameCacheFile = fileKey;
    }
    const cached = blameCache.get(value.line);
    if (cached) {
      setBlame(cached);
      return;
    }
    setBlameStatus("Reading line info…");
    const request = new AbortController();
    const timer = setTimeout(() => {
      void loadSourceBlame(value.issueKey, value.repository, value.file!.path, value.line, request.signal)
        .then((result) => {
          if (request.signal.aborted) return;
          blameCache.set(value.line, result);
          setBlame(result);
        })
        .catch(() => {
          if (!request.signal.aborted) setBlameStatus("No line info");
        });
    }, sharedConfig.web.sourceBlameDebounceMs);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  });
  const blameLabel = () => {
    const value = blame();
    return value ? (value.commit ? `${value.author} · ${relativeTime(value.date!)} · ${value.subject}` : value.subject) : blameStatus();
  };

  const openAction = (kind: PathAction["kind"]) => {
    const target = selected();
    setError("");
    setAction({ kind, ...target, repository: target.repository || repository() });
    setPathDraft(kind === "rename" ? target.path : target.directory && target.path ? `${target.path}/` : "");
  };
  const applyPathAction = async () => {
    const current = action();
    if (!current) return;
    const key = props.issueKey,
      name = current.repository,
      destination = pathDraft().trim();
    const active = file(),
      affectsFile = name === fileRepository() && active && (active.path === current.path || (current.directory && active.path.startsWith(`${current.path}/`)));
    if ((current.kind === "file" || affectsFile) && !mayLeave()) return;
    let created: SourceFile | undefined;
    const done = await mutate(
      async () => {
        if (current.kind === "file") created = await createSourceFile(key, name, destination, "");
        if (current.kind === "directory") await createSourceDirectory(key, name, destination);
        if (current.kind === "rename") await renameSourcePath(key, name, current.path, destination, false);
        if (current.kind === "delete") await deleteSourcePath(key, name, current.path, current.directory);
      },
      name,
      false,
    );
    if (!done) return;
    setTreeVersion((value) => value + 1);
    setAction(null);
    if (created) {
      fileTask.cancel();
      setFileLoading(false);
      setRepository(name);
      setFileRepository(name);
      setFile(created);
      setDraft(normalizedText(created.content));
      setConflict(null);
      setComparison(null);
      setSelected({ repository: name, path: created.path, directory: false });
      setReveal({ line: 1, column: 1, length: 0, focus: true });
    } else if (affectsFile && current.kind === "rename") await loadFile(destination + active.path.slice(current.path.length), { repository: name });
    else if (affectsFile && current.kind === "delete") resetFile();
  };
  const views = [
    { value: "files" as const, label: "Explorer", icon: File },
    { value: "search" as const, label: "Search", icon: Search },
    { value: "changes" as const, label: "Source Control", icon: GitBranch },
  ];
  const activePath = () => comparison()?.path ?? file()?.path ?? unavailable()?.path ?? "";
  const closeFile = () => {
    if (comparison()) {
      panelTask.cancel();
      setPanelLoading(false);
      setComparison(null);
    } else if (mayLeave()) resetFile();
  };
  const refresh = () => {
    blameCache.clear();
    setTreeVersion((value) => value + 1);
    setChangesVersion((value) => value + 1);
    void checkDisk();
  };
  const keyboard = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s" || action()) return;
    // The browser would otherwise offer to save the page; outside the editor the shortcut still saves the open file.
    if (!file() || comparison()) return;
    event.preventDefault();
    save();
  };
  window.addEventListener("keydown", keyboard);
  onCleanup(() => window.removeEventListener("keydown", keyboard));
  const actionTitle = () => ({ file: "New File", directory: "New Directory", rename: "Rename", delete: "Delete Path" })[action()?.kind ?? "file"];
  const pathWritable = () => repoWritable(selected().repository || repository()) && !props.agentRunning;

  return (
    <section ref={rootElement} class="source-browser" aria-label={`${props.issueKey} code browser`}>
      <header class="source-browser-header">
        <div class="source-browser-title">
          <Code2 size={16} />
          <strong>Code</strong>
          <small>{props.issueKey}</small>
        </div>
        <Toolbar class="source-view-switcher" aria-label="Code views" loop>
          <For each={views}>
            {(item) => (
              <ToolbarButton
                class="ui-button ui-button-circle"
                data-variant="text"
                aria-label={item.label}
                title={item.label}
                aria-pressed={view() === item.value ? "true" : "false"}
                onClick={() => {
                  if (view() === item.value) setNavigationOpen((open) => !open);
                  else {
                    setView(item.value);
                    setNavigationOpen(true);
                  }
                }}
              >
                <item.icon size={16} />
              </ToolbarButton>
            )}
          </For>
        </Toolbar>
        <Button type="text" shape="circle" icon={<Codicon name="refresh" size={16} />} aria-label="Refresh code" title="Refresh code" onClick={refresh} />
        <Toggle class="ui-button ui-button-circle" data-variant="text" aria-label="Agent panel" pressed={props.agentOpen} onPressedChange={props.onToggleAgent}>
          <PanelBottom size={16} />
        </Toggle>
        <Toggle class="ui-button ui-button-circle" data-variant="text" aria-label="Issue details" pressed={props.detailsOpen} onPressedChange={props.onToggleDetails}>
          <PanelRight size={16} />
        </Toggle>
        <Button
          type="text"
          shape="circle"
          icon={<X size={16} />}
          aria-label="Close code browser"
          onClick={() => {
            if (mayLeave()) props.onClose();
          }}
        />
      </header>
      <Show when={loading() || panelLoading() || fileLoading()}>
        <div class="source-loading" role="status">
          Loading…
        </div>
      </Show>
      <div class="source-body">
        <nav class={`source-navigation source-nav-${view()}`} data-open={navigationOpen() ? "" : undefined} aria-label="Code navigation">
          <div class="source-explorer" hidden={view() !== "files"}>
            <div class="source-view-actions">
              <Menu>
                <MenuTrigger class="ui-button ui-button-small" data-variant="text" aria-label="File actions" title="File actions">
                  <Codicon name="ellipsis" size={14} />
                </MenuTrigger>
                <MenuContent class="source-path-menu" align="end">
                  <MenuItem value="file" disabled={!pathWritable() || busy()} onSelect={() => openAction("file")}>
                    <Plus size={13} />
                    New File
                  </MenuItem>
                  <MenuItem value="directory" disabled={!pathWritable() || busy()} onSelect={() => openAction("directory")}>
                    New Directory
                  </MenuItem>
                  <MenuItem value="rename" disabled={!pathWritable() || busy() || !selected().path} onSelect={() => openAction("rename")}>
                    <Pencil size={13} />
                    Rename
                  </MenuItem>
                  <MenuItem value="delete" class="source-delete-action" disabled={!pathWritable() || busy() || !selected().path} onSelect={() => openAction("delete")}>
                    <Trash2 size={13} />
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </div>
            <For each={repositories()} keyed={(row) => row.name}>
              {(row) => {
                const [expanded, setExpanded] = createSignal(true);
                const [recursive, setRecursive] = createSignal(false);
                return (
                  <section class="source-repository-tree">
                    <button
                      class="source-repository-root"
                      aria-label={`Repository ${row().name}`}
                      aria-expanded={expanded() ? "true" : "false"}
                      onClick={(event) => {
                        const next = !expanded();
                        setExpanded(next);
                        setRecursive(next && event.altKey);
                        setSelected({ repository: row().name, path: "", directory: true });
                      }}
                    >
                      {expanded() ? <Codicon name="chevron-down" /> : <Codicon name="chevron-right" />}
                      <EditorFileIcon path={row().name} directory root expanded={expanded()} /> {row().name}
                    </button>
                    <Show when={expanded()}>
                      <Directory
                        issueKey={props.issueKey}
                        repository={row().name}
                        path=""
                        version={treeVersion()}
                        selected={selected().repository === row().name ? selected().path : ""}
                        recursive={recursive()}
                        onSelect={(entry) => {
                          if (busy()) return;
                          if (entry.type === "directory") setSelected({ repository: row().name, path: entry.path, directory: true });
                          else void openFile(entry.path, { repository: row().name, focus: true });
                        }}
                      />
                    </Show>
                  </section>
                );
              }}
            </For>
          </div>
          <SearchView
            issueKey={props.issueKey}
            repositories={repositories()}
            visible={view() === "search"}
            treeVersion={treeVersion()}
            onOpen={(match: SearchMatch, length, focus) => {
              void openFile(match.path, { repository: match.repository, line: match.line, column: match.column, length, focus });
            }}
          />
          <SourceControlView
            issueKey={props.issueKey}
            repositories={repositories()}
            repository={repository()}
            visible={view() === "changes"}
            development={props.environment === "dev"}
            writable={repoWritable(repository())}
            roleRestricted={roleRestricted() && repositories().find((row) => row.name === repository())?.access === "write"}
            agentRunning={Boolean(props.agentRunning)}
            blocked={busy() || dirty()}
            refreshVersion={changesVersion()}
            comparisonKey={comparison()?.key ?? ""}
            onSelectRepository={setRepository}
            onCompare={(target) => void compare(target)}
            mutate={(operation, changesFiles) => mutate(operation, repository(), changesFiles)}
          />
        </nav>
        <div class="source-editor monaco-component">
          <div class="source-file-bar" hidden={!activePath()}>
            <EditorFileIcon path={activePath()} />
            <span class="source-file-title" title={`${comparison()?.repository ?? fileRepository()}/${activePath()}`}>
              <Show
                when={comparison()}
                fallback={
                  <>
                    <span class="source-file-directory">
                      {fileRepository()} / {directoryName(activePath()) ? `${directoryName(activePath())} / ` : ""}
                    </span>
                    <strong>{basename(activePath())}</strong>
                  </>
                }
              >
                {(value) => <strong>{value().title}</strong>}
              </Show>
            </span>
            <Show when={file() && !comparison()}>
              <Show
                when={!editable()}
                fallback={
                  <span class={{ "source-save-status": true, dirty: dirty() }} aria-label="File save status">
                    {saving() ? "Saving…" : dirty() ? "● Unsaved" : "Saved"}
                  </span>
                }
              >
                <span class="source-read-only" aria-label="Read-only reason">
                  Read-only · {readOnlyReason()}
                </span>
              </Show>
              <Show when={editable() && props.agentRunning}>
                <span class="source-save-hint">Agent is running; save when it finishes</span>
              </Show>
              <Show when={editable()}>
                <Button size="small" type="primary" disabled={!canSave() || Boolean(conflict())} onClick={save}>
                  Save
                </Button>
              </Show>
            </Show>
            <Show when={!comparison() && activePath()}>
              <a
                class="source-file-download ui-button ui-button-small"
                data-variant="text"
                href={issueWorkFileUrl(props.issueKey, `${fileRepository()}/${activePath()}`)}
                download={basename(activePath())}
                aria-label={`Download ${activePath()}`}
                title="Download file"
              >
                <Download size={15} />
              </a>
            </Show>
            <div class="source-comparison-tools" ref={comparisonToolbar} />
            <Button type="text" size="small" icon={<X size={14} />} aria-label={comparison() ? "Close diff" : "Close file"} onClick={closeFile} />
          </div>
          <Show when={error() && !action()}>
            <div class="source-error" role="alert">
              <span>{error()}</span>
              <Button type="text" size="small" icon={<X size={14} />} aria-label="Dismiss" onClick={() => setError("")} />
            </div>
          </Show>
          <Show when={conflict() && file() && !comparison()}>
            <div class="source-conflict" role="alert">
              <span>The file on disk changed (possibly by the Agent); your draft is unsaved.</span>
              <Button size="small" type="text" onClick={showConflict}>
                View diff
              </Button>
              <Button size="small" type="text" disabled={!canSave()} onClick={() => void overwriteDisk()}>
                Overwrite with mine
              </Button>
              <Button size="small" type="text" disabled={busy()} onClick={() => void discardDraft()}>
                Discard mine
              </Button>
            </div>
          </Show>
          <Show when={comparison()}>
            {(value) => (
              <AsyncBoundary label="Diff view">
                <SourceDiff
                  value={value()}
                  toolbar={comparisonToolbar}
                  disabled={busy() || panelLoading() || !value().canOpen}
                  onOpen={() => {
                    const current = value();
                    if (current.key === "conflict") setComparison(null);
                    else void openFile(current.path, { repository: current.repository, focus: true });
                  }}
                />
              </AsyncBoundary>
            )}
          </Show>
          <Show when={!comparison()}>
            <Show
              when={file()}
              fallback={
                <Show when={unavailable()} fallback={<div class="source-empty">Select a file on the left</div>}>
                  {(value) => (
                    <div class="source-empty source-unavailable" role="status">
                      <p>{value().message}</p>
                      <a href={issueWorkFileUrl(props.issueKey, `${value().repository}/${value().path}`)} download={basename(value().path)}>
                        Download {basename(value().path)}
                      </a>
                    </div>
                  )}
                </Show>
              }
            >
              <AsyncBoundary label="Editor">
                <SourceText
                  path={file()!.path}
                  viewKey={`${fileRepository()}/${file()!.path}`}
                  viewStates={viewStates}
                  value={draft()}
                  reveal={reveal()}
                  readonly={!editable() || mutating() || fileLoading()}
                  readOnlyMessage={readOnlyReason() ? `Read-only: ${readOnlyReason()}` : "Working, please wait"}
                  onInput={setDraft}
                  onSave={save}
                  onPosition={(line, column) => {
                    setCursor({ line, column });
                  }}
                />
              </AsyncBoundary>
            </Show>
          </Show>
        </div>
        <Show when={props.agentOpen}>
          <div class="source-agent-caption">
            <span>Agent</span>
          </div>
        </Show>
      </div>
      <Show when={props.detailsOpen}>
        <div class="source-details-caption">
          <span>Issue details</span>
        </div>
      </Show>
      <footer class="source-statusbar">
        <div class="source-status-left">
          <Codicon name="repo" size={14} />
          <span>{fileRepository() || repository()}</span>
          <Show when={file() && !comparison()}>
            <span class="source-status-blame" aria-label="Current line attribution">
              {blameLabel()}
            </span>
            <Show when={blame()?.commit}>{(hash) => <CopyHash hash={hash()} />}</Show>
          </Show>
        </div>
        <div>
          <Show when={file() && !comparison()}>
            <span>
              Ln {cursor().line}, Col {cursor().column}
            </span>
            <span>{lineEndings(file()?.content ?? "") === "mixed" ? "Mixed line endings" : lineEndings(file()?.content ?? "")}</span>
            <span>{sourceLanguageName(activePath(), draft())}</span>
          </Show>
        </div>
      </footer>
      <PanelResizeHandle
        name="Resize left panel"
        class="source-resize-navigation"
        orientation="vertical"
        range={() => panelRange("navigation")}
        onResize={(size) => props.onResize?.("navigation", size)}
      />
      <Show when={props.detailsOpen}>
        <PanelResizeHandle
          name="Resize right panel"
          class="source-resize-details"
          orientation="vertical"
          reverse
          range={() => panelRange("details")}
          onResize={(size) => props.onResize?.("details", size)}
        />
      </Show>
      <Show when={props.agentOpen}>
        <PanelResizeHandle
          name="Resize bottom panel"
          class="source-resize-agent"
          orientation="horizontal"
          reverse
          range={() => panelRange("agent")}
          onResize={(size) => props.onResize?.("agent", size)}
        />
      </Show>
      <Modal
        open={action() !== null}
        title={actionTitle()}
        okText={action()?.kind === "delete" ? "Delete" : "OK"}
        confirmLoading={busy()}
        okButtonProps={{ danger: action()?.kind === "delete", disabled: action()?.kind !== "delete" && !pathDraft().trim() }}
        onCancel={() => setAction(null)}
        onOk={() => void applyPathAction()}
      >
        <Show when={error()}>
          <div class="workspace-error" role="alert">
            {error()}
          </div>
        </Show>
        <Show
          when={action()?.kind === "delete"}
          fallback={
            <label>
              Path in repository
              <Input aria-label="File action path" value={pathDraft()} onValueChange={setPathDraft} />
            </label>
          }
        >
          <p>
            Delete {action()?.path}
            {action()?.directory ? " and its contents" : ""}?
          </p>
        </Show>
      </Modal>
    </section>
  );
}
