import { cleanup, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import type { IssueExecutionItem } from "../data/client";
import { createIssueList, type IssueListResource } from "./issue-list";
import { fakeStream } from "../test-stream";
const row = (title: string): IssueExecutionItem => ({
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
