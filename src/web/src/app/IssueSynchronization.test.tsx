import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IssueDetail, IssueExecutionItem } from "../data/client";
import { EventSourceMock } from "../test-setup";

const api = vi.hoisted(() => {
  type Summary = import("../data/client").IssueExecutionItem;
  type Detail = import("../data/client").IssueDetail;
  // Stamp displayed summary facts as well as explicitly supplied detail changes.
  const stamp = <T extends Summary>(item: T): T => ({
    ...item,
    revision: JSON.stringify([
      item.revision,
      item.title,
      item.priority,
      item.type,
      item.status,
      item.resolvedAt,
      item.updatedAt,
      item.assignee,
      item.assigneeSubject,
      item.service,
      item.environmentKey,
      item.workspaceStatus,
      item.agentRunning,
    ]),
  });
  const stampDetail = (detail: Detail): Detail => stamp({ ...detail, workspaceStatus: detail.workspace.status, relatedIssues: detail.relatedIssues.map(stamp) });
  // `list` is what the server sends as each application stream connection's snapshot.
  return { list: vi.fn<() => Promise<Summary[]>>(), detail: vi.fn<typeof import("../data/client").getIssue>(), stamp, stampDetail };
});
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  getIssue: async (key: string, signal?: AbortSignal) => api.stampDetail(await api.detail(key, signal)),
  listIssuePins: async () => [],
  loadUsers: async () => [
    { subject: "alice", name: "Alice", email: "alice@example.test", role: "developer" },
    { subject: "bob", name: "Bob", email: "bob@example.test", role: "test" },
  ],
  loadCurrentUser: async () => ({ subject: "alice", name: "Alice", email: "alice@example.test", role: "developer" }),
  loadCatalog: async () => ({ environments: [{ key: "prod", name: "正式" }], services: [{ key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }] }] }),
}));
import { App } from "./App";
import { setCurrentUserSubject } from "../data/client";
import { settle } from "../test-settle";
import { chooseIdentity } from "../test-account";
import { applicationEvents as applicationStream, serveIssueSnapshots } from "../test-stream";
import { openRecord, terminal } from "./test-pi-terminal";

vi.mock("./PiTerminal", () => import("./test-pi-terminal"));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let current: IssueDetail;
const agentStreams = () => EventSourceMock.instances.filter((source) => source.url.includes("/agent-stream"));
/** A reconnect after the page was hidden: both streams are released and reopened, and the list starts from a new snapshot. */
const reconnect = async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  hidden.mockRestore();
  await settle();
};
/** Changed summaries pushed by the server, stamped like snapshots. */
const push = async (changed: IssueExecutionItem[], removed: string[] = []) => {
  applicationStream().emit("issues", { changed: changed.map(api.stamp), removed });
  await settle();
};
const summary = (): IssueExecutionItem => {
  const { workspace, ...detail } = current;
  return { ...detail, workspaceStatus: workspace.status, agentRunning: current.agentRunning === true, resolvedAt: null };
};
beforeEach(() => {
  current = {
    workingDirectory: "/fixture/workspaces/issue",
    id: "ISSUE-20261109-001",
    title: "Sync fixture",
    description: "",
    editVersion: "a".repeat(64),
    priority: "p2",
    type: "smart_analysis",
    status: "pending",
    assignee: "Alice",
    assigneeSubject: "alice",
    reporterSubject: "reporter",
    ccSubjects: [],
    service: { key: "orders", name: "Orders" },
    environmentKey: "prod",
    revision: "",
    createdAt: "2026-11-09T00:00:00.000Z",
    updatedAt: "2026-11-09T00:00:00.000Z",
    workspaceStatus: "ready",
    agentRunning: false,
    resolvedAt: null,
    workspace: { status: "ready", sourceAvailable: false, runtimeReady: true, lastError: null, retryable: false },
    repositories: [],
    attachments: [],
    collaboratingServices: [],
    relatedIssues: [],
    scopeTransitions: [],
    ccRecipients: [],
  };
  api.list.mockImplementation(async () => [summary()]);
  api.detail.mockImplementation(async () => structuredClone(current));
  serveIssueSnapshots(async () => (await api.list()).map(api.stamp));
  EventSourceMock.instances.length = 0;
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
  setCurrentUserSubject(null);
});
async function open() {
  render(() => <App initialView="issues" />);
  await screen.findByRole("heading", { name: current.title });
  const stream = agentStreams().at(-1)!;
  replay(stream);
  await settle();
  return stream;
}
function replay(stream: EventSourceMock) {
  stream.emit("snapshot_ready", {
    terminalId: crypto.randomUUID(),
    agent: { provider: "test", model: "model", thinkingLevel: "medium" },
    footer: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costSource: null, latestCacheHitRate: null, contextPercent: null, contextWindow: 0, autoCompact: true },
    runState: current.agentRunning ? "running" : "idle",
    issueStatus: current.status,
    issueRevision: api.stampDetail(current).revision,
    sessionVersion: current.resetVersion ?? "unbound",
  });
}

