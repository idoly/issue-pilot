import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import type { IssueDetail, IssueScopeTransitionPlan } from "../data/client";

const state = vi.hoisted(() => ({
  apply: vi.fn<typeof import("../data/client").applyIssueScopeTransition>(),
  plan: vi.fn<typeof import("../data/client").planIssueScopeTransition>(),
  create: vi.fn<typeof import("../data/client").createIssue>(),
  /** The summaries the application stream's snapshot lists. */
  list: vi.fn<() => Promise<import("../data/client").IssueExecutionItem[]>>(),
  retry: vi.fn<typeof import("../data/client").retryIssue>(),
  approve: vi.fn<typeof import("../data/client").approveIssue>(),
  update: vi.fn<typeof import("../data/client").updateIssue>(),
  user: () => ({ subject: "developer", role: "developer" }),
  /** Version tests add development deployments without widening the scope-transition targets of other tests. */
  extraServices: [] as Array<{ key: string; name: string; deployments: Array<{ environmentKey: string }> }>,
}));
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  listIssueWorkFiles: vi.fn<typeof import("../data/client").listIssueWorkFiles>(async () => []),
  planIssueScopeTransition: state.plan,
  applyIssueScopeTransition: state.apply,
  createIssue: state.create,
  retryIssue: state.retry,
  approveIssue: state.approve,
  updateIssue: state.update,
}));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: () => state.user(),
    people: () => [],
    peopleError: () => "",
    catalog: () => ({
      environments: [
        { key: "prod", name: "正式" },
        { key: "test", name: "测试" },
      ],
      services: [
        { key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }, { environmentKey: "test" }] },
        { key: "inventory", name: "Inventory", deployments: [{ environmentKey: "test" }] },
        ...state.extraServices,
      ],
    }),
  }),
}));
import { IssueWorkspace } from "./IssueWorkspace";
import { settle } from "../test-settle";
import { createIssueList } from "./issue-list";
import { fakeStream } from "../test-stream";

/** An idle shared list: tests that need relation candidates mount their own active list. */
function Workspace(props: Omit<Parameters<typeof IssueWorkspace>[0], "issueList">) {
  const issueList = createIssueList(fakeStream().stream);
  return <IssueWorkspace {...props} issueList={issueList} />;
}

const issue: IssueDetail = {
  versionName: null,
  parentId: null,
  dependsOn: [],
  contentRevision: 0,
  approval: null,
  editVersion: "a".repeat(64),
  id: "ISSUE-20261018-001",
  title: "Synthetic scope",
  description: "",
  priority: "p2",
  type: "smart_analysis",
  status: "pending",
  assignee: null,
  assigneeSubject: null,
  reporterSubject: "reporter",
  ccSubjects: [],
  service: { key: "orders", name: "Orders" },
  environmentKey: "prod",
  revision: "ISSUE-20261018-001:1",
  createdAt: "2026-10-18T00:00:00Z",
  updatedAt: "2026-10-18T00:00:00Z",
  workspaceStatus: "ready",
  agentRunning: false,
  resolvedAt: null,
  repositories: [],
  workingDirectory: "/fixture/workspaces/issue",
  workspace: { status: "ready", sourceAvailable: false, runtimeReady: true, lastError: null, retryable: false },
  attachments: [],
  collaboratingServices: [],
  relatedIssues: [],
  scopeTransitions: [],
  ccRecipients: [],
};
function plan(current: boolean): IssueScopeTransitionPlan {
  return {
    planHash: `sha256:${"a".repeat(64)}`,
    expectedIssueUpdatedAt: issue.updatedAt,
    action: "rebind_read_only",
    current: { service: issue.service, workMode: "production_analysis", repositoryAccess: "read" },
    target: { service: current ? { key: "inventory", name: "Inventory" } : issue.service, workMode: current ? "test_analysis" : "production_analysis", repositoryAccess: "read" },
    repositories: { retained: [], removed: [], added: [{ name: current ? "current-plan-repository" : "stale-plan-repository", url: "https://example.test/repo.git", baseBranch: "main" }] },
    branch: null,
    session: { closeCurrent: true, preserveConversation: true },
    preserved: ["attachments", "conversation"],
    warnings: [],
  };
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  state.user = () => ({ subject: "developer", role: "developer" });
  state.extraServices = [];
});

