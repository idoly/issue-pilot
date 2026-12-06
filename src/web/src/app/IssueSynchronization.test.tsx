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
  return { list: vi.fn<typeof import("../data/client").listIssues>(), detail: vi.fn<typeof import("../data/client").getIssue>(), stamp, stampDetail };
});
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  listIssues: async (signal?: AbortSignal) => (await api.list(signal)).map(api.stamp),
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

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let current: IssueDetail;
/** The page's open application stream; conversation streams are separate EventSources. */
const applicationStream = () => EventSourceMock.instances.filter((source) => source.url === "/api/events" && !source.closed).at(-1)!;
const agentStreams = () => EventSourceMock.instances.filter((source) => source.url.includes("/agent-stream"));
/** A reconnect: the page re-reads the list, as after any gap in pushed changes. */
const reread = async () => {
  applicationStream().emit("ready");
  await settle();
};
/** Changed summaries pushed by the server, stamped like list reads. */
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
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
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
  stream.emit("snapshot_ready", {
    agent: { provider: "test", model: "model", thinkingLevel: "medium" },
    footer: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costSource: null, latestCacheHitRate: null, contextPercent: null, contextWindow: 0, autoCompact: true },
    runState: current.agentRunning ? "running" : "idle",
    issueStatus: current.status,
    issueRevision: api.stampDetail(current).revision,
  });
  return stream;
}

it("finishes cleanup in both the conversation and details even when the business status stays pending", async () => {
  current.agentRunning = true;
  current.resetVersion = "b".repeat(64); // This conversation stays bound after cleanup.
  const stream = await open();
  expect(screen.getByTitle("中断当前处理并取消后续排队，保留未发送草稿")).toBeTruthy();
  stream.emit("message", { id: "complete", event: { type: "issue_status", status: "complete" } });
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  expect(screen.getByTitle("中断当前处理并取消后续排队，保留未发送草稿")).toBeTruthy();
  current.agentRunning = false;
  stream.emit("message", { id: "idle", event: { type: "issue_run_state", state: "idle" } });
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.queryByText(/Esc 中断/)).toBeNull());
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
  expect(await screen.findByRole("button", { name: "重置" })).toHaveProperty("disabled", false);
});

it("updates queue metadata after an Agent refresh without requiring a status change", async () => {
  const stream = await open();
  current.title = "Renamed during execution";
  stream.emit("message", { id: "workspace", event: { type: "tool_execution_end", toolCallId: "workspace", toolName: "workspace", result: { content: [] }, isError: false } });
  await screen.findByRole("heading", { name: current.title });
  expect(await within(screen.getByLabelText("工单队列")).findByText(current.title)).toBeTruthy();
});

it("updates the queue from selected details and ignores an older delayed list row", async () => {
  const stream = await open();
  const stale = summary();
  let finishList!: (items: IssueExecutionItem[]) => void;
  api.list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishList = resolve;
      }),
  );
  current.title = "New detail while queue request is pending";
  stream.emit("message", { id: "workspace", event: { type: "tool_execution_end", toolCallId: "workspace", toolName: "workspace", result: { content: [] }, isError: false } });
  await screen.findByRole("heading", { name: current.title });
  const queue = within(screen.getByLabelText("工单队列"));
  expect(queue.getByText(current.title)).toBeTruthy();
  const other = { ...stale, id: "ISSUE-20261109-002", title: "Another row from the list" };
  finishList([stale, other]);
  await queue.findByText(other.title);
  expect(queue.getByText(current.title)).toBeTruthy();
  expect(queue.queryByText(stale.title)).toBeNull();
});

it("reconciles a newer list change that arrived during a slow detail request", async () => {
  const stream = await open();
  const stale = structuredClone(current);
  let finishDetail!: (detail: IssueDetail) => void;
  api.detail.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishDetail = resolve;
      }),
  );
  stream.emit("message", { id: "slow", event: { type: "issue_status", status: "complete" } });
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2));
  current.title = "Newer list during the detail request";
  await push([summary()]);
  const queue = within(screen.getByLabelText("工单队列"));
  await queue.findByText(current.title);
  finishDetail(stale);
  await screen.findByRole("heading", { name: current.title });
  expect(queue.queryByText(stale.title)).toBeNull();
  expect(api.detail).toHaveBeenCalledTimes(3);
});

