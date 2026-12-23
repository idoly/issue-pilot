import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("../data/client", async (original) => {
  const actual = await original<typeof import("../data/client")>();
  const users = [
    { subject: "alice", name: "Alice", email: "alice@example.test", role: "developer" as const },
    { subject: "bob", name: "Bob", email: "bob@example.test", role: "developer" as const },
  ];
  return {
    ...actual,
    loadUsers: vi.fn<typeof import("../data/client").loadUsers>(async () => users),
    loadCurrentUser: vi.fn<typeof import("../data/client").loadCurrentUser>(async () => ({
      ...(users.find((user) => user.subject === actual.currentUserSubject()) ?? users[0]!),
      identityLocked: false,
    })),
    loadCatalog: vi.fn<typeof import("../data/client").loadCatalog>(async () => ({
      environments: [{ key: "prod", name: "Prod" }],
      services: [
        { key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }] },
        { key: "inventory", name: "Inventory", deployments: [{ environmentKey: "prod" }] },
      ],
    })),
    loadDingtalkSource: vi.fn<typeof import("../data/client").loadDingtalkSource>(async () => ({
      user: users.find((user) => user.subject === actual.currentUserSubject()) ?? users[0]!,
      url: "",
      connection: { available: true, name: "dingtalk" },
    })),
    importDingtalkRecords: vi.fn<typeof import("../data/client").importDingtalkRecords>(),
  };
});
import { importDingtalkRecords, setCurrentUserSubject, type DingtalkImportResponse } from "../data/client";
import { ApplicationResourcesProvider, useApplicationResources } from "./ApplicationResources";
import { DingtalkImport } from "./DingtalkImportDialog";
import { settle } from "../test-settle";
const user = { subject: "alice", name: "Alice", email: "alice@example.test", role: "developer" as const };
const url = "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table&rowId=one";
function Harness(props: { opened: (key: string) => boolean }) {
  const { currentUser, selectCurrentUser } = useApplicationResources();
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <button onClick={() => selectCurrentUser("bob")}>切换为 Bob</button>
      <button disabled={!currentUser()} onClick={() => setOpen(true)}>
        从钉钉导入
      </button>
      <DingtalkImport open={open()} onClose={() => setOpen(false)} onOpenIssue={props.opened} />
    </>
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  setCurrentUserSubject(null);
});
afterEach(() => {
  cleanup();
  setCurrentUserSubject(null);
});
async function open(opened = vi.fn<(key: string) => boolean>(() => true)) {
  render(() => (
    <ApplicationResourcesProvider>
      <Harness opened={opened} />
    </ApplicationResourcesProvider>
  ));
  await waitFor(() => expect(screen.getByRole("button", { name: "从钉钉导入" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "从钉钉导入" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "钉钉记录链接" })).toHaveProperty("disabled", false));
  return { opened };
}
for (const status of ["created", "existing"] as const)
  test(`closes the import dialog and opens the ${status} Issue`, async () => {
    const { opened } = await open();
    expect(screen.queryByText(/当前用户：/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "创建后立即启动 Agent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "读取表格" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByLabelText("钉钉标题字段")).toBeNull();
    fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
    vi.mocked(importDingtalkRecords).mockResolvedValueOnce({ user, status, issueKey: "ISSUE-20261022-001", ...(status === "existing" ? { assignee: { ...user, subject: "bob", name: "Bob" } } : {}) });
    await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "导入" }) !== null).toBe(status === "existing");
      expect(screen.queryByText(/当前处理人：Bob/) !== null).toBe(status === "existing");
    });
    expect(importDingtalkRecords).toHaveBeenCalledWith({ url, serviceKey: "orders", workMode: "production_analysis", priority: "p2", startAgent: true }, expect.any(AbortSignal));
    expect(opened).toHaveBeenCalledTimes(status === "created" ? 1 : 0);
  });
test("keeps the imported Issue available when navigation is declined", async () => {
  const { opened } = await open(vi.fn<(key: string) => boolean>(() => false));
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  vi.mocked(importDingtalkRecords).mockResolvedValueOnce({ user, status: "created", issueKey: "ISSUE-20261022-001" });
  await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
  const issueLink = await screen.findByRole("button", { name: "ISSUE-20261022-001" });
  expect(screen.getByRole("dialog", { name: "导入" })).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "钉钉记录链接" })).toHaveProperty("value", "");
  opened.mockReturnValue(true);
  fireEvent.click(issueLink);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "导入" })).toBeNull());
  expect(opened).toHaveBeenCalledTimes(2);
  expect(importDingtalkRecords).toHaveBeenCalledOnce();
});
test.each([
  [{ status: "incomplete", missing: ["mobile.html", "invoice.xlsx"] }, "mobile.html、invoice.xlsx"],
  [{ status: "unverified" }, "未能核对钉钉附件"],
] as const)("keeps the created Issue and its attachment warning visible (%s)", async (warning, text) => {
  const { opened } = await open();
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  const attachmentWarning = warning.status === "incomplete" ? { ...warning, missing: [...warning.missing] } : warning;
  vi.mocked(importDingtalkRecords).mockResolvedValueOnce({ user, status: "created", issueKey: "ISSUE-20261022-001", attachmentWarning });
  const submit = screen.getByRole("button", { name: "导入工单" });
  await waitFor(() => expect(submit).toHaveProperty("disabled", false));
  fireEvent.click(submit);
  expect((await screen.findByRole("alert")).textContent).toContain(text);
  expect(opened).not.toHaveBeenCalled();
  expect(submit).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "ISSUE-20261022-001" }));
  expect(opened).toHaveBeenCalledOnce();
  expect(importDingtalkRecords).toHaveBeenCalledOnce();
});

