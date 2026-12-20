import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, expect, test, vi } from "vitest";

import { previewWorkspaceArtifacts, cleanWorkspaceArtifacts, loadWorkspaceUsage, loadWorkspaceStats, type IssueListItem, type WorkspaceStats } from "../data/client";
import { WorkspaceStorage } from "./WorkspaceStorage";
import { fakeStream } from "../test-stream";
import { settle } from "../test-settle";

vi.mock("./ApplicationResources", () => ({ useApplicationResources: () => ({ catalog: () => ({ environments: [{ key: "prod", name: "正式" }] }) }) }));
vi.mock("../data/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../data/client")>()),
  previewWorkspaceArtifacts: vi.fn<typeof previewWorkspaceArtifacts>(),
  cleanWorkspaceArtifacts: vi.fn<typeof cleanWorkspaceArtifacts>(),
  loadWorkspaceUsage: vi.fn<typeof loadWorkspaceUsage>(),
  loadWorkspaceStats: vi.fn<typeof import("../data/client").loadWorkspaceStats>(),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function issue(overrides: Partial<IssueListItem>): IssueListItem {
  return {
    id: "fixture",
    title: "Fixture",
    priority: "p1",
    type: "smart_analysis",
    status: "open",
    assignee: null,
    assigneeSubject: null,
    reporterSubject: "reporter",
    ccSubjects: [],
    service: { key: "orders", name: "Orders" },
    environmentKey: "prod",
    revision: "fixture:1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("distinguishes retained files from reclaim candidates and actual safety failures", async () => {
  const stats: WorkspaceStats = {
    sampledAt: "2026-10-25T08:00:00.000Z",
    sharedGitBytes: 3 * 1024,
    totalBytes: 17 * 1024,
    policy: {
      retentionHours: 168,
      highWaterBytes: 20 * 1024 ** 3,
      targetBytes: 16 * 1024 ** 3,
      maintenanceIntervalMinutes: 15,
    },
    workspaces: [
      {
        issueKey: "ISSUE-20261023-001",
        issueStatus: "open",
        workspaceStatus: "ready",
        resolvedAt: null,
        bytes: 1024,
        releasable: false,
        blockedReason: "workspace_not_development",
      },
      {
        issueKey: "ISSUE-20261023-002",
        issueStatus: "resolved",
        workspaceStatus: "stopped",
        resolvedAt: new Date().toISOString(),
        bytes: 1024,
        releasable: false,
        blockedReason: "workspace_released",
      },
      {
        issueKey: "ISSUE-20261023-003",
        issueStatus: "resolved",
        workspaceStatus: "ready",
        resolvedAt: new Date().toISOString(),
        bytes: 8 * 1024,
        releasable: true,
        blockedReason: null,
      },
      {
        issueKey: "ISSUE-20261023-004",
        issueStatus: "resolved",
        workspaceStatus: "failed",
        resolvedAt: new Date().toISOString(),
        bytes: 1024,
        releasable: false,
        blockedReason: "workspace_repository_missing",
      },
      ...["workspace_git_binding_invalid", "issue_runtime_entry_changed", "workspace_probe_timeout", "Command failed: git /private/example.git"].map(
        (blockedReason, index): WorkspaceStats["workspaces"][number] => ({
          issueKey: `ISSUE-20261024-${980 + index}`,
          issueStatus: "resolved",
          workspaceStatus: "failed",
          resolvedAt: new Date().toISOString(),
          bytes: 1024,
          releasable: false,
          blockedReason,
        }),
      ),
    ],
  };
  vi.mocked(loadWorkspaceStats).mockResolvedValue({ snapshot: stats, sampling: false, error: null });
  render(() => <WorkspaceStorage issues={[issue({ id: "ISSUE-20261023-001" })]} />);
  expect(await screen.findByText("只读工单，保留工作文件")).toBeTruthy();
  // The scope comes from the Issue list; an Issue missing from it falls back to its status.
  expect(within(screen.getByText("ISSUE-20261023-001").closest("tr")!).getByText("Orders · 正式")).toBeTruthy();
  expect(within(screen.getByText("ISSUE-20261023-002").closest("tr")!).getByText("已解决")).toBeTruthy();
  expect(screen.getByText("代码已释放，保留历史与文件")).toBeTruthy();
  expect(screen.getByText("仓库目录缺失")).toBeTruthy();
  expect(screen.getByText("Git 元数据链接失效").title).toContain("workspace_git_binding_invalid");
  expect(screen.getByText("运行视图引用已变化")).toBeTruthy();
  expect(screen.getByText("检查失败（workspace_probe_timeout）")).toBeTruthy();
  expect(screen.getByText("状态检查失败，请查看服务日志")).toBeTruthy();
  expect(screen.queryByText(/private\/example/)).toBeNull();
  const candidates = screen.getByText("回收候选占用").parentElement;
  expect(candidates).toBeTruthy();
  expect(within(candidates!).getByText("8.0 KB")).toBeTruthy();
  expect(screen.getByText("回收候选占用").title).toContain("实际释放量");
  expect(within(screen.getByText("工单目录占用").parentElement!).getByText("17 KB")).toBeTruthy();
  expect(within(screen.getByText("共享 Git 占用").parentElement!).getByText("3.0 KB")).toBeTruthy();
  expect(screen.getByText("回收触发线")).toBeTruthy();
});