it("opens the home list's first Issue while a sample is in flight, showing its summary before detail", async () => {
  render(() => <App />);
  await within(await screen.findByRole("list", { name: "待处理工单" })).findByText(current.title);
  const sample = deferred<IssueExecutionItem[]>();
  const detail = deferred<IssueDetail>();
  api.list.mockReturnValueOnce(sample.promise);
  applicationStream().emit("ready");
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  const signal = api.list.mock.calls[1]![0];
  api.detail.mockReturnValueOnce(detail.promise);
  fireEvent.click(screen.getByRole("radio", { name: "工单" }));
  await waitFor(() => expect(api.detail).toHaveBeenCalledOnce());
  expect(signal?.aborted).toBe(false);
  expect(api.list).toHaveBeenCalledTimes(2);
  const preview = screen.getByRole("status", { name: "正在加载工单详情" });
  expect(preview.textContent).toContain(current.id);
  expect(preview.textContent).toContain(current.title);
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
  detail.resolve(structuredClone(current));
  await screen.findByRole("button", { name: "编辑工单" });
  sample.resolve([summary()]);
  await settle();
  expect(screen.queryByRole("status", { name: "正在加载工单详情" })).toBeNull();
});

it("says pushes are live only while the application stream is connected", async () => {
  await open();
  applicationStream().emit("ready", {});
  await settle();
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
  await within(screen.getByRole("list", { name: "待处理工单" })).findByText(current.title);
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
    fireEvent.input(screen.getByLabelText("发送给 Agent"), { target: { value: "unsent" } });
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(source.closed).toBe(true);
    source.emit("message", { id: "obsolete", event: { type: "issue_user", message: "Stale frame" } });
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(agentStreams()).toHaveLength(2);
    expect(screen.queryByText("Stale frame")).toBeNull();
    expect(screen.getByLabelText("发送给 Agent")).toHaveProperty("value", "unsent");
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
  fireEvent.input(screen.getByLabelText("发送给 Agent"), { target: { value: "keep this draft" } });
  const other = { ...summary(), id: "ISSUE-20261109-002", title: "Another updated Issue", status: "open" as const };
  current.description = "External detail change";
  current.revision = "detail-edited";
  const calls = api.list.mock.calls.length;
  await push([summary(), other]);
  expect(api.list).toHaveBeenCalledTimes(calls);
  await within(screen.getByLabelText("工单队列")).findByText(other.title);
  await screen.findByText(current.description);
  expect(screen.getByLabelText("发送给 Agent")).toHaveProperty("value", "keep this draft");
});

it("keeps the last queue and draft visible when a reconnect re-read fails, then recovers", async () => {
  await open();
  fireEvent.input(screen.getByLabelText("发送给 Agent"), { target: { value: "unsent" } });
  api.list.mockRejectedValueOnce(new Error("list_offline"));
  await reread();
  await screen.findByText("list_offline");
  expect(within(screen.getByLabelText("工单队列")).getByText(current.title)).toBeTruthy();
  expect(screen.getByRole("heading", { name: current.title })).toBeTruthy();
  expect(screen.getByLabelText("发送给 Agent")).toHaveProperty("value", "unsent");
  await reread();
  await waitFor(() => expect(screen.queryByText("list_offline")).toBeNull());
});

it("keeps one snapshot across the queue and homepage while a fresh sample is pending", async () => {
  const stream = await open();
  current.title = "Shared latest title";
  stream.emit("message", { id: "workspace", event: { type: "tool_execution_end", toolCallId: "workspace", toolName: "workspace", result: { content: [] }, isError: false } });
  await within(screen.getByLabelText("工单队列")).findByText(current.title);
  let finish!: () => void;
  api.list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([summary()]);
      }),
  );
  applicationStream().emit("ready");
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("radio", { name: "首页" }));
  await within(await screen.findByRole("list", { name: "待处理工单" })).findByText(current.title);
  expect(screen.getByRole("region", { name: "当前运营状态" })).toBeTruthy();
  finish();
});

it("ignores a refresh from the old workspace after returning to the same Issue", async () => {
  const stream = await open();
  const old = structuredClone(current);
  let finish!: (detail: IssueDetail) => void;
  api.detail.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  stream.emit("message", { id: "old", event: { type: "issue_status", status: "complete" } });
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

it("reports failed detail synchronization and retries on the next re-read even when summary fields are unchanged", async () => {
  const stream = await open();
  api.detail.mockRejectedValue(new Error("details_offline"));
  stream.emit("message", { id: "workspace", event: { type: "tool_execution_end", toolCallId: "workspace", toolName: "workspace", result: { content: [] }, isError: false } });
  await screen.findByText("工单详情刷新失败：details_offline");
  expect(screen.getByRole("heading", { name: current.title })).toBeTruthy();
  current.description = "Recovered details";
  api.detail.mockImplementation(async () => structuredClone(current));
  await reread();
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
  await reread();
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