it("does not repeat a committed scope change while refreshing or after refresh failure", async () => {
  let failRefresh!: (error: Error) => void;
  const onUpdated = vi.fn<() => Promise<void>>(
    () =>
      new Promise<void>((_resolve, reject) => {
        failRefresh = reject;
      }),
  );
  state.list.mockResolvedValue([]);
  state.plan.mockResolvedValue(plan(true));
  render(() => <Workspace issue={issue} onOpenSource={() => {}} onUpdated={onUpdated} onCreatedFollowUp={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "变更处理范围" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "预检变更" }));
  const submit = await dialog.findByRole("button", { name: "确认变更" });
  await waitFor(() => expect(submit).toHaveProperty("disabled", false));
  fireEvent.click(submit);
  await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
  const lockedDuringRefresh = (submit as HTMLButtonElement).disabled;
  failRefresh(new Error("offline"));
  await dialog.findByRole("alert");
  expect(lockedDuringRefresh).toBe(true);
  expect(submit).toHaveProperty("disabled", true);
  expect(dialog.getByRole("button", { name: "关闭弹窗" })).toHaveProperty("disabled", false);
  expect(state.apply).toHaveBeenCalledOnce();
});

it("explains why queued intent from an earlier scope was not replayed", () => {
  const failed: IssueDetail = { ...issue, status: "open", workspace: { ...issue.workspace, status: "failed", retryable: true, lastError: "agent_message_scope_changed" } };
  render(() => <Workspace issue={failed} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  expect(screen.getByRole("alert").textContent).toBe("历史排队消息的处理范围已变更，已停止恢复。请核对历史输入后重试，或按当前范围重新发送。");
  expect(screen.getByRole("button", { name: "重试处理" })).toBeTruthy();
});

it.each([
  ["model_response_failed", "模型响应中断，处理未完成。已有对话和文件已保留，请核对结果后重试处理。"],
  ["model_response_idle_timeout", "等待模型输出超时，本轮已停止。请先核对已完成的操作，再决定是否重试。"],
  ["model_compaction_timeout", "上下文压缩超时，本轮已停止。已有对话和文件已保留，请先核对已完成的操作。"],
])("explains %s and offers an explicit retry", (code, message) => {
  const failed: IssueDetail = { ...issue, status: "open", workspaceStatus: "failed", workspace: { ...issue.workspace, status: "failed", retryable: true, lastError: code } };
  render(() => <Workspace issue={failed} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  expect(screen.getByRole("alert").textContent).toBe(message);
  // The failed round stays visible in the header instead of the plain "open" business status.
  expect(document.querySelector(".issue-heading-meta .ui-badge")!.textContent).toBe("执行失败");
  expect(screen.getByRole("button", { name: "重试处理" })).toBeTruthy();
  expect(screen.queryByText("确认解决")).toBeNull();
});

it("shows related Issue handler, status, service and environment with a navigable card", async () => {
  const open = vi.fn<NonNullable<Parameters<typeof import("./IssueWorkspace").IssueWorkspace>[0]["onOpenIssue"]>>();
  const related = { ...issue, id: "ISSUE-20261017-002", assignee: "处理人甲", assigneeSubject: "handler", workspaceStatus: "ready" as const, agentRunning: false, resolvedAt: null };
  const unassigned = { ...related, id: "ISSUE-20261017-003", assignee: null, assigneeSubject: null };
  const detailed = { ...issue, description: "[诊断日志](work/diagnostics.log)", relatedIssues: [related, unassigned] };
  render(() => <Workspace issue={detailed} onOpenIssue={open} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  const link = screen.getByRole("link", { name: `打开关联工单 ${related.id}` });
  expect(link.getAttribute("href")).toBe(`/?issue=${related.id}`);
  expect(within(link).getByText("处理人甲")).toBeTruthy();
  expect(within(link).getByText("待确认")).toBeTruthy();
  expect(within(link).getByText("Orders")).toBeTruthy();
  expect(within(link).getByText("正式")).toBeTruthy();
  expect(within(link).queryByText(related.title)).toBeNull();
  expect(link.getAttribute("title")).toBe(related.title);
  expect(link.querySelectorAll("[title]")).toHaveLength(0);
  expect(within(screen.getByRole("link", { name: `打开关联工单 ${unassigned.id}` })).getByText("未分配")).toBeTruthy();
  expect(screen.getByRole("link", { name: "诊断日志" }).getAttribute("href")).toBe(`/api/issues/${issue.id}/files/download?path=${encodeURIComponent("work/diagnostics.log")}`);
  fireEvent.click(link);
  expect(open).toHaveBeenCalledWith(related.id);
});

it("places attachments immediately after the Issue header", () => {
  render(() => <Workspace issue={issue} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  const header = document.querySelector(".issue-header")!;
  expect(header.nextElementSibling?.getAttribute("aria-labelledby")).toBe("attachments-title");
});

it("opens a committed follow-up by key instead of offering a second create", async () => {
  const { IssueCreatedError } = await import("../../../issues/creation-receipt");
  const key = "ISSUE-20261126-123";
  state.create.mockRejectedValueOnce(new IssueCreatedError("issue_created_summary_unavailable", key));
  const development: IssueDetail = { ...issue, environmentKey: "dev", type: "defect_fix", workspace: { ...issue.workspace, sourceAvailable: true } };
  render(() => <Workspace issue={development} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "创建正式跟进" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "创建正式跟进工单" })).getByRole("button", { name: "创建并关联" }));
  const notice = await screen.findByRole("dialog", { name: "工单已创建" });
  expect(within(notice).getByRole("link").getAttribute("href")).toBe(`/?issue=${key}`);
  expect(screen.queryByRole("button", { name: "创建并关联" })).toBeNull();
  expect(state.create).toHaveBeenCalledOnce();
});

for (const change of ["unmount", "subject", "role"] as const)
  it(`does not navigate to an old follow-up after ${change}`, async () => {
    let finish!: () => void;
    state.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...issue, id: "ISSUE-20261018-999", workspaceStatus: "ready", agentRunning: false, resolvedAt: null });
        }),
    );
    const created = vi.fn<NonNullable<Parameters<typeof import("./IssueWorkspace").IssueWorkspace>[0]["onCreatedFollowUp"]>>();
    const development: IssueDetail = { ...issue, environmentKey: "dev", type: "defect_fix", workspace: { ...issue.workspace, sourceAvailable: true } };
    const [user, setUser] = createSignal({ subject: "developer", role: "developer" });
    state.user = user;
    const view = render(() => <Workspace issue={development} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={created} />);
    fireEvent.click(screen.getByRole("button", { name: "创建正式跟进" }));
    const dialog = await screen.findByRole("dialog", { name: "创建正式跟进工单" });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建并关联" }));
    await waitFor(() => expect(state.create).toHaveBeenCalledOnce());
    if (change === "unmount") view.unmount();
    else setUser(change === "subject" ? { subject: "other", role: "developer" } : { subject: "developer", role: "product" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建正式跟进工单" })).toBeNull());
    finish();
    await settle();
    expect(created).not.toHaveBeenCalled();
  });

