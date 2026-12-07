import { AsyncBoundary, Button, Segmented } from "../ui";
import { createEffect, createMemo, createSignal, lazy, Loading, Match, onCleanup, onSettled, Show, Switch, untrack } from "solid-js";

import { getIssue, type IssueDetail, type IssueExecutionItem } from "../data/client";
import { createLatestTask } from "../data/latest";
import { canWriteIssueCode, parseIssueKey } from "../../../domain/contracts";
import { AgentPanel } from "./AgentPanel";
import { ApplicationResourcesProvider, useApplicationResources } from "./ApplicationResources";
import { OverviewView } from "./OverviewView";
import { IssueSearchDialog } from "./IssueSearchDialog";
import { IssueQueue } from "./IssueQueue";
import { IssueWorkspace } from "./IssueWorkspace";
import type { SourcePanel } from "./CodeBrowser";

import { createIssueList, defaultQueueScope, type QueueMembership, type QueueScope, type QueueStatusFilter } from "./issue-list";
import { errorText } from "./error-text";
import { environmentKind } from "./model";
import { AccountMenu } from "./AccountMenu";
import { createApplicationStream } from "./application-stream";
import { Preferences } from "@ui-sdk/solid/preferences";
import { brand, colorScheme } from "../ui/preferences";

const CodeBrowser = lazy(() => import("./CodeBrowser"));
const SettingsView = lazy(() => import("./SettingsView"), { export: "SettingsView" });
type AppView = "dashboard" | "issues" | "configuration";
/** 版本 is the Issue view with the queue showing versions as folders of their children. */
type NavigationValue = AppView | "versions";
const viewOptions: Array<{ value: NavigationValue; label: string }> = [
  { value: "dashboard", label: "首页" },
  { value: "issues", label: "工单" },
  { value: "versions", label: "版本" },
  { value: "configuration", label: "配置" },
];

function AgentWorkspace(props: {
  issue: IssueDetail;
  refreshError: string;
  sourceAgentOpen: boolean;
  sourceExpanded: boolean;
  sourceDetailsOpen: boolean;
  sourceTarget?: { repository: string };
  onCloseSource: () => void;
  onToggleAgent: () => void;
  onToggleDetails: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onResize: (panel: SourcePanel, size: number) => void;
}) {
  const { agentDrafts, currentUser } = useApplicationResources();
  const [workspaceActivity, setWorkspaceActivity] = createSignal(0);
  // Mirrors the server gate: a code-writable Issue runs the Agent with its developer owner's SSH identity.
  const codeWriteAllowed = () => canWriteIssueCode(currentUser(), environmentKind(props.issue.environmentKey));
  return (
    <section
      class={`agent-workspace${props.sourceExpanded ? " source-open" : ""}${props.sourceExpanded && !props.sourceAgentOpen ? " agent-closed" : ""}`}
      aria-label={`${props.issue.id} 智能体工作区`}
    >
      <Show when={props.refreshError}>
        <div class="workspace-error" role="alert">
          工单详情刷新失败：{props.refreshError}
        </div>
      </Show>
      <AgentPanel
        issue={props.issue}
        drafts={agentDrafts}
        hidden={props.sourceExpanded && !props.sourceAgentOpen}
        onWorkspaceActivity={() => setWorkspaceActivity((count) => count + 1)}
        userSubject={currentUser()?.subject}
        codeWriteAllowed={codeWriteAllowed()}
      />
      <Show when={props.sourceExpanded}>
        <AsyncBoundary label="源码浏览器">
          <CodeBrowser
            issueKey={props.issue.id}
            repositoryVersion={JSON.stringify([props.issue.environmentKey, props.issue.status, props.issue.workspace.status, props.issue.workspace.sourceAvailable, props.issue.repositories])}
            contentVersion={props.issue.updatedAt}
            workspaceActivity={workspaceActivity()}
            environment={environmentKind(props.issue.environmentKey)}
            resolved={props.issue.status === "resolved"}
            agentRunning={props.issue.agentRunning}
            codeWriteAllowed={codeWriteAllowed()}
            revealRepository={props.sourceTarget}
            agentOpen={props.sourceAgentOpen}
            detailsOpen={props.sourceDetailsOpen}
            onClose={props.onCloseSource}
            onToggleAgent={props.onToggleAgent}
            onToggleDetails={props.onToggleDetails}
            onDirtyChange={props.onDirtyChange}
            onResize={props.onResize}
          />
        </AsyncBoundary>
      </Show>
    </section>
  );
}

