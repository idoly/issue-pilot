import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import type { IssueDetail } from "../data/client";
const state = vi.hoisted(() => ({
  list: vi.fn<typeof import("../data/client").listIssueSessions>(),
  read: vi.fn<typeof import("../data/client").readIssueSession>(),
  user: () => ({ subject: "dev", role: "developer" }),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), listIssueSessions: state.list, readIssueSession: state.read }));
vi.mock("./ApplicationResources", () => ({ useApplicationResources: () => ({ currentUser: () => state.user() }) }));
import { IssueSessionControls } from "./IssueSessionControls";
import { settle } from "../test-settle";
const issue = { id: "ISSUE-20261030-001", status: "open", workspace: { status: "ready" }, attachments: [] } as unknown as IssueDetail;
const sessions = [
  { sessionId: "current", createdAt: "2026-10-30T00:00:00Z", current: true },
  { sessionId: "old", createdAt: "2026-10-29T00:00:00Z", current: false },
];
beforeEach(() => {
  vi.resetAllMocks();
  state.user = () => ({ subject: "dev", role: "developer" });
  state.list.mockResolvedValue(sessions);
  state.read.mockResolvedValue({ events: [], nextOffset: null });
});
afterEach(() => cleanup());
const open = async () => {
  render(() => <IssueSessionControls issue={issue} />);
  fireEvent.click(await screen.findByRole("button", { name: "历史会话" }));
};

it("opens history separately without reset controls", async () => {
  await open();
  const dialog = await screen.findByRole("dialog", { name: "历史会话" });
  expect(within(dialog).queryByRole("button", { name: /重置/ })).toBeNull();
});
it("automatically reads the first archived session and renders its conversation", async () => {
  state.read.mockResolvedValue({ events: [{ id: "message", issueId: issue.id, createdAt: "2026-10-29T00:00:00Z", event: { type: "issue_user", message: "历史消息内容" } }], nextOffset: null });
  await open();
  expect(await screen.findByText("历史消息内容")).toBeTruthy();
  expect(state.read).toHaveBeenCalledExactlyOnceWith(issue.id, "old", 0, expect.any(AbortSignal));
  expect(screen.getByRole("region", { name: "历史对话" })).toBeTruthy();
});
it("offers history only once an earlier session exists", async () => {
  state.list.mockResolvedValue([sessions[0]!]);
  const [current, setCurrent] = createSignal<IssueDetail>({ ...issue, resetVersion: "first" });
  render(() => <IssueSessionControls issue={current()} />);
  await waitFor(() => expect(state.list).toHaveBeenCalledOnce());
  await settle();
  expect(screen.queryByRole("button", { name: "历史会话" })).toBeNull();
  // A detail refresh with the same session does not check again; a reset binds a new session and does.
  setCurrent({ ...current() });
  await settle();
  expect(state.list).toHaveBeenCalledOnce();
  state.list.mockResolvedValue(sessions);
  setCurrent({ ...current(), resetVersion: "second" });
  expect(await screen.findByRole("button", { name: "历史会话" })).toBeTruthy();
  expect(state.list).toHaveBeenCalledTimes(2);
});
it("still offers history when the check fails, and the dialog reports the error", async () => {
  state.list.mockRejectedValue(new Error("读取会话失败"));
  await open();
  const dialog = await screen.findByRole("dialog", { name: "历史会话" });
  expect((await within(dialog).findByRole("alert")).textContent).toBe("读取会话失败");
});
it("shows an empty state without a dark transcript when only the current session exists", async () => {
  // Another tab may reset between the check and opening the dialog.
  state.list.mockResolvedValueOnce(sessions).mockResolvedValue([sessions[0]!]);
  await open();
  expect(await screen.findByText("暂无历史会话")).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("region", { name: "历史对话" })).toBeNull();
  expect(state.read).not.toHaveBeenCalled();
});
it("shows loading and empty conversation states without an empty transcript", async () => {
  let finish!: (page: { events: []; nextOffset: null }) => void;
  state.read.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await open();
  await waitFor(() => expect(state.read).toHaveBeenCalledOnce());
  expect(screen.getByRole("status").textContent).toBe("正在加载历史会话…");
  expect(screen.queryByRole("region", { name: "历史对话" })).toBeNull();
  finish({ events: [], nextOffset: null });
  expect(await screen.findByText("该会话暂无可显示的对话")).toBeTruthy();
});
it("keeps read errors inside the dialog and permits retry", async () => {
  state.read.mockRejectedValueOnce(new Error("读取失败"));
  await open();
  const dialog = await screen.findByRole("dialog", { name: "历史会话" });
  expect((await within(dialog).findByRole("alert")).textContent).toBe("读取失败");
  fireEvent.click(within(dialog).getByRole("button", { name: "查看对话" }));
  expect(await within(dialog).findByText("该会话暂无可显示的对话")).toBeTruthy();
  expect(state.read).toHaveBeenCalledTimes(2);
});
it("aborts a pending history read on close and ignores its late result", async () => {
  let finish!: (page: { events: []; nextOffset: number }) => void;
  state.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await open();
  await waitFor(() => expect(state.read).toHaveBeenCalledOnce());
  const signal = state.read.mock.calls[0]![3] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(signal.aborted).toBe(true);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  finish({ events: [], nextOffset: 50 });
  fireEvent.click(screen.getByRole("button", { name: "历史会话" }));
  expect(await screen.findByText("该会话暂无可显示的对话")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
});

it("keeps the history panel open when the Issue object is replaced with identical content", async () => {
  const [current, setCurrent] = createSignal(issue);
  render(() => <IssueSessionControls issue={current()} />);
  fireEvent.click(await screen.findByRole("button", { name: "历史会话" }));
  const dialog = await screen.findByRole("dialog", { name: "历史会话" });
  const reads = state.read.mock.calls.length;
  setCurrent({ ...issue });
  await settle();
  expect(screen.getByRole("dialog", { name: "历史会话" })).toBe(dialog);
  expect(state.read).toHaveBeenCalledTimes(reads);
});
it("distinguishes sessions reset within the same minute, whose time-ordered IDs share a prefix", async () => {
  state.list.mockResolvedValue([
    { sessionId: "019a3b2c-4d5e-7f00-8000-00000000aaa1", createdAt: "2026-10-30T00:00:30Z", current: true },
    { sessionId: "019a3b2c-4d5e-7f00-8000-00000000bbb2", createdAt: "2026-10-30T00:00:20Z", current: false },
    { sessionId: "019a3b2c-4d5e-7f00-8000-00000000ccc3", createdAt: "2026-10-30T00:00:10Z", current: false },
  ]);
  await open();
  fireEvent.click(await screen.findByRole("combobox"));
  const labels = (await screen.findAllByRole("option")).map((option) => option.textContent);
  expect(new Set(labels.map((label) => label?.split(" · ").at(-1))).size).toBe(labels.length);
});
