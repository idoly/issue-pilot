import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, expect, test } from "vitest";
import { createSignal } from "solid-js";

import type { IssueListItem } from "../data/client";
import { Statistics } from "./Statistics";

afterEach(cleanup);

function issue(overrides: Partial<IssueListItem>): IssueListItem {
  return {
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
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

for (const reversed of [false, true])
  test(`team statistics keep a real unassigned account separate from unassigned Issues in ${reversed ? "reverse" : "forward"} order`, async () => {
    const issues = [
      issue({ id: "unassigned-issue", status: "resolved" }),
      issue({ id: "user-open-1", assigneeSubject: "unassigned", assignee: "真实处理人" }),
      issue({ id: "user-open-2", assigneeSubject: "unassigned", assignee: "真实处理人" }),
      issue({ id: "user-resolved", assigneeSubject: "unassigned", assignee: "真实处理人", status: "resolved" }),
    ];
    render(() => <Statistics issues={reversed ? [...issues].reverse() : issues} />);
    const section = (await screen.findByRole("heading", { name: "个人处理情况" })).closest("section")!;
    const cells = (name: string) => [...within(section).getByText(name).closest("tr")!.querySelectorAll("td")].map((cell) => cell.textContent);
    // The columns use the queue's own status words.
    expect(
      within(section)
        .getAllByRole("columnheader")
        .map((header) => header.textContent),
    ).toEqual(["处理人", "已解决", "未解决"]);
    expect(cells("真实处理人")).toEqual(["1", "2"]);
    expect(cells("未分配")).toEqual(["1", "0"]);
    expect(within(section).getAllByRole("row")).toHaveLength(3);
  });

test("team statistics use account identity rather than display name and react to reassignment", async () => {
  const [issues, setIssues] = createSignal([
    issue({ id: "first", assigneeSubject: "person-a", assignee: "同名", status: "resolved" }),
    issue({ id: "second", assigneeSubject: "person-b", assignee: "同名" }),
    issue({ id: "third" }),
  ]);
  render(() => <Statistics issues={issues()} />);
  expect(screen.getAllByText("同名")).toHaveLength(2);
  setIssues((current) => current.map((row) => (row.id === "second" ? { ...row, assigneeSubject: "person-a" } : row)));
  await waitFor(() => expect(screen.getAllByText("同名")).toHaveLength(1));
  const row = screen.getByText("同名").closest("tr")!;
  expect([...row.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual(["1", "1"]);
  expect(screen.getByText("未分配")).toBeTruthy();
});

test("period statistics use creation time rather than a recent update and recompute when the period changes", async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
  render(() => (
    <Statistics
      issues={[
        issue({ id: "recent", createdAt: daysAgo(2) }),
        issue({ id: "earlier", createdAt: daysAgo(10), status: "resolved" }),
        issue({ id: "old-but-updated", createdAt: daysAgo(40), status: "resolved" }),
      ]}
    />
  ));
  const metrics = within(screen.getByRole("group", { name: "周期产出指标" }));
  const metric = (label: string) => metrics.getByText(label).parentElement!.querySelector("strong")!.textContent;
  const period = within(screen.getByRole("radiogroup", { name: "统计周期" }));
  expect(period.getByRole("radio", { name: "30 天" }).getAttribute("aria-checked")).toBe("true");
  expect(metric("新增")).toBe("2");
  expect(metric("解决")).toBe("1");
  expect(metric("解决率")).toBe("50%");
  fireEvent.click(period.getByRole("radio", { name: "7 天" }));
  await waitFor(() => expect(metric("新增")).toBe("1"));
  expect(metric("解决")).toBe("0");
  expect(metric("解决率")).toBe("0%");
  fireEvent.click(period.getByRole("radio", { name: "90 天" }));
  await waitFor(() => expect(metric("新增")).toBe("3"));
  expect(metric("解决")).toBe("2");
  expect(metric("解决率")).toBe("66.7%");
});