it("finishes cleanup in both the conversation and details even when the business status stays pending", async () => {
  current.agentRunning = true;
  current.resetVersion = "b".repeat(64); // This conversation stays bound after cleanup.
  const stream = await open();
  expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();
  stream.emit("message", { id: "complete", event: { type: "issue_status", status: "complete" } });
  await settle();
  expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();
  current.agentRunning = false;
  stream.emit("message", { id: "idle", event: { type: "issue_run_state", state: "idle" } });
  // The details follow the pushed summary, not the conversation's events.
  expect(api.detail).toHaveBeenCalledOnce();
  await push([summary()]);
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "停止" })).toBeNull());
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
  expect(await screen.findByRole("button", { name: "重置" })).toHaveProperty("disabled", false);
});

it("updates queue metadata and the selected detail from a pushed summary without a status change", async () => {
  await open();
  current.title = "Renamed during execution";
  await push([summary()]);
  await screen.findByRole("heading", { name: current.title });
  expect(await within(screen.getByLabelText("工单队列")).findByText(current.title)).toBeTruthy();
});

it("reconciles a newer list change that arrived during a slow detail request", async () => {
  await open();
  const stale = structuredClone(current);
  let finishDetail!: (detail: IssueDetail) => void;
  api.detail.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishDetail = resolve;
      }),
  );
  current.revision = "first-change";
  await push([summary()]);
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  current.title = "Newer list during the detail request";
  await push([summary()]);
  const queue = within(screen.getByLabelText("工单队列"));
  await queue.findByText(current.title);
  expect(api.detail).toHaveBeenCalledTimes(2);
  finishDetail(stale);
  await screen.findByRole("heading", { name: current.title });
  expect(queue.queryByText(stale.title)).toBeNull();
  expect(api.detail).toHaveBeenCalledTimes(3);
});

it("opens the home list's first Issue showing its summary before its detail", async () => {
  render(() => <App />);
  await within(await screen.findByRole("list", { name: "未解决工单列表" })).findByText(current.title);
  const detail = deferred<IssueDetail>();
  api.detail.mockReturnValueOnce(detail.promise);
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  await waitFor(() => expect(api.detail).toHaveBeenCalledOnce());
  const preview = screen.getByRole("status", { name: "正在加载工单详情" });
  expect(preview.textContent).toContain(current.id);
  expect(preview.textContent).toContain(current.title);
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
  detail.resolve(structuredClone(current));
  await screen.findByRole("button", { name: "编辑工单" });
  expect(screen.queryByRole("status", { name: "正在加载工单详情" })).toBeNull();
});

it("says pushes are live only while the application stream is connected", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  expect(screen.getByText("实时更新").classList.contains("offline")).toBe(false);
  applicationStream().emit("error", {});
  expect((await screen.findByText("正在连接")).classList.contains("offline")).toBe(true);
});