test("shows connection cleanup failure without hiding the committed Issue", async () => {
  const { opened } = await open();
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  vi.mocked(importDingtalkRecords).mockResolvedValueOnce({ user, status: "created", issueKey: "ISSUE-20261022-001", connectionCleanup: "failed" });
  await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
  expect((await screen.findByRole("alert")).textContent).toContain("连接关闭失败");
  expect(screen.getByRole("button", { name: "ISSUE-20261022-001" })).toBeTruthy();
  expect(opened).not.toHaveBeenCalled();
});
test("offers the committed key rather than resubmitting an unconfirmed enqueue", async () => {
  const { IssueCreatedError } = await import("../../../issues/creation-receipt");
  const { opened } = await open();
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  vi.mocked(importDingtalkRecords).mockRejectedValueOnce(new IssueCreatedError("issue_created_enqueue_unconfirmed", "ISSUE-20261022-001"));
  const submit = screen.getByRole("button", { name: "导入工单" });
  await waitFor(() => expect(submit).toHaveProperty("disabled", false));
  fireEvent.click(submit);
  expect((await screen.findByRole("alert")).textContent).toContain("无法确认 Agent 是否已入队");
  expect(submit).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "ISSUE-20261022-001" }));
  expect(opened).toHaveBeenCalledOnce();
  expect(importDingtalkRecords).toHaveBeenCalledOnce();
});
test("shows a useful import failure and keeps the entered link for retry", async () => {
  await open();
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  vi.mocked(importDingtalkRecords).mockRejectedValueOnce(new Error("dingtalk_fields_changed"));
  await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
  expect((await screen.findByRole("alert")).textContent).toContain("个人或共享字段映射");
  expect(screen.getByRole("textbox", { name: "钉钉记录链接" })).toHaveProperty("value", url);
});
test("identity changes abort the old import and ignore its late result", async () => {
  let resolve!: (value: DingtalkImportResponse) => void;
  vi.mocked(importDingtalkRecords).mockImplementationOnce(
    () =>
      new Promise((finish) => {
        resolve = finish;
      }),
  );
  const { opened } = await open();
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
  await waitFor(() => expect(importDingtalkRecords).toHaveBeenCalledOnce());
  const signal = vi.mocked(importDingtalkRecords).mock.calls[0]![1]!;
  fireEvent.click(screen.getByRole("button", { name: "切换为 Bob" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(signal.aborted).toBe(true);
  resolve({ user, status: "created", issueKey: "ISSUE-20261022-001" });
  await settle();
  expect(opened).not.toHaveBeenCalled();
});

test("retries a failed source load until the import form is usable", async () => {
  const { loadDingtalkSource } = await import("../data/client");
  vi.mocked(loadDingtalkSource)
    .mockRejectedValueOnce(new Error("dingtalk_source_failed"))
    .mockResolvedValueOnce({ user, url: "", connection: { available: true, name: "dingtalk" } });
  render(() => (
    <ApplicationResourcesProvider>
      <Harness opened={() => true} />
    </ApplicationResourcesProvider>
  ));
  await waitFor(() => expect(screen.getByRole("button", { name: "从钉钉导入" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "从钉钉导入" }));
  fireEvent.click(await screen.findByRole("button", { name: "重新加载" }));
  await waitFor(() => expect(vi.mocked(loadDingtalkSource)).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "重新加载" })).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});

test("explains an unavailable import connection instead of leaving the button silently disabled", async () => {
  const { loadDingtalkSource } = await import("../data/client");
  vi.mocked(loadDingtalkSource).mockResolvedValueOnce({ user, url: "", connection: { available: false, name: "dingtalk" } });
  render(() => (
    <ApplicationResourcesProvider>
      <Harness opened={() => true} />
    </ApplicationResourcesProvider>
  ));
  await waitFor(() => expect(screen.getByRole("button", { name: "从钉钉导入" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "从钉钉导入" }));
  expect((await screen.findByRole("alert")).textContent).toContain("尚未配置可用的钉钉导入连接");
  expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "重新加载" })).toBeTruthy();
  // Editing the link must not hide the explanation and retry.
  fireEvent.input(screen.getByRole("textbox", { name: "钉钉记录链接" }), { target: { value: url } });
  expect(screen.getByRole("alert").textContent).toContain("尚未配置可用的钉钉导入连接");
  expect(screen.getByRole("button", { name: "重新加载" })).toBeTruthy();
});