it("offers previews for supported attachments", async () => {
  const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"result":"previewed-json"}'));
  vi.stubGlobal("fetch", fetchMock);
  const detailed: IssueDetail = {
    ...issue,
    attachments: [
      { id: "text", fileName: "results.json", storedFileName: "results.json", mediaType: "application/json", size: 30, sha256: "a".repeat(64), createdAt: new Date().toISOString() },
      {
        id: "workbook",
        fileName: "input.xlsx",
        storedFileName: "input.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size: 512,
        sha256: "a".repeat(64),
        createdAt: new Date().toISOString(),
      },
      { id: "image", fileName: "image.png", storedFileName: "image.png", mediaType: "image/png", size: 512, sha256: "a".repeat(64), createdAt: new Date().toISOString() },
      { id: "archive", fileName: "archive.zip", storedFileName: "archive.zip", mediaType: "application/zip", size: 512, sha256: "a".repeat(64), createdAt: new Date().toISOString() },
    ],
  };
  render(() => <Workspace issue={detailed} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  for (const fileName of ["input.xlsx", "archive.zip"]) {
    expect(screen.queryByRole("button", { name: `预览 ${fileName}` })).toBeNull();
    expect(screen.getByRole("link", { name: `下载 ${fileName}` })).toBeTruthy();
  }
  expect(screen.getByRole("button", { name: "预览 image.png" })).toBeTruthy();
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "预览 results.json" }));
  await screen.findByText(/previewed-json/);
  expect(screen.getByRole("dialog", { name: "results.json" })).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledOnce();
});