it("keeps the verified workspace visible on return and withdraws it if the new detail read fails", async () => {
  current.description = "Last confirmed detail";
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  const detail = deferred<IssueDetail>();
  api.detail.mockReturnValueOnce(detail.promise);
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("heading", { name: current.title })).toBeTruthy();
  expect(screen.getByText(current.description)).toBeTruthy();
  detail.reject(new Error("detail_not_available"));
  const retry = await screen.findByRole("button", { name: "重试" });
  expect(screen.queryByText(current.description)).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
  fireEvent.click(retry);
  await screen.findByText(current.description);
});

it("shows the new summary instead of restoring a detail whose revision changed while away", async () => {
  current.description = "Old details";
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  current.title = "New summary";
  current.description = "New details";
  await push([summary()]);
  await within(screen.getByRole("list", { name: "未解决工单列表" })).findByText(current.title);
  const detail = deferred<IssueDetail>();
  api.detail.mockReturnValueOnce(detail.promise);
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  const preview = await screen.findByRole("status", { name: "正在加载工单详情" });
  expect(preview.textContent).toContain(current.title);
  expect(screen.queryByText("Old details")).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
  detail.resolve(structuredClone(current));
  await screen.findByText(current.description);
});

it("does not reuse a previous viewer's detail or publish their late response", async () => {
  current.description = "Alice's checked detail";
  window.history.replaceState(null, "", `/?issue=${current.id}`);
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  const old = deferred<IssueDetail>(),
    fresh = deferred<IssueDetail>();
  api.detail.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  await screen.findByText(current.description);
  // Both identities keep the same selection in the all-Issues scope.
  fireEvent.click(screen.getByLabelText("按范围筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "全部" }));
  await chooseIdentity("Bob");
  await screen.findByRole("status", { name: "正在加载工单详情" });
  old.resolve({ ...current, description: "Obsolete response" });
  await settle();
  expect(screen.queryByText("Obsolete response")).toBeNull();
  expect(screen.queryByText(current.description)).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
  fresh.resolve({ ...current, description: "New viewer's checked detail" });
  await screen.findByText("New viewer's checked detail");
});

it("releases a hidden document's stream and replays once on return without losing the draft", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const source = await open();
    (await terminal()).onDraft("unsent");
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(source.closed).toBe(true);
    source.emit("message", { id: "obsolete", event: { type: "issue_user", message: "Stale frame" } });
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(agentStreams()).toHaveLength(2);
    replay(agentStreams()[1]!);
    await settle();
    expect((await openRecord()).textContent).not.toContain("Stale frame");
    expect((await terminal()).draft).toBe("unsent");
  } finally {
    hidden.mockRestore();
  }
});

it("reloads the same selected Issue when returning from another page", async () => {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  current.description = "Changed while the workspace was closed";
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  expect(await screen.findByText(current.description)).toBeTruthy();
});

it("applies pushed changes to other Issues and refreshes a same-second detail edit while retaining unsent conversation text", async () => {
  await open();
  (await terminal()).onDraft("keep this draft");
  const other = { ...summary(), id: "ISSUE-20261109-002", title: "Another updated Issue", status: "open" as const };
  current.description = "External detail change";
  current.revision = "detail-edited";
  await push([summary(), other]);
  await within(screen.getByLabelText("工单队列")).findByText(other.title);
  await screen.findByText(current.description);
  expect((await terminal()).draft).toBe("keep this draft");
});

it("keeps the last queue and draft while disconnected, then replaces the list with the reconnect's snapshot", async () => {
  await open();
  (await terminal()).onDraft("unsent");
  const disconnected = applicationStream();
  disconnected.emit("error", {});
  expect(disconnected.closed).toBe(true);
  await settle();
  expect(within(screen.getByLabelText("工单队列")).getByText(current.title)).toBeTruthy();
  expect(screen.getByRole("heading", { name: current.title })).toBeTruthy();
  expect((await terminal()).draft).toBe("unsent");
  current.title = "Changed while disconnected";
  await reconnect();
  await within(screen.getByLabelText("工单队列")).findByText(current.title);
  await screen.findByRole("heading", { name: current.title });
  expect((await terminal()).draft).toBe("unsent");
});

