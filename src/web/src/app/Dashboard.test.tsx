import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IssueExecutionItem } from "../data/client";
import { Dashboard } from "./Dashboard";

const viewer = vi.hoisted(() => ({ role: "developer" as "developer" | "product" | "test" }));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({ catalog: () => ({ environments: [{ key: "test", name: "测试" }] }), currentUser: () => ({ subject: "viewer", role: viewer.role }) }),
}));

function issue(id: string, overrides: Partial<IssueExecutionItem> = {}): IssueExecutionItem {
  return {
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
    id,
    title: `Issue ${id}`,
    priority: "p1",
    type: "smart_analysis",
    status: "open",
    assignee: null,
    assigneeSubject: null,
    reporterSubject: "reporter",
    ccSubjects: [],
    service: { key: "orders", name: "Orders" },
    environmentKey: "test",
    revision: `${id}:1`,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
    workspaceStatus: "ready",
    agentRunning: false,
    resolvedAt: null,
    ...overrides,
  };
}
const order = () => screen.getAllByRole("listitem").map((row) => within(row).getByText(/^ISSUE-/).textContent);
afterEach(() => {
  cleanup();
  viewer.role = "developer";
});

describe("Dashboard focus ranking", () => {
  it("keeps failure/execution priority, descending update time and stable ties without changing the input", () => {
    const issues = [
      issue("ISSUE-20261101-001", { status: "pending", updatedAt: "2026-11-04T00:00:00.000Z" }),
      issue("ISSUE-20261101-002", { workspaceStatus: "failed" }),
      issue("ISSUE-20261101-003", { workspaceStatus: "running", updatedAt: "2026-11-04T00:00:00.000Z", assigneeSubject: "developer", assignee: "Developer" }),
      issue("ISSUE-20261101-004", { status: "resolved", workspaceStatus: "failed", resolvedAt: "2026-11-05T00:00:00.000Z" }),
      issue("ISSUE-20261101-005", { workspaceStatus: "preparing", updatedAt: "2026-11-03T00:00:00.000Z" }),
      issue("ISSUE-20261101-006", { workspaceStatus: "failed", updatedAt: "2026-11-03T00:00:00.000Z" }),
      issue("ISSUE-20261101-007", { updatedAt: "2026-11-04T00:00:00.000Z" }),
    ];
    const before = structuredClone(issues);
    render(() => <Dashboard issues={issues} loading={false} onSelectIssue={() => {}} />);
    expect(order()).toEqual([6, 2, 3, 5, 1, 7].map((n) => `ISSUE-20261101-00${n}`));
    const metric = (label: string) =>
      within(screen.getByRole("region", { name: "当前运营状态" }))
        .getByText(label)
        .parentElement!.querySelector("strong")!.textContent;
    expect(metric("活动工单")).toBe("6");
    expect(metric("待确认")).toBe("1");
    expect(metric("正在执行")).toBe("2");
    expect(metric("执行失败")).toBe("2");
    expect(metric("未分配")).toBe("5");
    expect(issues).toEqual(before);
  });

  it("labels execution state with the shared queue/detail wording", () => {
    const issues = [
      issue("ISSUE-20261101-001", { workspaceStatus: "failed" }),
      issue("ISSUE-20261101-002", { agentRunning: true, status: "in_progress" }),
      issue("ISSUE-20261101-003", { workspaceStatus: "preparing" }),
      issue("ISSUE-20261101-004", { status: "pending", updatedAt: "2026-11-04T00:00:00.000Z" }),
      issue("ISSUE-20261101-005", { updatedAt: "2026-11-03T00:00:00.000Z" }),
    ];
    render(() => <Dashboard issues={issues} loading={false} onSelectIssue={() => {}} />);
    expect(screen.getAllByRole("listitem").map((row) => row.querySelector(".execution-state")!.textContent)).toEqual(["执行失败", "执行中", "环境准备中", "待确认", "待处理"]);
  });

  it("opens the selected Issue after recomputing the ranking", async () => {
    const [issues, setIssues] = createSignal([
      issue("ISSUE-20261101-001", { workspaceStatus: "failed", assigneeSubject: "developer", assignee: "Developer" }),
      issue("ISSUE-20261101-002", { updatedAt: "2026-11-03T00:00:00.000Z" }),
    ]);
    const selected = vi.fn<NonNullable<Parameters<typeof import("./Dashboard").Dashboard>[0]["onSelectIssue"]>>();
    render(() => <Dashboard issues={issues()} loading={false} onSelectIssue={selected} />);
    expect(order()).toEqual(["ISSUE-20261101-001", "ISSUE-20261101-002"]);
    setIssues((rows) => rows.map((row) => (row.id.endsWith("001") ? { ...row, workspaceStatus: "ready" } : row)));
    await waitFor(() => expect(order()).toEqual(["ISSUE-20261101-002", "ISSUE-20261101-001"]));
    fireEvent.click(within(screen.getAllByRole("listitem")[1]!).getByRole("button"));
    expect(selected).toHaveBeenCalledWith("ISSUE-20261101-001");
  });
});