for (const outcome of ["success", "failure"] as const)
  it(`ignores a scope plan's ${outcome} after the target changes`, async () => {
    let finish!: () => void;
    state.plan.mockImplementationOnce(
      () =>
        new Promise<IssueScopeTransitionPlan>((resolve, reject) => {
          finish = outcome === "success" ? () => resolve(plan(false)) : () => reject(new Error("stale_plan_failed"));
        }),
    );
    state.plan.mockResolvedValueOnce(plan(true));
    render(() => <Workspace issue={issue} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "变更处理范围" }));
      const dialog = await screen.findByRole("dialog", { name: "变更处理范围" });
      fireEvent.click(within(dialog).getByRole("button", { name: "预检变更" }));
      await waitFor(() => expect(state.plan).toHaveBeenCalledOnce());
      fireEvent.click(within(dialog).getByLabelText("目标处理方式"));
      fireEvent.click(await screen.findByRole("option", { name: "测试问题调查" }));
      fireEvent.click(within(dialog).getByLabelText("目标服务"));
      fireEvent.click(await screen.findByRole("option", { name: "Inventory" }));
      finish();
      await settle();
      expect(within(dialog).queryByRole("region", { name: "范围变更预览" })).toBeNull();
      expect(screen.queryByText("stale_plan_failed")).toBeNull();
      const button = within(dialog).getByRole("button", { name: "预检变更" });
      await waitFor(() => expect(button).toHaveProperty("disabled", false));
      fireEvent.click(button);
      await within(dialog).findByText("新增 · current-plan-repository");
      expect(state.plan).toHaveBeenLastCalledWith(issue.id, { serviceKey: "inventory", workMode: "test_analysis" }, expect.any(AbortSignal));
    } finally {
      finish?.();
    }
  });