it("shares one list between the queue and the homepage", async () => {
  await open();
  current.title = "Shared latest title";
  await push([summary()]);
  await within(screen.getByLabelText("工单队列")).findByText(current.title);
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await within(await screen.findByRole("list", { name: "未解决工单列表" })).findByText(current.title);
  expect(screen.getByRole("region", { name: "当前运营状态" })).toBeTruthy();
});

it("ignores a refresh from the old workspace after returning to the same Issue", async () => {
  await open();
  const old = structuredClone(current);
  let finish!: (detail: IssueDetail) => void;
  api.detail.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  current.revision = "changed";
  await push([summary()]);
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await screen.findByRole("heading", { name: "运营总览" });
  current.description = "Latest after return";
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  await screen.findByText(current.description);
  finish({ ...old, description: "Obsolete refresh" });
  await settle();
  expect(screen.queryByText("Obsolete refresh")).toBeNull();
  expect(screen.getByText(current.description)).toBeTruthy();
});

it("reports failed detail synchronization and retries on the next list change even when its summary is unchanged", async () => {
  await open();
  api.detail.mockRejectedValue(new Error("details_offline"));
  current.revision = "changed";
  await push([summary()]);
  await screen.findByText("工单详情刷新失败：details_offline");
  expect(screen.getByRole("heading", { name: current.title })).toBeTruthy();
  current.description = "Recovered details";
  api.detail.mockImplementation(async () => structuredClone(current));
  await push([{ ...summary(), id: "ISSUE-20261109-002", title: "Another Issue" }]);
  await screen.findByText(current.description);
  await waitFor(() => expect(screen.queryByText("工单详情刷新失败：details_offline")).toBeNull());
});

it("refreshes related Issue cards independently of the selected Issue and preserves an open editor", async () => {
  let related: IssueExecutionItem = { ...summary(), id: "ISSUE-20261109-002", title: "Related original" };
  current.relatedIssues = [related];
  api.list.mockImplementation(async () => [summary(), related]);
  await open();
  fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
  fireEvent.input(await screen.findByLabelText("编辑工单标题"), { target: { value: "unsaved title" } });
  const calls = api.detail.mock.calls.length;
  related = { ...related, title: "Related renamed", status: "resolved", assignee: "Bob", assigneeSubject: "bob" };
  current.relatedIssues = [related];
  await push([related]);
  await waitFor(() => expect(screen.getByRole("link", { name: `打开关联工单 ${related.id}` })).toHaveProperty("title", related.title));
  const card = screen.getByRole("link", { name: `打开关联工单 ${related.id}` });
  expect(within(card).getByText("已解决")).toBeTruthy();
  expect(within(card).getByText("Bob")).toBeTruthy();
  expect(screen.getByLabelText("编辑工单标题")).toHaveProperty("value", "unsaved title");
  expect(api.detail).toHaveBeenCalledTimes(calls + 1);
  await reconnect();
  expect(api.detail).toHaveBeenCalledTimes(calls + 1);
});

it("removes a disappeared related Issue without waiting for selected metadata to change", async () => {
  const related = { ...summary(), id: "ISSUE-20261109-002", title: "Related original" };
  current.relatedIssues = [related];
  api.list.mockResolvedValue([summary(), related]);
  await open();
  expect(screen.getByRole("link", { name: `打开关联工单 ${related.id}` })).toBeTruthy();
  current.relatedIssues = [];
  api.list.mockImplementation(async () => [summary()]);
  await push([], [related.id]);
  await waitFor(() => expect(screen.queryByRole("link", { name: `打开关联工单 ${related.id}` })).toBeNull());
});