function linkedIssueFromUrl(): string {
  return parseIssueKey(new URLSearchParams(window.location.search).get("issue") ?? "") ?? "";
}

export function App(props: { initialView?: AppView } = {}) {
  return (
    <Preferences preferences={[colorScheme, brand]}>
      <ApplicationResourcesProvider>
        <AppWorkspace initialView={props.initialView} />
      </ApplicationResourcesProvider>
    </Preferences>
  );
}

function AppWorkspace(props: { initialView?: AppView }) {
  const { currentUser, selectCurrentUser, agentDrafts } = useApplicationResources();
  const linkedIssue = linkedIssueFromUrl();
  const [view, setView] = createSignal<AppView>(props.initialView ?? (linkedIssue ? "issues" : "dashboard"));
  const [selectedId, setSelectedId] = createSignal(linkedIssue);
  const [issueMode, setIssueMode] = createSignal<"list" | "versions">("list");
  const stream = createApplicationStream();
  onCleanup(() => stream.dispose());
  const issueList = createIssueList(stream);
  const viewer = createMemo(() => {
    const user = currentUser();
    return user ? JSON.stringify([user.subject, user.role, Boolean(user.isAdmin)]) : null;
  });
  // The last detail read for a selection; it is shown only while the same Issue and viewer remain selected.
  const [confirmed, setConfirmed] = createSignal<{ id: string; viewer: string | null; detail: IssueDetail }>();
  const issue = () => {
    const selection = confirmed();
    return selection && selection.id === selectedId() && selection.viewer === viewer() ? selection.detail : null;
  };
  const revisionsMatch = (detail: IssueDetail) => [detail, ...detail.relatedIssues].every((row) => issueList.summary(row.id)?.revision === row.revision);
  const [loading, setLoading] = createSignal(true);
  const [issueError, setIssueError] = createSignal("");
  // A missing Issue offers the list instead of a retry that can only fail again.
  const [issueMissing, setIssueMissing] = createSignal(false);
  const [issueReloadToken, setIssueReloadToken] = createSignal(0);
  const [keepExternalSelection, setKeepExternalSelection] = createSignal(Boolean(linkedIssue));
  // Each queue's scope is application UI state: it survives remounting the Issue view within this app session. Until
  // the person picks one, 工单 starts from their role's usual work and 版本 shows every version.
  const [listScope, setListScope] = createSignal<QueueScope>();
  const [treeScope, setTreeScope] = createSignal<QueueScope>("all");
  const queueScope = () => (issueMode() === "versions" ? treeScope() : (listScope() ?? defaultQueueScope(currentUser()?.role)));
  const [queueReveal, setQueueReveal] = createSignal<{ key: string; subject: string; issue: QueueMembership } | undefined>(undefined);
  // The status filter a home page count opens the queue with; cleared on leaving the Issue view, so 工单 starts from 未解决.
  const [queueStatus, setQueueStatus] = createSignal<QueueStatusFilter>();
  const [dashboardTarget, setDashboardTarget] = createSignal(linkedIssue);
  const [sourceExpanded, setSourceExpanded] = createSignal(false);
  // Narrow screens show one Issue pane at a time; opening an Issue starts on its details, entering 工单 or 版本 on the list.
  const [mobilePane, setMobilePane] = createSignal<"queue" | "conversation" | "details">("details");
  // Medium widths, including zoomed desktops, keep the queue and switch the other pane between conversation and details.
  const mediumQuery = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 961px) and (max-width: 1099px)") : undefined;
  const [mediumScreen, setMediumScreen] = createSignal(mediumQuery?.matches ?? false);
  onSettled(() => {
    if (!mediumQuery) return;
    const update = () => setMediumScreen(mediumQuery.matches);
    mediumQuery.addEventListener("change", update);
    return () => mediumQuery.removeEventListener("change", update);
  });
  const issuePane = () => (mediumScreen() && mobilePane() === "queue" ? "conversation" : mobilePane());
  const [sourceAgentOpen, setSourceAgentOpen] = createSignal(true);
  const [sourceDetailsOpen, setSourceDetailsOpen] = createSignal(true);
  const [sourceDirty, setSourceDirty] = createSignal(false);
  const [issueEditDirty, setIssueEditDirty] = createSignal(false);
  // Unsaved 参数 or service edits in 配置; they live only in that view.
  const [configurationDirty, setConfigurationDirty] = createSignal(false);
  const [sourceSizes, setSourceSizes] = createSignal<Partial<Record<SourcePanel, number>>>({});
  // A fresh object per request, so opening the same repository again reveals it again.
  const [sourceTarget, setSourceTarget] = createSignal<{ repository: string } | undefined>(undefined);
  const mayNavigate = () => {
    const dirty = (sourceExpanded() && sourceDirty()) || issueEditDirty() || (view() === "configuration" && configurationDirty());
    return !dirty || window.confirm("有未保存的修改，是否放弃这些修改？");
  };
  /**
   * Opens the code browser as its own history entry, so Back (on a phone, the only way out) closes it instead of
   * leaving the Issue. Reopening from history does not push again.
   */
  const openSource = (repository?: string, pushHistory = true) => {
    setSourceTarget(repository ? { repository } : undefined);
    if (sourceExpanded()) return;
    // Narrow screens open the code alone; below 1200px the details panel would squeeze the code, so it
    // starts closed. Both panels stay one toggle away.
    const width = (query: string) => typeof window.matchMedia === "function" && window.matchMedia(query).matches;
    setSourceAgentOpen(!width("(max-width: 699px)"));
    setSourceDetailsOpen(!width("(max-width: 1199px)"));
    setSourceExpanded(true);
    if (!pushHistory) return;
    navigationIndex += 1;
    window.history.pushState(historyState("issues", true), "", window.location.href);
  };
  /** Closing the code browser in the page also leaves its history entry, so Back goes where the Issue was opened from. */
  const closeSource = () => {
    const open = sourceExpanded();
    setSourceExpanded(false);
    setSourceDirty(false);
    if (!open || window.history.state?.issuePilotSource !== true) return;
    restoringHistory = true;
    window.history.back();
  };
  /** The header navigation's value: 版本 is the Issue view showing the version tree. */
  const navigation = (): NavigationValue => (view() === "issues" && issueMode() === "versions" ? "versions" : view());
  const maySwitchUser = (subject: string) => subject === currentUser()?.subject || !agentDrafts.hasPending() || window.confirm("切换用户会清除当前用户的 Agent 草稿和未确认的发送记录。是否切换？");
  const initialNavigationIndex: unknown = window.history.state?.issuePilotNavigationIndex;
  let navigationIndex = typeof initialNavigationIndex === "number" && Number.isSafeInteger(initialNavigationIndex) ? initialNavigationIndex : 0;
  let acceptedUrl = window.location.href;
  // Set before this application moves through history itself; the resulting popstate only records the index.
  let restoringHistory = false;
  /**
   * This application's history state: the navigation index, the view, and whether the entry is an Issue's code
   * browser. Only opening the code browser pushes an entry marked as one.
   */
  const historyState = (issuePilotView: AppView, issuePilotSource = false) => ({ ...window.history.state, issuePilotNavigationIndex: navigationIndex, issuePilotView, issuePilotSource });
  // Navigation from outside the queue (link, history, home, search, related Issue) reveals the Issue in a
  // queue scope that contains it. It never changes identity.
  let revealNavigation: string | undefined = linkedIssue || undefined;
  const onHistoryNavigation = (event: PopStateEvent) => {
    const nextIndex: unknown = event.state?.issuePilotNavigationIndex;
    const indexed = typeof nextIndex === "number" && Number.isSafeInteger(nextIndex);
    if (restoringHistory) {
      restoringHistory = false;
      if (indexed) navigationIndex = nextIndex;
      return;
    }
    if (!mayNavigate()) {
      if (indexed && nextIndex !== navigationIndex) {
        restoringHistory = true;
        window.history.go(navigationIndex - nextIndex);
      } else window.history.pushState(historyState(view(), sourceExpanded()), "", acceptedUrl);
      return;
    }
    if (indexed) navigationIndex = nextIndex;
    const key = linkedIssueFromUrl();
    // Moving between an Issue and its code browser entry only closes or reopens the browser.
    if (key && key === selectedId() && view() === "issues") {
      if (event.state?.issuePilotSource === true) openSource(undefined, false);
      else {
        setSourceExpanded(false);
        setSourceDirty(false);
      }
      return;
    }
    revealNavigation = key || undefined;
    setSourceExpanded(false);
    setSourceDirty(false);
    setKeepExternalSelection(Boolean(key));
    setDashboardTarget(key);
    setSelectedId(key);
    setView(key ? "issues" : event.state?.issuePilotView === "configuration" ? "configuration" : "dashboard");
  };
  window.addEventListener("popstate", onHistoryNavigation);
  onCleanup(() => window.removeEventListener("popstate", onHistoryNavigation));
  // Issue and configuration drafts live only in the page; warn before a reload or tab close discards them.
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!issueEditDirty() && !configurationDirty()) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", beforeUnload);
  onCleanup(() => window.removeEventListener("beforeunload", beforeUnload));
  let issueWorkspace: HTMLElement | undefined;
  // Versions and their children are listed only in the 版本 tree, so revealing an Issue also picks the queue that lists it.
  const revealInQueue = (key: string, detail: IssueDetail) => {
    setIssueMode(detail.versionName || detail.parentId ? "versions" : "list");
    setQueueReveal({ key, subject: currentUser()?.subject ?? "", issue: detail });
  };
  const detailTask = createLatestTask();
  onCleanup(detailTask.cancel);
  const readDetail = async (id: string, kind: "selection" | "update") => {
    if (untrack(selectedId) !== id || untrack(view) !== "issues") return;
    const request = detailTask.begin();
    // A list change pushed during the read is compared with its result once that is published.
    const sampledList = untrack(issueList.items);
    const reveal = revealNavigation === id;
    const reader = untrack(viewer);
    const isCurrent = () => request.isCurrent() && untrack(selectedId) === id && untrack(view) === "issues" && untrack(viewer) === reader;
    let published: IssueDetail | undefined;
    try {
      const detail = await getIssue(id, request.signal);
      if (!isCurrent()) return;
      setConfirmed({ id, viewer: reader, detail });
      if (reveal && revealNavigation === id) revealInQueue(id, detail);
      setIssueError("");
      published = detail;
    } catch (error) {
      if (!isCurrent()) return;
      if (kind === "selection") setConfirmed((selection) => (selection?.id === id ? undefined : selection));
      setIssueError(error instanceof Error ? errorText(error) : "工单加载失败");
      setIssueMissing(error instanceof Error && error.message === "issue_not_found");
      throw error;
    } finally {
      const current = isCurrent();
      request.finish();
      if (current) {
        if (reveal && revealNavigation === id) revealNavigation = undefined;
        setLoading(false);
        if (published && untrack(issueList.items) !== sampledList) refreshStaleDetail(published, false);
      }
    }
  };
  const refreshIssue = (id: string) => readDetail(id, "update");
  /** Re-reads a loaded detail that the list contradicts or whose last read failed. Callers pass both: a signal read right after a write still returns the old value. */
  function refreshStaleDetail(current: IssueDetail | null, failed: boolean) {
    if (untrack(view) !== "issues" || !current || detailTask.active) return;
    // The server revision includes committed detail changes as well as summary and Agent state.
    if (failed || !untrack(() => revisionsMatch(current))) void readDetail(current.id, "update").catch(() => undefined);
  }
  createEffect(issueList.items, () => {
    if (!untrack(loading)) refreshStaleDetail(untrack(issue), Boolean(untrack(issueError)));
  });
  createEffect(
    () => ({ id: selectedId(), reload: issueReloadToken(), active: view() === "issues", reader: viewer() }),
    ({ id, active, reader }) => {
      detailTask.cancel();
      setQueueReveal(undefined);
      if (!active || revealNavigation !== id) revealNavigation = undefined;
      if (!active) {
        setQueueStatus(undefined);
        return;
      }
      setSourceExpanded(false);
      setSourceDirty(false);
      if (!id) {
        setLoading(false);
        return;
      }
      // Returning to a still-current selection should not unmount it while the mandatory read runs.
      const cached = untrack(issue);
      setLoading(!(reader && cached && untrack(() => revisionsMatch(cached))));
      setIssueError("");
      void readDetail(id, "selection").catch(() => undefined);
    },
  );
  createEffect(
    () => ({ id: selectedId(), currentView: view() }),
    ({ id, currentView }) => {
      const url = new URL(window.location.href);
      url.pathname = "/";
      if (currentView === "issues" && id) url.searchParams.set("issue", id);
      else url.searchParams.delete("issue");
      // Selection and view changes close the code browser, so the entry no longer shows it.
      window.history.replaceState(historyState(currentView), "", url);
      acceptedUrl = url.href;
    },
  );
  createEffect(
    () => ({ current: issue()?.id, target: dashboardTarget(), currentView: view() }),
    ({ current, target, currentView }) => {
      if (!target || current !== target || currentView !== "issues") return;
      setDashboardTarget("");
      if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 600px)").matches) {
        window.requestAnimationFrame(() => issueWorkspace?.scrollIntoView({ block: "start" }));
      }
    },
  );
  const openIssueLink = (key: string) => {
    if (!mayNavigate()) return false;
    revealNavigation = key;
    if (view() === "issues" && selectedId() === key) {
      setKeepExternalSelection(true);
      const current = issue();
      if (!current || issueError()) setIssueReloadToken((value) => value + 1);
      else {
        revealNavigation = undefined;
        revealInQueue(key, current);
      }
      return true;
    }
    const url = new URL(`/?issue=${encodeURIComponent(key)}`, window.location.origin);
    navigationIndex += 1;
    window.history.pushState(historyState("issues"), "", url);
    setSourceDirty(false);
    setIssueEditDirty(false);
    setKeepExternalSelection(true);
    setDashboardTarget(key);
    setMobilePane("details");
    setSelectedId(key);
    setView("issues");
    return true;
  };
  /** The queue scope a home page count was taken in: 我的 counts the role's own scope, the one 工单 starts from. */
  const homeScope = (mine: boolean): QueueScope => (mine ? defaultQueueScope(currentUser()?.role) : "all");
  /**
   * A home page count opens the queue with its status filter, in the scope it counted. Only version Issues counted
   * opens the 版本 tree, which lists them; otherwise the 工单 list offers the version Issues it leaves out. The queue
   * selects the first match; narrow screens show the list.
   */
  const openQueue = (status: QueueStatusFilter, counted: readonly IssueExecutionItem[], mine: boolean) => {
    if (!mayNavigate()) return;
    const scope = homeScope(mine);
    const versions = counted.length > 0 && counted.every((issue) => issue.versionName || issue.parentId);
    if (versions) setTreeScope(scope);
    else setListScope(scope);
    setQueueStatus(status);
    setIssueMode(versions ? "versions" : "list");
    setKeepExternalSelection(false);
    setMobilePane("queue");
    setView("issues");
  };
  /** Approvals wait on version children, which only the 版本 tree lists. */
  const openVersions = (mine: boolean) => {
    if (!mayNavigate()) return;
    setTreeScope(homeScope(mine));
    setIssueMode("versions");
    setKeepExternalSelection(false);
    setMobilePane("queue");
    setView("issues");
  };
  return (
    <>
      <IssueSearchDialog onOpenIssue={openIssueLink} />
      <div class="app-shell">
        <a
          class="skip-link"
          href="#app-content"
          onClick={(event) => {
            event.preventDefault();
            document.getElementById("app-content")?.focus({ preventScroll: true });
          }}
        >
          跳到主要内容
        </a>
        <header class="app-header">
          <div class="brand">
            <span>IP</span>
            <strong>issue-pilot</strong>
          </div>
          <div class="header-context">
            <Segmented
              aria-label="工作台视图"
              value={navigation()}
              options={viewOptions}
              onChange={(value) => {
                const nextView: AppView = value === "versions" ? "issues" : value;
                const entering = value !== navigation();
                if (nextView !== view()) {
                  if (!mayNavigate()) return;
                  setSourceDirty(false);
                  setView(nextView);
                }
                if (nextView !== "issues") return;
                // Switching between 工单 and 版本 keeps the Issue view mounted; the queue changes its rows only.
                setIssueMode(value === "versions" ? "versions" : "list");
                // A narrow screen enters on the list rather than on the Issue the queue picks; medium widths always show it.
                if (entering && !mediumScreen()) setMobilePane("queue");
              }}
            />
          </div>
          <AccountMenu
            onSwitchUser={(subject) => {
              if (!mayNavigate() || !maySwitchUser(subject)) return;
              revealNavigation = undefined;
              setQueueReveal(undefined);
              closeSource();
              selectCurrentUser(subject);
            }}
          />
        </header>
        <div
          id="app-content"
          tabindex={-1}
          class={`app-content${sourceExpanded() && view() === "issues" ? ` source-expanded${sourceDetailsOpen() ? "" : " details-hidden"}` : ""}`}
          data-pane={view() === "issues" ? issuePane() : undefined}
          style={{
            "--source-navigation-user-width": sourceSizes().navigation === undefined ? undefined : `${sourceSizes().navigation}px`,
            "--source-details-user-width": sourceSizes().details === undefined ? undefined : `${sourceSizes().details}px`,
            "--source-agent-user-height": sourceSizes().agent === undefined ? undefined : `${sourceSizes().agent}px`,
          }}
        >
          <Switch>
            <Match when={view() === "dashboard"}>
              <OverviewView issues={issueList} stream={stream} onSelectIssue={openIssueLink} onOpenQueue={openQueue} onOpenVersions={openVersions} />
            </Match>
            <Match when={view() === "issues"}>
              <div class="issue-pane-switch">
                <Segmented
                  aria-label="工单视图"
                  value={issuePane()}
                  options={[...(mediumScreen() ? [] : [{ value: "queue" as const, label: "列表" }]), { value: "conversation", label: "对话" }, { value: "details", label: "详情" }]}
                  onChange={setMobilePane}
                />
              </div>
              <IssueQueue
                selectedId={selectedId()}
                userSubject={currentUser()?.subject ?? ""}
                onOpenIssue={openIssueLink}
                issueList={issueList}
                scope={queueScope()}
                onScopeChange={(scope, tree) => (tree ? setTreeScope(scope) : setListScope(scope))}
                hidden={sourceExpanded()}
                tree={issueMode() === "versions"}
                keepExternalSelection={keepExternalSelection()}
                reveal={queueReveal()}
                initialStatus={queueStatus()}
                onShowVersions={() => {
                  // The tree keeps the list's scope, so it shows the same version Issues the list counted.
                  setTreeScope(queueScope());
                  setIssueMode("versions");
                }}
                onSelect={(issueKey, automatic) => {
                  if (!untrack(mayNavigate)) return;
                  if (issueKey === untrack(selectedId)) {
                    // On narrow screens the tap still opens the Issue's pane, as a new selection does.
                    setMobilePane("details");
                    // Re-selecting a failed Issue retries its detail load.
                    if (!untrack(issue) || untrack(issueError)) setIssueReloadToken((value) => value + 1);
                    return;
                  }
                  const url = new URL(`/?issue=${encodeURIComponent(issueKey)}`, window.location.origin);
                  navigationIndex += 1;
                  window.history.pushState(historyState("issues"), "", url);
                  setSourceDirty(false);
                  setIssueEditDirty(false);
                  setDashboardTarget("");
                  setKeepExternalSelection(false);
                  // The queue's own choice keeps a narrow screen on the list the person is reading.
                  if (!automatic) setMobilePane("details");
                  setSelectedId(issueKey);
                }}
              />
              <Show
                when={!loading() && (selectedId() || !issueList.loading())}
                fallback={
                  <main class="issue-loading" aria-busy="true">
                    <div class="issue-heading" role="status" aria-label="正在加载工单详情">
                      <Show when={issueList.summary(selectedId())}>{(row) => <strong>{row().title}</strong>}</Show>
                      <p class="muted">{selectedId() ? `正在读取 ${selectedId()} 的详情…` : "正在读取工单列表…"}</p>
                    </div>
                  </main>
                }
              >
                <Show
                  when={issue()}
                  fallback={
                    <main class="issue-empty" role={issueError() ? "alert" : undefined}>
                      <strong>{issueError() || (issueMode() === "versions" ? "从左侧选择版本" : "从左侧选择工单")}</strong>
                      <Show when={issueError() && selectedId()}>
                        <Show
                          when={issueMissing()}
                          fallback={
                            <Button
                              onClick={() => {
                                setIssueError("");
                                setIssueReloadToken((value) => value + 1);
                              }}
                            >
                              重试
                            </Button>
                          }
                        >
                          <Button
                            onClick={() => {
                              // Nothing is selected afterwards, so the queue does not pick another Issue on its own.
                              setIssueError("");
                              setKeepExternalSelection(true);
                              setDashboardTarget("");
                              setMobilePane("queue");
                              setSelectedId("");
                            }}
                          >
                            返回列表
                          </Button>
                        </Show>
                      </Show>
                    </main>
                  }
                >
                  {(current) => (
                    <>
                      <AgentWorkspace
                        refreshError={issueError()}
                        issue={current()}
                        sourceAgentOpen={sourceAgentOpen()}
                        sourceExpanded={sourceExpanded()}
                        sourceDetailsOpen={sourceDetailsOpen()}
                        sourceTarget={sourceTarget()}
                        onCloseSource={closeSource}
                        onDirtyChange={setSourceDirty}
                        onResize={(panel, size) => setSourceSizes((current) => ({ ...current, [panel]: size }))}
                        onToggleAgent={() => setSourceAgentOpen((open) => !open)}
                        onToggleDetails={() => setSourceDetailsOpen((open) => !open)}
                      />
                      <IssueWorkspace
                        issue={current()}
                        issueList={issueList}
                        onEditDirtyChange={setIssueEditDirty}
                        elementRef={(element) => {
                          issueWorkspace = element;
                        }}
                        sourcePanel={sourceExpanded()}
                        sourcePanelOpen={sourceDetailsOpen()}
                        onOpenSource={(repository) => openSource(repository)}
                        onOpenIssue={openIssueLink}
                        onUpdated={async () => {
                          await refreshIssue(current().id);
                        }}
                        onCreatedFollowUp={(issueKey) => {
                          // A new history entry keeps Back on the source Issue; the reveal shows the follow-up in a containing scope.
                          openIssueLink(issueKey);
                        }}
                      />
                    </>
                  )}
                </Show>
              </Show>
            </Match>
            <Match when={view() === "configuration"}>
              <AsyncBoundary label="配置">
                <Loading
                  fallback={
                    <main class="settings-view" role="status">
                      正在加载配置…
                    </main>
                  }
                >
                  <SettingsView onDirtyChange={setConfigurationDirty} />
                </Loading>
              </AsyncBoundary>
            </Match>
          </Switch>
        </div>
      </div>
    </>
  );
}