it("refuses relation additions in the edit dialog without a prepared runtime view", async () => {
  const existing = { ...issue, id: "ISSUE-20261017-001", workspaceStatus: "ready" as const, agentRunning: false, resolvedAt: null };
  const candidate = { ...issue, id: "ISSUE-20261017-002", workspaceStatus: "ready" as const, agentRunning: false, resolvedAt: null };
  state.list.mockResolvedValue([existing, candidate]);
  const fetchMock = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetchMock);
  render(() => {
    const issueList = snapshotIssueList();
    return (
      <IssueWorkspace
        issue={{ ...issue, relatedIssues: [existing], workspace: { ...issue.workspace, runtimeReady: false, lastError: null } }}
        issueList={issueList}
        onOpenSource={() => {}}
        onUpdated={async () => {}}
        onCreatedFollowUp={() => {}}
      />
    );
  });
  await waitFor(() => expect(state.list).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
  const dialog = await screen.findByRole("dialog", { name: "编辑工单" });
  const selector = await waitFor(() => within(dialog).getByLabelText("编辑关联工单"));
  fireEvent.click(selector);
  fireEvent.click(within(await screen.findByRole("listbox")).getByText(/ISSUE-20261017-002/));
  await waitFor(() => expect(selector.closest(".ui-select")?.textContent).toContain("ISSUE-20261017-002"));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("工作区尚未就绪");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("offers a read-only scope rebind on a resolved Issue but hides editing", () => {
  const resolved: IssueDetail = { ...issue, status: "resolved", resolvedAt: "2026-10-19T00:00:00Z", workspace: { ...issue.workspace, status: "stopped" } };
  render(() => <Workspace issue={resolved} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  expect(screen.getByRole("button", { name: "变更处理范围" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();
});

it("shows a readable message instead of a raw retry error code", async () => {
  const failed: IssueDetail = { ...issue, status: "open", workspace: { ...issue.workspace, status: "failed", retryable: true } };
  state.retry.mockRejectedValueOnce(new Error("issue_not_retryable"));
  render(() => <Workspace issue={failed} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "重试处理" }));
  await screen.findByText("工单当前无需重试，请刷新查看最新状态。");
  expect(screen.queryByText("issue_not_retryable")).toBeNull();
});

/** A version v8.6.0 on srm + oms with three children; the third depends on the first. */
function versionFixture() {
  const approval = (state: "pending" | "approved" | "stale") => ({
    state,
    by: state === "pending" ? null : "李娜",
    bySubject: state === "pending" ? null : "lina",
    at: state === "pending" ? null : "2026-12-04T00:00:00Z",
  });
  const main: IssueDetail = {
    ...issue,
    id: "ISSUE-20261201-001",
    title: "v8.6.0",
    versionName: "v8.6.0",
    type: "smart_analysis",
    status: "open",
    environmentKey: "prod",
    service: { key: "srm", name: "SRM" },
    collaboratingServices: [{ key: "oms", name: "OMS" }],
    repositories: [
      { name: "srm-server", url: "git@example.test:team/srm-server.git", baseBranch: "prod", workingBranch: null },
      { name: "oms-server", url: "git@example.test:team/oms-server.git", baseBranch: "prod", workingBranch: null },
    ],
  };
  const child = (id: string, title: string, createdAt: string, fields: Partial<IssueDetail> = {}): IssueDetail => ({
    ...main,
    id,
    title,
    createdAt,
    versionName: null,
    parentId: main.id,
    type: "feature_development",
    environmentKey: "dev",
    collaboratingServices: [],
    repositories: [],
    revision: `${id}:1`,
    contentRevision: 3,
    ...fields,
  });
  const upstream = child("ISSUE-20261201-003", "入库审核时间刷数", "2026-12-01T01:00:00Z", { approval: approval("approved") });
  const billing = child("ISSUE-20261202-001", "供应商对账单", "2026-12-02T00:00:00Z", { approval: approval("stale"), service: { key: "oms", name: "OMS" } });
  const downstream = child("ISSUE-20261203-002", "入库单批量审核", "2026-12-03T00:00:00Z", { approval: approval("pending"), dependsOn: [upstream.id] });
  state.extraServices = [
    { key: "srm", name: "SRM", deployments: [{ environmentKey: "prod" }, { environmentKey: "dev" }] },
    { key: "oms", name: "OMS", deployments: [{ environmentKey: "prod" }, { environmentKey: "dev" }] },
    { key: "mdm", name: "MDM", deployments: [{ environmentKey: "dev" }] },
  ];
  state.list.mockImplementation(async () => [downstream, billing, upstream, main]);
  return { main, upstream, billing, downstream };
}
/** An Issue list fed `state.list` as the application stream's first snapshot. */
function snapshotIssueList() {
  const feed = fakeStream();
  const issueList = createIssueList(feed.stream);
  void state.list().then(feed.snapshot);
  return issueList;
}
function VersionWorkspace(props: Omit<Parameters<typeof IssueWorkspace>[0], "issueList">) {
  const issueList = snapshotIssueList();
  return <IssueWorkspace {...props} issueList={issueList} />;
}

it("lists a version's branches and children, approves a child and opens the child dialog within the version", async () => {
  const { main, upstream, billing, downstream } = versionFixture();
  state.approve.mockImplementation(async (key) => ({ ...downstream, id: key }));
  const onUpdated = vi.fn<() => Promise<void>>(async () => {});
  const created = vi.fn<(key: string) => void>();
  render(() => <VersionWorkspace issue={main} onOpenSource={() => {}} onUpdated={onUpdated} onCreatedFollowUp={created} />);
  const version = screen.getByRole("region", { name: "版本" });
  expect(version.textContent).toContain("SRM + OMS");
  // The version branch is never created in advance; it names the branch children use where origin has it.
  expect(within(version).getByText("dev-v8.6.0").closest(".version-branch")?.textContent).toBe("dev-v8.6.0按需创建");
  // A version's scope is fixed.
  expect(screen.queryByRole("button", { name: "变更处理范围" })).toBeNull();

  const children = screen.getByRole("region", { name: "子工单" });
  await waitFor(() =>
    expect(
      within(children)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([upstream.title, billing.title, downstream.title]),
  );
  expect(within(children).getByText("依赖 入库审核时间刷数 · 未合入")).toBeTruthy();
  expect(within(children).getByText("李娜 2026/12/04 批准", { exact: false })).toBeTruthy();
  expect(within(children).getByRole("button", { name: `重新批准 ${billing.id}` })).toBeTruthy();
  fireEvent.click(within(children).getByRole("button", { name: `批准 ${downstream.id}` }));
  await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
  expect(state.approve).toHaveBeenCalledWith(downstream.id, downstream.contentRevision);

  fireEvent.click(within(children).getByRole("button", { name: "新建子工单" }));
  const dialog = await screen.findByRole("dialog", { name: "新建子工单" });
  expect(dialog.querySelector(".create-issue-parent")?.textContent).toContain("v8.6.0");
  fireEvent.click(within(dialog).getByLabelText("工单服务"));
  const services = await screen.findByRole("listbox");
  expect(
    within(services)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["SRM", "OMS"]);
  fireEvent.click(within(services).getByRole("option", { name: "OMS" }));
  fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
  const modes = await screen.findByRole("listbox");
  expect(
    within(modes)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["开发缺陷修复", "开发功能开发"]);
  fireEvent.click(within(modes).getByRole("option", { name: "开发功能开发" }));
  fireEvent.click(within(dialog).getByLabelText("依赖工单"));
  fireEvent.click(within(await screen.findByRole("listbox")).getByText(new RegExp(upstream.id)));
  fireEvent.input(within(dialog).getByLabelText("工单标题"), { target: { value: "对账单导出" } });
  state.create.mockResolvedValueOnce({ ...downstream, id: "ISSUE-20261206-001", title: "对账单导出", dependsOn: [upstream.id] });
  const save = within(dialog).getByRole("button", { name: "创建" });
  await waitFor(() => expect(save).toHaveProperty("disabled", false));
  fireEvent.click(save);
  await waitFor(() => expect(created).toHaveBeenCalledWith("ISSUE-20261206-001"));
  expect(state.create.mock.calls[0]![0]).toMatchObject({
    parentIssueKey: main.id,
    dependencyIssueKeys: [upstream.id],
    serviceKey: "oms",
    workMode: "development_feature",
    title: "对账单导出",
  });
  expect(state.create.mock.calls[0]![0]).not.toHaveProperty("versionName");
});

it("explains a refused approval inline", async () => {
  const { main, downstream } = versionFixture();
  state.approve.mockRejectedValueOnce(new Error("issue_content_changed"));
  const onUpdated = vi.fn<() => Promise<void>>(async () => {});
  render(() => <VersionWorkspace issue={main} onOpenSource={() => {}} onUpdated={onUpdated} onCreatedFollowUp={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: `批准 ${downstream.id}` }));
  expect((await screen.findByRole("alert")).textContent).toBe("子工单内容已更新，请查看后再批准。");
  expect(onUpdated).not.toHaveBeenCalled();
});

for (const { approval, text, approvable } of [
  { approval: "pending", text: "尚未批准", approvable: true },
  { approval: "stale", text: "李娜 2026/12/04 批准过，之后内容又修改过，需要重新批准", approvable: true },
  { approval: "approved", text: "李娜 2026/12/04 批准了当前内容", approvable: false },
] as const)
  it(`shows a child's version, ${approval} approval and dependencies`, async () => {
    const { main, upstream, downstream } = versionFixture();
    const subject: IssueDetail = {
      ...upstream,
      contentRevision: 7,
      approval: approval === "pending" ? { state: "pending", by: null, bySubject: null, at: null } : { state: approval, by: "李娜", bySubject: "lina", at: "2026-12-04T00:00:00Z" },
    };
    state.approve.mockImplementation(async () => upstream);
    const onUpdated = vi.fn<() => Promise<void>>(async () => {});
    const open = vi.fn<(key: string) => void>();
    render(() => <VersionWorkspace issue={subject} onOpenIssue={open} onOpenSource={() => {}} onUpdated={onUpdated} onCreatedFollowUp={() => {}} />);
    const parent = await screen.findByRole("link", { name: `打开所属版本 ${main.id}` });
    await waitFor(() => expect(parent.textContent).toContain("v8.6.0"));
    expect(screen.queryByRole("button", { name: "变更处理范围" })).toBeNull();
    const block = screen.getByRole("region", { name: "批准" });
    const button = within(block).queryByRole("button", { name: "批准当前内容" });
    expect(block.textContent).toContain(text);
    expect(Boolean(button)).toBe(approvable);
    if (button) fireEvent.click(button);
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(approvable ? 1 : 0));
    // The approval names the content revision shown in the detail.
    expect(state.approve.mock.calls).toEqual(approvable ? [[upstream.id, 7]] : []);
    const dependencies = screen.getByRole("region", { name: "依赖于" });
    expect(within(dependencies).getByText("没有依赖，可在「编辑工单」中添加")).toBeTruthy();
    const dependent = await within(dependencies).findByRole("link", { name: `打开工单 ${downstream.id}` });
    expect(dependent.textContent).toBe(downstream.title);
    fireEvent.click(parent);
    expect(open).toHaveBeenCalledWith(main.id);
  });

it("offers no approval to a test user", async () => {
  const { downstream } = versionFixture();
  state.user = () => ({ subject: "tester", role: "test" });
  render(() => <VersionWorkspace issue={downstream} onOpenSource={() => {}} onUpdated={async () => {}} onCreatedFollowUp={() => {}} />);
  const block = await screen.findByRole("region", { name: "批准" });
  expect(block.textContent).toContain("尚未批准");
  expect(within(block).queryByRole("button")).toBeNull();
  const dependencies = screen.getByRole("region", { name: "依赖于" });
  expect(await within(dependencies).findByText("入库审核时间刷数")).toBeTruthy();
});

it("edits a child's dependencies among its siblings and sends them with the edit", async () => {
  const { main, upstream, billing, downstream } = versionFixture();
  state.update.mockResolvedValue(downstream);
  const onUpdated = vi.fn<() => Promise<void>>(async () => {});
  render(() => <VersionWorkspace issue={downstream} onOpenSource={() => {}} onUpdated={onUpdated} onCreatedFollowUp={() => {}} />);
  await waitFor(() => expect(state.list).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
  const dialog = await screen.findByRole("dialog", { name: "编辑工单" });
  const selector = within(dialog).getByLabelText("编辑依赖");
  expect(selector.closest(".ui-select")?.textContent).toContain(upstream.id);
  fireEvent.click(selector);
  const options = await screen.findByRole("listbox");
  // Only other children of the same version are candidates.
  await waitFor(() =>
    expect(
      within(options)
        .getAllByRole("option")
        .map((option) => option.textContent?.slice(0, 18)),
    ).toEqual([billing.id, upstream.id]),
  );
  expect(within(options).queryByText(new RegExp(main.id))).toBeNull();
  fireEvent.click(within(options).getByText(new RegExp(billing.id)));
  await waitFor(() => expect(selector.closest(".ui-select")?.textContent).toContain(billing.id));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.update).toHaveBeenCalledOnce());
  const [key, input] = state.update.mock.calls[0]!;
  expect(key).toBe(downstream.id);
  expect(new Set(input.dependencyIssueKeys)).toEqual(new Set([upstream.id, billing.id]));
  expect(input.relatedIssueKeys).toEqual([]);
  await waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
});