describe("Dashboard rows", () => {
  it("exposes the full title and an exact timestamp on rows", () => {
    render(() => <Dashboard issues={[issue("ISSUE-20261101-003", { title: "A very long title that the row truncates" })]} loading={false} onSelectIssue={() => {}} />);
    expect(screen.getByText("A very long title that the row truncates").getAttribute("title")).toBe("A very long title that the row truncates");
    expect(document.querySelector(".dashboard-attention-item time")?.getAttribute("datetime")).toBe("2026-11-02T00:00:00.000Z");
  });
});

describe("Dashboard counts", () => {
  const count = (label: string) => within(screen.getByRole("region", { name: "当前运营状态" })).getByRole("button", { name: new RegExp(`^${label}`) });

  it("open the queue with the count's status filter and the Issues they counted", () => {
    const issues = [
      issue("ISSUE-20261101-001", { workspaceStatus: "failed" }),
      issue("ISSUE-20261101-002", { workspaceStatus: "failed", status: "resolved", resolvedAt: "2026-11-05T00:00:00.000Z" }),
      issue("ISSUE-20261101-003", { status: "pending", assigneeSubject: "viewer", assignee: "Viewer" }),
    ];
    const open = vi.fn<(filter: string, counted: IssueExecutionItem[]) => void>();
    render(() => <Dashboard issues={issues} loading={false} onSelectIssue={() => {}} onOpenQueue={open} />);
    fireEvent.click(count("执行失败"));
    expect(open).toHaveBeenLastCalledWith("failed", [issues[0]]);
    fireEvent.click(count("待确认"));
    expect(open).toHaveBeenLastCalledWith("pending", [issues[2]]);
    fireEvent.click(count("未分配"));
    expect(open).toHaveBeenLastCalledWith("unassigned", [issues[0]]);
    fireEvent.click(count("正在执行"));
    expect(open).toHaveBeenLastCalledWith("running", []);
  });

  it("counts version children awaiting approval for the roles that approve them", () => {
    const child = (id: string, state: "pending" | "approved" | "stale", status: IssueExecutionItem["status"] = "open") =>
      issue(id, { parentId: "ISSUE-20261101-009", status, approval: { state, by: null, at: null }, ...(status === "resolved" ? { resolvedAt: "2026-11-05T00:00:00.000Z" } : {}) });
    const issues = [
      issue("ISSUE-20261101-009", { versionName: "1.0.0" }),
      child("ISSUE-20261101-010", "pending"),
      child("ISSUE-20261101-011", "stale"),
      child("ISSUE-20261101-012", "approved"),
      child("ISSUE-20261101-013", "pending", "resolved"),
    ];
    const versions = vi.fn<() => void>();
    const approvals = (role: "developer" | "product" | "test") => {
      viewer.role = role;
      const view = render(() => <Dashboard issues={issues} loading={false} onSelectIssue={() => {}} onOpenVersions={versions} />);
      const tile = within(screen.getByRole("region", { name: "当前运营状态" })).queryByRole("button", { name: /^待批准/ });
      const shown = tile?.querySelector("strong")?.textContent;
      if (tile) fireEvent.click(tile);
      view.unmount();
      return shown;
    };
    expect(approvals("developer")).toBe("2");
    expect(approvals("product")).toBe("2");
    expect(approvals("test")).toBeUndefined();
    expect(versions).toHaveBeenCalledTimes(2);
  });
});
