import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { IssueExecutionItem } from "../data/client";
const api = vi.hoisted(() => ({ list: vi.fn<typeof import("../data/client").listIssues>() }));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), listIssues: api.list }));
import { createIssueList, pendingApprovalCount, versionTree, type IssueListResource } from "./issue-list";
import { settle } from "../test-settle";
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
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it("re-reads on every stream ready and keeps the last good list through a failed re-read", async () => {
  const feed = fakeStream();
  api.list
    .mockResolvedValueOnce([row("saved")])
    .mockRejectedValueOnce(new Error("read_failed"))
    .mockResolvedValueOnce([row("recovered")]);
  let list!: IssueListResource;
  render(() => {
    list = createIssueList(() => true, feed.stream);
    return <output>{list.items()[0]?.title}</output>;
  });
  await waitFor(() => expect(list.items()[0]?.title).toBe("saved"));
  feed.ready();
  await waitFor(() => expect(list.error()).toBe("read_failed"));
  expect(list.items()[0]?.title).toBe("saved");
  feed.ready();
  await waitFor(() => expect(list.items()[0]?.title).toBe("recovered"));
  expect(list.error()).toBe("");
});

it("applies pushed summaries without re-reading: new Issues first, removals dropped, newer than reads in flight", async () => {
  const feed = fakeStream();
  const first = row("first");
  const slow = deferred<IssueExecutionItem[]>();
  api.list.mockResolvedValueOnce([first]).mockReturnValueOnce(slow.promise);
  let list!: IssueListResource;
  const view = render(() => {
    list = createIssueList(() => true, feed.stream);
    return <output>{list.items().length}</output>;
  });
  await waitFor(() => expect(list.items()).toHaveLength(1));
  const added = { ...row("added"), id: "ISSUE-20261109-002" };
  const renamed = { ...first, title: "renamed", revision: "first:2" };
  const detail = list.beginDetailRead();
  feed.push({ changed: [renamed, added], removed: [] });
  flush();
  expect(list.items().map((item) => item.title)).toEqual(["added", "renamed"]);
  expect(detail.hasNewerList()).toBe(true);
  // A read that began before the next push must not roll it back.
  const reading = list.refresh();
  feed.push({ changed: [{ ...first, title: "latest", revision: "first:3" }], removed: [added.id] });
  slow.resolve([first, added]);
  await reading;
  flush();
  expect(list.items().map((item) => item.title)).toEqual(["latest"]);
  expect(api.list).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(feed.listeners.size).toBe(0);
});

it("keeps a detail read stale when an older full read finishes after a newer push", async () => {
  const feed = fakeStream();
  const first = row("first");
  const slow = deferred<IssueExecutionItem[]>();
  api.list.mockResolvedValueOnce([first]).mockReturnValueOnce(slow.promise);
  let list!: IssueListResource;
  render(() => {
    list = createIssueList(() => true, feed.stream);
    return <output>{list.items().length}</output>;
  });
  await waitFor(() => expect(list.items()).toHaveLength(1));
  const reading = list.refresh();
  const detail = list.beginDetailRead();
  feed.push({ changed: [{ ...first, title: "pushed", revision: "first:2" }], removed: [] });
  flush();
  expect(detail.hasNewerList()).toBe(true);
  slow.resolve([first]);
  await reading;
  flush();
  // The detail read began before the push, so it must still be told that a newer list exists.
  expect(detail.hasNewerList()).toBe(true);
  expect(list.items()[0]?.title).toBe("pushed");
});

it("preserves unchanged summary objects across successful samples while publishing their freshness", async () => {
  const first = row("first");
  const second = { ...row("second"), id: "ISSUE-20261109-002" };
  const changed = { ...second, ccSubjects: ["reader"], revision: "second:2" };
  api.list
    .mockResolvedValueOnce([first, second])
    .mockResolvedValueOnce([structuredClone(first), structuredClone(second)])
    .mockResolvedValueOnce([structuredClone(first), changed]);
  let list!: IssueListResource;
  render(() => {
    list = createIssueList();
    return <output>{list.items().length}</output>;
  });
  await waitFor(() => expect(list.items()).toHaveLength(2));
  const items = list.items();
  const detail = list.beginDetailRead();
  await list.refresh();
  expect(list.items()).toBe(items);
  expect(detail.hasNewerList()).toBe(true);
  await list.refresh();
  expect(list.items()[0]).toBe(items[0]);
  expect(list.items()[1]).toEqual(changed);
});

it("rejects old snapshots after explicit refresh, navigation and disposal", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const old = deferred<IssueExecutionItem[]>(),
    leaving = deferred<IssueExecutionItem[]>(),
    closing = deferred<IssueExecutionItem[]>();
  api.list
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce([row("new")])
    .mockReturnValueOnce(leaving.promise)
    .mockResolvedValueOnce([row("home")])
    .mockReturnValueOnce(closing.promise);
  const [active, setActive] = createSignal(true);
  let list!: IssueListResource;
  function Probe() {
    list = createIssueList(active);
    return (
      <output>
        {JSON.stringify(list.items())}:{list.error()}
      </output>
    );
  }
  const view = render(() => <Probe />);
  await waitFor(() => expect(api.list).toHaveBeenCalledOnce());
  await list.refresh();
  expect(api.list.mock.calls[0]![0]?.aborted).toBe(true);
  old.resolve([row("obsolete")]);
  await settle();
  expect(list.items()[0]?.title).toBe("new");
  const pending = list.refresh();
  setActive(false);
  // Testing Library polls with the faked setInterval here; vi.waitFor keeps real polling timers.
  await vi.waitFor(() => expect(api.list.mock.calls[2]![0]?.aborted).toBe(true));
  leaving.resolve([row("left page")]);
  await pending;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(api.list).toHaveBeenCalledTimes(3);
  expect(list.items()[0]?.title).toBe("new");
  setActive(true);
  await waitFor(() => expect(list.items()[0]?.title).toBe("home"));
  const final = list.refresh();
  view.unmount();
  expect(api.list.mock.calls[4]![0]?.aborted).toBe(true);
  closing.reject(new Error("late error"));
  await final;
  await vi.advanceTimersByTimeAsync(20_000);
  await list.refresh();
  expect(api.list).toHaveBeenCalledTimes(5);
  expect(list.error()).toBe("");
});

it("keeps an Issue published by a newer detail read when an older list sample returns without it", async () => {
  const slow = deferred<IssueExecutionItem[]>();
  api.list.mockReturnValueOnce(slow.promise);
  let list!: IssueListResource;
  function Probe() {
    list = createIssueList();
    return null;
  }
  render(() => <Probe />);
  await settle();
  expect(api.list).toHaveBeenCalledTimes(1);
  // The user opens an Issue created after this sample started; its detail arrives first.
  const fresh = "ISSUE-20261109-002";
  list.beginDetailRead().publish({ ...row("fresh"), id: fresh, workspace: { status: "ready" }, relatedIssues: [] } as never);
  await settle();
  expect(list.detail(fresh)).toBeDefined();
  slow.resolve([row("older")]);
  await settle();
  expect(list.summary(fresh)).toBeDefined();
  expect(list.detail(fresh)).toBeDefined();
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
  const approval = (state: "pending" | "approved" | "stale") => ({ state, by: null, bySubject: null, at: null });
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