test("storage reads once on mount and explicit sampling requests a background refresh", async () => {
  const stats: WorkspaceStats = {
    sampledAt: "2026-10-25T08:00:00.000Z",
    totalBytes: 0,
    sharedGitBytes: 0,
    policy: { retentionHours: 168, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 15 },
    workspaces: [],
  };
  vi.mocked(loadWorkspaceStats).mockResolvedValue({ snapshot: stats, sampling: false, error: null });
  render(() => <WorkspaceStorage issues={[]} />);
  await screen.findByText("当前没有占用空间的工单");
  expect(loadWorkspaceStats).toHaveBeenCalledTimes(1);
  expect(vi.mocked(loadWorkspaceStats).mock.calls[0]![1]).toBe(false);
  await waitFor(() => expect(screen.getByRole("button", { name: "重新采样" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "重新采样" }));
  await waitFor(() => expect(loadWorkspaceStats).toHaveBeenCalledTimes(2));
  expect(vi.mocked(loadWorkspaceStats).mock.calls[1]![1]).toBe(true);
});

test("storage failures can be retried without visiting another page", async () => {
  vi.mocked(loadWorkspaceStats)
    .mockRejectedValueOnce(new Error("stats_unavailable"))
    .mockResolvedValue({
      sampling: false,
      error: null,
      snapshot: {
        sampledAt: "2026-10-25T08:00:00.000Z",
        totalBytes: 0,
        sharedGitBytes: 0,
        policy: { retentionHours: null, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 0 },
        workspaces: [],
      },
    });
  render(() => <WorkspaceStorage issues={[]} />);
  expect((await screen.findByRole("alert")).textContent).toContain("stats_unavailable");
  await waitFor(() => expect(screen.getByRole("button", { name: "重新采样" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "重新采样" }));
  await screen.findByText("当前没有占用空间的工单");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("resource statistics follow pushed sampling activity and reconnects, and keep snapshots through failures", async () => {
  const feed = fakeStream();
  const stats: WorkspaceStats = {
    sampledAt: "2026-11-13T00:00:00Z",
    totalBytes: 8192,
    sharedGitBytes: 0,
    policy: { retentionHours: 168, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 15 },
    workspaces: [],
  };
  vi.mocked(loadWorkspaceStats)
    .mockResolvedValueOnce({ snapshot: null, sampling: true, error: null })
    .mockResolvedValueOnce({ snapshot: stats, sampling: false, error: null })
    .mockResolvedValueOnce({ snapshot: stats, sampling: true, error: null })
    .mockResolvedValueOnce({ snapshot: stats, sampling: false, error: "workspace_statistics_failed" })
    .mockRejectedValueOnce(new Error("network_failed"))
    .mockResolvedValue({ snapshot: { ...stats, totalBytes: 16384 }, sampling: false, error: null });
  const view = render(() => <WorkspaceStorage issues={[]} stream={feed.stream} />);
  await screen.findByText("后台采样中，完成后自动更新");
  expect(screen.getByRole("button", { name: "重新采样" })).toHaveProperty("disabled", true);
  feed.workspaceStats();
  await screen.findByText("8.0 KB");
  await waitFor(() => expect(screen.getByRole("button", { name: "重新采样" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "重新采样" }));
  await screen.findByText("后台采样中，完成后自动更新");
  expect(screen.getByText("8.0 KB")).toBeTruthy();
  feed.workspaceStats();
  expect((await screen.findByRole("alert")).textContent).toContain("已保留上次结果");
  expect(screen.getByText("8.0 KB")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("button", { name: "重新采样" })).toHaveProperty("disabled", false));
  feed.workspaceStats();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("network_failed"));
  expect(screen.getByText("8.0 KB")).toBeTruthy();
  expect(loadWorkspaceStats).toHaveBeenCalledTimes(5);
  // A reconnect (after the page was hidden, for example) re-reads once its snapshot makes pushes live again.
  feed.setLive(false);
  feed.snapshot([]);
  await screen.findByText("16 KB");
  expect(screen.queryByRole("alert")).toBeNull();
  // An unmounted view stops listening.
  view.unmount();
  expect(feed.listeners.size).toBe(0);
  feed.workspaceStats();
  await settle();
  expect(loadWorkspaceStats).toHaveBeenCalledTimes(6);
});

test("retention starts at resolution and old Issue keys do not imply eligibility", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-15T18:30:00Z"));
  const resolvedAt = new Date().toISOString();
  vi.mocked(loadWorkspaceStats).mockResolvedValue({
    sampling: false,
    error: null,
    snapshot: {
      sampledAt: resolvedAt,
      totalBytes: 8192,
      sharedGitBytes: 0,
      policy: { retentionHours: 168, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 15 },
      workspaces: [{ issueKey: "ISSUE-20260101-001", issueStatus: "resolved", workspaceStatus: "ready", resolvedAt, bytes: 8192, releasable: true, blockedReason: null }],
    },
  });
  render(() => <WorkspaceStorage issues={[]} />);
  // Resolution is already November 16 in the configured Asia/Shanghai time zone.
  expect(await screen.findByText("保留至 2026/11/23")).toBeTruthy();
});

test("usage details show totals without a cleanup preview or selection", async () => {
  const key = "ISSUE-20261220-100";
  vi.mocked(loadWorkspaceStats).mockResolvedValue({
    sampling: false,
    error: null,
    snapshot: {
      sampledAt: "2026-12-20T08:00:00.000Z",
      totalBytes: 8192,
      sharedGitBytes: 0,
      policy: { retentionHours: null, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 15 },
      workspaces: [{ issueKey: key, issueStatus: "open", workspaceStatus: "ready", resolvedAt: null, bytes: 8192, releasable: false, blockedReason: "workspace_not_development" }],
    },
  });
  vi.mocked(loadWorkspaceUsage).mockRejectedValueOnce(new Error("stats_unavailable")).mockResolvedValue({ files: 6144, packages: 2048, git: 0, attachments: 0, sessions: 0, code: 0 });
  render(() => <WorkspaceStorage issues={[]} />);
  const trigger = await screen.findByRole("button", { name: /查看 ISSUE-20261220-100 的占用明细/ });
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("stats_unavailable");
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const signal = vi.mocked(loadWorkspaceUsage).mock.calls[0]![1];
  expect(signal.aborted).toBe(true);
  fireEvent.click(trigger);
  const dialog = within(await screen.findByRole("dialog"));
  expect((await dialog.findByText("工作文件及其他")).parentElement?.textContent).toContain("6.0 KB");
  expect(dialog.getByText("依赖与缓存").parentElement?.textContent).toContain("2.0 KB");
  expect(dialog.queryByText("附件")).toBeNull();
  expect(dialog.queryByRole("checkbox")).toBeNull();
  expect(loadWorkspaceUsage).toHaveBeenCalledWith(key, expect.any(AbortSignal));
  expect(previewWorkspaceArtifacts).not.toHaveBeenCalled();
  expect(cleanWorkspaceArtifacts).not.toHaveBeenCalled();
});

test("one storage action previews all Issues, allows selective cleanup and all selections after a conflict", async () => {
  const key = "ISSUE-20261220-100";
  const stats: WorkspaceStats = {
    sampledAt: "2026-12-20T08:00:00.000Z",
    totalBytes: 8192,
    sharedGitBytes: 0,
    policy: { retentionHours: 168, highWaterBytes: 0, targetBytes: 0, maintenanceIntervalMinutes: 15 },
    workspaces: [{ issueKey: key, issueStatus: "open", workspaceStatus: "ready", resolvedAt: null, bytes: 8192, releasable: false, blockedReason: "issue_not_resolved" }],
  };
  vi.mocked(loadWorkspaceStats).mockResolvedValue({ snapshot: stats, sampling: false, error: null });
  vi.mocked(previewWorkspaceArtifacts).mockResolvedValue({
    skipped: [{ issueKey: "ISSUE-20261220-102", reason: "issue_already_running" }],
    artifacts: [
      { issueKey: key, path: "orders/target", fileCount: 1, bytes: 4096, token: "output" },
      { issueKey: "ISSUE-20261220-101", path: ".maven-cache", fileCount: 3, bytes: 4096, token: "cache" },
    ],
  });
  vi.mocked(cleanWorkspaceArtifacts).mockRejectedValueOnce(new Error("workspace_artifacts_changed")).mockResolvedValue({ releasedBytes: 8192, removed: 4 });
  render(() => <WorkspaceStorage issues={[]} />);
  await screen.findByText(key);
  const actions = screen.getByRole("button", { name: "重新采样" }).parentElement!;
  expect(screen.getAllByRole("button", { name: /清理空间/ })).toHaveLength(1);
  fireEvent.click(within(actions).getByRole("button", { name: "清理空间" }));
  await screen.findByText("orders/target");
  expect(screen.getByText(/可清理约 8.0 KB/).textContent).toContain("保留工作文件");
  expect(screen.getByRole("button", { name: "清理所选" })).toHaveProperty("disabled", true);
  expect(cleanWorkspaceArtifacts).not.toHaveBeenCalled();
  expect(screen.getByText("已跳过 1 张工单")).toBeTruthy();
  expect(screen.getByText("ISSUE-20261220-101")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "全选" }));
  await waitFor(() => expect(screen.getAllByRole("checkbox").every((el) => (el as HTMLInputElement).checked)).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "取消全选" }));
  await waitFor(() => expect(screen.getAllByRole("checkbox").some((el) => (el as HTMLInputElement).checked)).toBe(false));
  const choose = async () => {
    fireEvent.click(await screen.findByRole("checkbox", { name: /orders\/target/ }));
    fireEvent.click(await screen.findByRole("button", { name: /清理约/ }));
  };
  await choose();
  await screen.findByText(/文件或工单已变化/);
  expect(cleanWorkspaceArtifacts).toHaveBeenCalledWith([{ issueKey: key, token: "output" }], expect.any(AbortSignal));
  fireEvent.click(screen.getByRole("button", { name: "重新预览" }));
  fireEvent.click(await screen.findByRole("button", { name: "全选" }));
  fireEvent.click(await screen.findByRole("button", { name: /清理约/ }));
  await screen.findByText(/已清理 4 个文件/);
  expect(cleanWorkspaceArtifacts).toHaveBeenLastCalledWith(
    [
      { issueKey: key, token: "output" },
      { issueKey: "ISSUE-20261220-101", token: "cache" },
    ],
    expect.any(AbortSignal),
  );
  expect(previewWorkspaceArtifacts).toHaveBeenCalledTimes(2);
  expect(loadWorkspaceStats).toHaveBeenCalledTimes(2);
});
