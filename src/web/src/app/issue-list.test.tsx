import { cleanup, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import type { IssueExecutionItem } from "../data/client";
import { createIssueList, mergedChildCount, pendingApprovalCount, versionServices, versionTree, type IssueListResource } from "./issue-list";
import { fakeStream } from "../test-stream";
const row = (title: string): IssueExecutionItem => ({
  versionName: null,
  parentId: null,
  dependsOn: [],
  contentRevision: 0,
  approval: null,
  id: "ISSUE-20261109-001",
  title,
  priority: "p2",
  type: "smart_analysis",
  status: "open",
  assignee: null,
  assigneeSubject: null,
  reporterSubject: "reporter",
  ccSubjects: [],
  service: { key: "orders", name: "Orders" },
  environmentKey: "prod",
  revision: `${title}:1`,
  createdAt: "2026-11-09T00:00:00Z",
  updatedAt: "2026-11-09T00:00:00Z",
  workspaceStatus: "ready",
  agentRunning: false,
  resolvedAt: null,
});
afterEach(cleanup);

function mount() {
  const feed = fakeStream();
  let list!: IssueListResource;
  const view = render(() => {
    list = createIssueList(feed.stream);
    return <output>{list.items().length}</output>;
  });
  return { feed, list, view, titles: () => list.items().map((item) => item.title) };
}

it("starts from the connection's snapshot and applies pushed changes in arrival order, keeping unchanged summaries", () => {
  const { feed, list, view, titles } = mount();
  expect(list.loading()).toBe(true);
  const first = row("first");
  const second = { ...row("second"), id: "ISSUE-20261109-002" };
  feed.snapshot([first, second]);
  flush();
  expect(list.loading()).toBe(false);
  expect(titles()).toEqual(["first", "second"]);
  const added = { ...row("added"), id: "ISSUE-20261109-003" };
  feed.push({ changed: [{ ...first, title: "renamed", revision: "first:2" }, added], removed: [] });
  feed.push({ changed: [{ ...first, title: "latest", revision: "first:3" }], removed: [second.id] });
  flush();
  // New Issues lead the newest-first list; later frames win over earlier ones.
  expect(titles()).toEqual(["added", "latest"]);
  expect(list.summary(second.id)).toBeUndefined();
  const items = list.items();
  // A repeated summary with an unchanged revision keeps its object, and a change that alters nothing keeps the list.
  feed.push({ changed: [structuredClone(items[1]!)], removed: [] });
  flush();
  expect(list.items()).toBe(items);
  view.unmount();
  expect(feed.listeners.size).toBe(0);
});

it("replaces the list with each reconnect's snapshot, so a removed Issue cannot come back and a missed removal is dropped", () => {
  const { feed, list, titles } = mount();
  const first = row("first");
  const second = { ...row("second"), id: "ISSUE-20261109-002" };
  const third = { ...row("third"), id: "ISSUE-20261109-003" };
  feed.snapshot([first, second, third]);
  feed.push({ changed: [], removed: [second.id] });
  flush();
  const kept = list.summary(first.id);
  // The connection drops: the last list stays until the next snapshot replaces it.
  feed.setLive(false);
  flush();
  expect(titles()).toEqual(["first", "third"]);
  // The third Issue was removed while disconnected; the snapshot simply omits it.
  feed.snapshot([structuredClone(first), { ...row("new"), id: "ISSUE-20261109-004" }]);
  flush();
  expect(titles()).toEqual(["first", "new"]);
  expect(list.summary(first.id)).toBe(kept);
  expect(list.summary(second.id)).toBeUndefined();
  expect(list.summary(third.id)).toBeUndefined();
});

it("reports a failed connection until the next snapshot arrives", () => {
  const { feed, list } = mount();
  expect(list.retrying()).toBe(false);
  feed.retry();
  flush();
  expect([list.loading(), list.retrying()]).toEqual([true, true]);
  feed.snapshot([row("first")]);
  flush();
  expect([list.loading(), list.retrying()]).toEqual([false, false]);
});

it("lists an Issue this page created until its push arrives, without replacing a pushed summary", () => {
  const { feed, list, titles } = mount();
  const first = row("first");
  feed.snapshot([first]);
  const created = { ...row("created"), id: "ISSUE-20261109-002" };
  list.created(created);
  flush();
  expect(titles()).toEqual(["created", "first"]);
  const pushed = { ...created, title: "pushed", revision: "created:2" };
  feed.push({ changed: [pushed], removed: [] });
  flush();
  list.created(created);
  flush();
  expect(list.summary(created.id)).toBe(pushed);
});

const versionRow = (id: string, fields: Partial<IssueExecutionItem>): IssueExecutionItem => ({ ...row(id), id, revision: `${id}:1`, ...fields });

it("orders each version's children upstream first, ties by creation time, and keeps a cycle in creation order", () => {
  const main = versionRow("ISSUE-20261201-001", { versionName: "v8.6.0" });
  const other = versionRow("ISSUE-20261201-002", { versionName: "v8.7.0" });
  const child = (id: string, createdAt: string, dependsOn: string[] = [], parentId = main.id) => versionRow(id, { parentId, createdAt, dependsOn });
  // Server order is newest first; dependencies and creation time decide the tree order.
  const items = [
    child("ISSUE-20261205-001", "2026-12-05T00:00:00Z", ["ISSUE-20261203-001"]),
    child("ISSUE-20261204-001", "2026-12-04T00:00:00Z"),
    child("ISSUE-20261203-001", "2026-12-03T00:00:00Z", ["ISSUE-20261206-001"]),
    child("ISSUE-20261206-001", "2026-12-06T00:00:00Z"),
    child("ISSUE-20261202-001", "2026-12-02T00:00:00Z", ["ISSUE-20261209-001"]),
    // A dependency on an Issue outside the version (or unknown) does not hold a child back.
    child("ISSUE-20261207-001", "2026-12-07T00:00:00Z", ["ISSUE-20261208-002"], other.id),
    child("ISSUE-20261207-002", "2026-12-07T01:00:00Z", ["ISSUE-20261207-003"], other.id),
    child("ISSUE-20261207-003", "2026-12-07T02:00:00Z", ["ISSUE-20261207-002"], other.id),
    other,
    main,
    row("ordinary"),
  ];
  const tree = versionTree(items);
  expect(tree.map(({ main }) => main.versionName)).toEqual(["v8.7.0", "v8.6.0"]);
  const keys = (index: number) => tree[index]!.children.map(({ id }) => id);
  expect(keys(1)).toEqual(["ISSUE-20261202-001", "ISSUE-20261204-001", "ISSUE-20261206-001", "ISSUE-20261203-001", "ISSUE-20261205-001"]);
  // The two children that depend on each other follow the acyclic one in creation order instead of disappearing.
  expect(keys(0)).toEqual(["ISSUE-20261207-001", "ISSUE-20261207-002", "ISSUE-20261207-003"]);
});

it("counts unresolved children whose current content still needs approval", () => {
  const approval = (state: "pending" | "approved" | "stale") => ({ state, by: null, at: null });
  expect(
    pendingApprovalCount([
      { status: "open", approval: approval("pending") },
      { status: "in_progress", approval: approval("stale") },
      { status: "open", approval: approval("approved") },
      { status: "resolved", approval: approval("pending") },
      { status: "open", approval: null },
    ]),
  ).toBe(2);
});

it("names a version's services once, main Issue first, and counts children whose work is merged", () => {
  const service = (key: string) => ({ service: { key, name: key.toUpperCase() } });
  expect(versionServices(service("srm"), [service("oms"), service("srm"), service("mdm")])).toEqual([
    { key: "srm", name: "SRM" },
    { key: "oms", name: "OMS" },
    { key: "mdm", name: "MDM" },
  ]);
  const children = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  // A child with newer commits not merged yet still has work in the version branch.
  expect(mergedChildCount(children, { a: "merged", b: "outdated", c: "unmerged" })).toBe(2);
});
