import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IssueCreatedError } from "../../../issues/creation-receipt";
import type { IssueExecutionItem } from "../data/client";

const mocks = vi.hoisted(() => ({
  pins: vi.fn<typeof import("../data/client").listIssuePins>(),
  pin: vi.fn<typeof import("../data/client").setIssuePinned>(),
  create: vi.fn<typeof import("../data/client").createIssue>(),
  /** The summaries the server sends as each connection's snapshot. */
  list: vi.fn<() => Promise<IssueExecutionItem[]>>(),
  versionMerges: vi.fn<typeof import("../data/client").loadVersionMerges>(),
  role: "developer" as "developer" | "product",
}));
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  listIssuePins: mocks.pins,
  setIssuePinned: mocks.pin,
  createIssue: mocks.create,
  loadVersionMerges: mocks.versionMerges,
}));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    catalog: () => ({ services: [{ key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }, { environmentKey: "dev" }] }], environments: [{ key: "prod", name: "正式" }] }),
    people: () => [],
    currentUser: () => ({ subject: "alice", role: mocks.role }),
    catalogError: () => "",
    peopleError: () => "",
  }),
}));
import { IssueQueue } from "./IssueQueue";
import { createIssueList, type QueueScope } from "./issue-list";
import { settle } from "../test-settle";
import { fakeStream } from "../test-stream";

let feed = fakeStream();
function Queue(props: Omit<Parameters<typeof IssueQueue>[0], "issueList" | "scope" | "onScopeChange" | "onOpenIssue">) {
  feed = fakeStream();
  const issueList = createIssueList(feed.stream);
  void mocks.list().then(feed.snapshot);
  const [scope, setScope] = createSignal<QueueScope>("assigned");
  return <IssueQueue {...props} issueList={issueList} scope={scope()} onScopeChange={setScope} onOpenIssue={() => true} />;
}

const rows = (): IssueExecutionItem[] =>
  ["alice", "bob"].map((subject) => ({
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
    id: subject,
    title: `${subject} task`,
    assignee: subject,
    assigneeSubject: subject,
    reporterSubject: "reporter",
    ccSubjects: [],
    service: { key: "orders", name: "Orders" },
    environmentKey: "test",
    type: "smart_analysis",
    status: "open",
    priority: "p2",
    revision: `${subject}:1`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaceStatus: "ready",
    agentRunning: false,
    resolvedAt: null,
  }));
beforeEach(() => {
  mocks.pins.mockResolvedValue([]);
  mocks.list.mockImplementation(async () => rows());
  mocks.versionMerges.mockResolvedValue({});
  mocks.role = "developer";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

for (const change of ["status", "assignee", "title"] as const)
  it(`preserves selection when a background ${change} change excludes it from the queue filter`, async () => {
    let items = [rows()[0]!, { ...rows()[0]!, id: "second", title: "second task" }];
    mocks.list.mockImplementation(async () => items);
    const [selected, setSelected] = createSignal("alice");
    const select = vi.fn<(key: string) => void>(setSelected);
    render(() => <Queue selectedId={selected()} userSubject="alice" onSelect={select} />);
    await screen.findByText("alice task");
    fireEvent.click(screen.getByLabelText("按状态筛选"));
    fireEvent.click(await screen.findByRole("option", { name: "未解决" }));
    fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "task" } });
    const updates = { status: { status: "resolved" as const }, assignee: { assigneeSubject: "bob" }, title: { title: "renamed" } };
    items = [{ ...items[0]!, ...updates[change], revision: "alice:2" }, items[1]!];
    // Let the explicit filter settle first; the background change arrives later.
    await settle();
    select.mockClear();
    feed.push({ changed: [items[0]!], removed: [] });
    await waitFor(() => expect(screen.queryByText("alice task")).toBeNull());
    expect(select).not.toHaveBeenCalled();
    expect(selected()).toBe("alice");
    // An explicit filter change can still select the first matching Issue.
    fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "second" } });
    await waitFor(() => expect(selected()).toBe("second"));
  });

it("shows a failed or running execution ahead of the business status", async () => {
  const [alice] = rows();
  mocks.list.mockResolvedValue([
    { ...alice!, workspaceStatus: "failed" },
    { ...alice!, id: "running", title: "running task", agentRunning: true },
    { ...alice!, id: "resolved", title: "resolved task", status: "resolved", workspaceStatus: "failed", resolvedAt: new Date().toISOString() },
  ]);
  render(() => <Queue selectedId="alice" userSubject="alice" onSelect={() => {}} />);
  await screen.findByText("alice task");
  fireEvent.click(screen.getByLabelText("按状态筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "全部工单" }));
  const badge = async (title: string) => (await screen.findByText(title)).closest("[role=listitem]")!.querySelector(".queue-status")!.textContent;
  expect(await badge("alice task")).toBe("执行失败");
  expect(await badge("running task")).toBe("执行中");
  // A resolved Issue keeps its business status even if its last Workspace operation failed.
  expect(await badge("resolved task")).toBe("已解决");
});

it("describes queue rows as openable with Enter or Space", async () => {
  const onSelect = vi.fn<(id: string) => void>();
  render(() => <Queue selectedId="" userSubject="alice" onSelect={onSelect} />);
  const row = (await screen.findByText("alice task")).closest<HTMLElement>("[role=listitem]")!;
  expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe("按 Enter 或空格打开工单");
  fireEvent.keyDown(row, { key: " " });
  expect(onSelect).toHaveBeenCalledWith("alice");
});

it("changes selection for an explicit identity change and for a removed Issue", async () => {
  let items = rows();
  mocks.list.mockImplementation(async () => items);
  const [selected, setSelected] = createSignal("alice");
  const [subject, setSubject] = createSignal("alice");
  render(() => <Queue selectedId={selected()} userSubject={subject()} onSelect={setSelected} />);
  await screen.findByText("alice task");
  setSubject("bob");
  await waitFor(() => expect(selected()).toBe("bob"));
  items = items.filter((item) => item.id !== "bob");
  feed.push({ changed: [], removed: ["bob"] });
  await waitFor(() => expect(selected()).toBe(""));
});

it("keeps original order within pinned and ordinary groups through pinning and filtering", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([
    { ...base, id: "first", title: "first task" },
    { ...base, id: "second", title: "second task", status: "pending" },
    { ...base, id: "other-owner", title: "other task", assigneeSubject: "bob" },
    { ...base, id: "third", title: "third task" },
    { ...base, id: "fourth", title: "fourth task", status: "resolved" },
  ]);
  // Pin preference order must not become a new within-group sort order.
  mocks.pins.mockResolvedValue(["fourth", "other-owner", "second"]);
  mocks.pin.mockResolvedValue(undefined);
  render(() => <Queue selectedId="" userSubject="alice" onSelect={() => {}} />);
  const order = () => screen.getAllByRole("listitem").map((item) => item.querySelector(".issue-key")?.textContent);
  await waitFor(() => expect(order()).toEqual(["second", "first", "third"]));
  fireEvent.click(screen.getByLabelText("按状态筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "全部工单" }));
  await waitFor(() => expect(order()).toEqual(["second", "fourth", "first", "third"]));
  expect(screen.queryByText("other task")).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "固定 third" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "固定 third" }));
  await waitFor(() => expect(order()).toEqual(["second", "third", "fourth", "first"]));
  fireEvent.click(screen.getByRole("button", { name: "取消固定 second" }));
  await waitFor(() => expect(order()).toEqual(["third", "fourth", "first", "second"]));
  await fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "fourth" } });
  await waitFor(() => expect(order()).toEqual(["fourth"]));
  await fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "" } });
  await waitFor(() => expect(order()).toEqual(["third", "fourth", "first", "second"]));
  fireEvent.click(screen.getByLabelText("按状态筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "未解决" }));
  await waitFor(() => expect(order()).toEqual(["third", "first", "second"]));
});

it("waits for saved pin preferences before changing an Issue's pin", async () => {
  let finish!: (pins: string[]) => void;
  mocks.pins.mockReturnValueOnce(
    new Promise<string[]>((resolve) => {
      finish = resolve;
    }),
  );
  mocks.pin.mockResolvedValue(undefined);
  render(() => <Queue selectedId="alice" userSubject="alice" onSelect={() => {}} />);
  const pending = await screen.findByRole("button", { name: "固定 alice" });
  fireEvent.click(pending);
  expect(mocks.pin).not.toHaveBeenCalled();
  expect(pending).toHaveProperty("disabled", true);
  finish(["alice"]);
  const loaded = await screen.findByRole("button", { name: "取消固定 alice" });
  await waitFor(() => expect(loaded).toHaveProperty("disabled", false));
  fireEvent.click(loaded);
  await waitFor(() => expect(mocks.pin).toHaveBeenCalledWith("alice", false));
  await screen.findByRole("button", { name: "固定 alice" });
});

it("allows a new pin preference after the initial preferences fail to load", async () => {
  let fail!: (error: Error) => void;
  mocks.pins.mockReturnValueOnce(
    new Promise<string[]>((_resolve, reject) => {
      fail = reject;
    }),
  );
  mocks.pin.mockResolvedValue(undefined);
  render(() => <Queue selectedId="alice" userSubject="alice" onSelect={() => {}} />);
  const pending = await screen.findByRole("button", { name: "固定 alice" });
  expect(pending).toHaveProperty("disabled", true);
  fail(new Error("pin_preferences_unavailable"));
  await screen.findByText("pin_preferences_unavailable");
  await waitFor(() => expect(pending).toHaveProperty("disabled", false));
  fireEvent.click(pending);
  await waitFor(() => expect(mocks.pin).toHaveBeenCalledWith("alice", true));
  await screen.findByRole("button", { name: "取消固定 alice" });
});

it("does not release a new identity's pin controls when the old preferences load", async () => {
  let finishOld!: (pins: string[]) => void, finishCurrent!: (pins: string[]) => void;
  mocks.pins.mockReturnValueOnce(
    new Promise<string[]>((resolve) => {
      finishOld = resolve;
    }),
  );
  mocks.pins.mockReturnValueOnce(
    new Promise<string[]>((resolve) => {
      finishCurrent = resolve;
    }),
  );
  const [subject, setSubject] = createSignal("alice");
  render(() => <Queue selectedId="" userSubject={subject()} onSelect={() => {}} />);
  await screen.findByRole("button", { name: "固定 alice" });
  setSubject("bob");
  const current = await screen.findByRole("button", { name: "固定 bob" });
  finishOld(["alice"]);
  await settle();
  expect(current).toHaveProperty("disabled", true);
  finishCurrent(["bob"]);
  await waitFor(() => expect(screen.getByRole("button", { name: "取消固定 bob" })).toHaveProperty("disabled", false));
});

it("says it is connecting while the list waits for its first snapshot, and that it is reconnecting after a failure", async () => {
  // The first snapshot never comes in this test; the feed drives the connection state instead.
  mocks.list.mockImplementationOnce(() => new Promise<IssueExecutionItem[]>(() => {}));
  render(() => <Queue selectedId="" userSubject="alice" onSelect={() => {}} />);
  expect((await screen.findByRole("status")).textContent).toBe("正在连接…");
  feed.retry();
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("推送连接失败，正在自动重连…"));
  feed.snapshot(rows());
  await screen.findByText("alice task");
  expect(screen.queryByText("推送连接失败，正在自动重连…")).toBeNull();
});

it("waits for an identity before opening the creation dialog", async () => {
  const [subject, setSubject] = createSignal("");
  render(() => <Queue selectedId="" userSubject={subject()} onSelect={() => {}} />);
  const create = screen.getByRole("button", { name: "新建工单" });
  expect(create).toHaveProperty("disabled", true);
  fireEvent.click(create);
  expect(screen.queryByRole("dialog", { name: "新建工单" })).toBeNull();
  setSubject("alice");
  await waitFor(() => expect(create).toHaveProperty("disabled", false));
  fireEvent.click(create);
  await screen.findByRole("dialog", { name: "新建工单" });
});

it("lists and keeps selected an Issue created here before and after its push arrives", async () => {
  const created = { ...rows()[0]!, id: "created", title: "newly created issue" };
  mocks.create.mockResolvedValueOnce(created);
  const [selected, setSelected] = createSignal("");
  render(() => <Queue selectedId={selected()} userSubject="alice" onSelect={setSelected} />);
  await screen.findByText("alice task");
  fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
  const dialog = await screen.findByRole("dialog", { name: "新建工单" });
  fireEvent.input(within(dialog).getByLabelText("工单标题"), { target: { value: created.title } });
  const save = within(dialog).getByRole("button", { name: "创建" });
  await waitFor(() => expect(save).toHaveProperty("disabled", false));
  fireEvent.click(save);
  await screen.findByText(created.title);
  expect(selected()).toBe(created.id);
  feed.push({ changed: [{ ...created, revision: "created:2" }], removed: [] });
  await settle();
  expect(screen.getByText(created.title)).toBeTruthy();
  expect(selected()).toBe(created.id);
});

for (const confirmed of [true, false])
  it(`reconciles creation without resending (known key: ${confirmed})`, async () => {
    const key = "ISSUE-20261126-123";
    mocks.create.mockRejectedValueOnce(confirmed ? new IssueCreatedError("issue_created_enqueue_unconfirmed", key) : new TypeError("Failed to fetch"));
    render(() => <Queue selectedId="alice" userSubject="alice" onSelect={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
    const form = await screen.findByRole("dialog", { name: "新建工单" });
    fireEvent.input(within(form).getByLabelText("工单标题"), { target: { value: "receipt fixture" } });
    const save = within(form).getByRole("button", { name: "创建" });
    await waitFor(() => expect(save).toHaveProperty("disabled", false));
    fireEvent.click(save);
    const receipt = await screen.findByRole("dialog", { name: confirmed ? "工单已创建" : "创建结果待核对" });
    expect(screen.queryByRole("button", { name: "创建" })).toBeNull();
    expect(within(receipt).queryByRole("link")?.getAttribute("href")).toBe(confirmed ? `/?issue=${key}` : undefined);
    fireEvent.click(within(receipt).getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
    expect(await screen.findByLabelText("工单标题")).toHaveProperty("value", confirmed ? "" : "receipt fixture");
    expect(mocks.create).toHaveBeenCalledOnce();
  });

it("does not select an Issue created after the queue unmounts", async () => {
  let finish!: () => void;
  mocks.create.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ...rows()[0]!, id: "late-created" });
      }),
  );
  const selected = vi.fn<(key: string) => void>();
  const view = render(() => <Queue selectedId="alice" userSubject="alice" onSelect={selected} />);
  fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
  const dialog = await screen.findByRole("dialog", { name: "新建工单" });
  fireEvent.input(within(dialog).getByLabelText("工单标题"), { target: { value: "pending creation" } });
  const save = within(dialog).getByRole("button", { name: "创建" });
  await waitFor(() => expect(save).toHaveProperty("disabled", false));
  fireEvent.click(save);
  await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
  view.unmount();
  selected.mockClear();
  finish();
  await settle();
  expect(selected).not.toHaveBeenCalled();
});

for (const outcome of ["success", "failure"] as const)
  it(`keeps a new identity's creation pending after the old creation ${outcome}`, async () => {
    let finishOld!: () => void, finishCurrent!: () => void;
    mocks.create.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finishOld = outcome === "success" ? () => resolve({ ...rows()[0]!, id: "old-created", assigneeSubject: "alice" }) : () => reject(new Error("old_creation_failed"));
        }),
    );
    mocks.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCurrent = () =>
            resolve({
              ...rows()[1]!,
              id: "bob-created",
              title: "bob creation",
              assigneeSubject: "bob",
              priority: "p2",
              status: "open",
              service: { key: "orders", name: "Orders" },
              environmentKey: "prod",
              updatedAt: new Date().toISOString(),
            });
        }),
    );
    const [subject, setSubject] = createSignal("alice");
    const selected = vi.fn<(key: string) => void>();
    render(() => <Queue selectedId="" userSubject={subject()} onSelect={selected} />);
    fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
    const old = await screen.findByRole("dialog", { name: "新建工单" });
    fireEvent.input(within(old).getByLabelText("工单标题"), { target: { value: "alice creation" } });
    const firstSave = within(old).getByRole("button", { name: "创建" });
    await waitFor(() => expect(firstSave).toHaveProperty("disabled", false));
    fireEvent.click(firstSave);
    await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    setSubject("bob");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建工单" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
    const current = await screen.findByRole("dialog", { name: "新建工单" });
    expect(within(current).getByLabelText("工单标题")).toHaveProperty("value", "");
    fireEvent.input(within(current).getByLabelText("工单标题"), { target: { value: "bob creation" } });
    const currentSave = within(current).getByRole("button", { name: "创建" });
    await waitFor(() => expect(currentSave).toHaveProperty("disabled", false));
    fireEvent.click(currentSave);
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    finishOld();
    await settle();
    expect(screen.getByRole("dialog", { name: "新建工单" })).toBeTruthy();
    expect(currentSave).toHaveProperty("disabled", true);
    expect(screen.queryByText("old_creation_failed")).toBeNull();
    expect(selected).not.toHaveBeenCalledWith("old-created");
    finishCurrent();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建工单" })).toBeNull());
    expect(selected).toHaveBeenCalledWith("bob-created");
  });

for (const outcome of ["success", "failure"] as const)
  it(`ignores an old identity's pin ${outcome} while the current identity has a pending pin`, async () => {
    let finishOld!: () => void, finishCurrent!: () => void;
    mocks.pin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          finishOld = outcome === "success" ? resolve : () => reject(new Error("old_identity_pin_failed"));
        }),
    );
    mocks.pin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCurrent = resolve;
        }),
    );
    const [subject, setSubject] = createSignal("alice");
    render(() => <Queue selectedId="" userSubject={subject()} onSelect={() => {}} />);
    const previous = await screen.findByRole("button", { name: "固定 alice" });
    await waitFor(() => expect(previous).toHaveProperty("disabled", false));
    fireEvent.click(previous);
    setSubject("bob");
    const button = await screen.findByRole("button", { name: "固定 bob" });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    fireEvent.click(button);
    await waitFor(() => expect(mocks.pin).toHaveBeenCalledTimes(2));
    finishOld();
    await settle();
    expect(button).toHaveProperty("disabled", true);
    expect(screen.queryByText("old_identity_pin_failed")).toBeNull();
    finishCurrent();
    await screen.findByRole("button", { name: "取消固定 bob" });
  });

it("filters by assigned, reported, CC and all scopes while keeping pins assignee-only", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([
    { ...base, id: "assigned", title: "assigned task" },
    { ...base, id: "reported", title: "reported task", assigneeSubject: "bob", reporterSubject: "alice" },
    { ...base, id: "copied", title: "copied task", assigneeSubject: null, ccSubjects: ["alice", "carol"] },
    { ...base, id: "unrelated", title: "unrelated task", assigneeSubject: null },
  ]);
  render(() => <Queue selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  const titles = () => screen.getAllByRole("listitem").map((item) => item.querySelector(".queue-title")?.textContent);
  // The default scope preserves the previous assignee-only queue.
  await waitFor(() => expect(titles()).toEqual(["assigned task"]));
  const choose = async (label: string) => {
    fireEvent.click(screen.getByLabelText("按范围筛选"));
    fireEvent.click(await screen.findByRole("option", { name: label }));
  };
  await choose("我报告的");
  await waitFor(() => expect(titles()).toEqual(["reported task"]));
  expect(screen.queryByRole("button", { name: "固定 reported" })).toBeNull();
  await choose("抄送我的");
  await waitFor(() => expect(titles()).toEqual(["copied task"]));
  await choose("全部");
  await waitFor(() => expect(titles()).toEqual(["assigned task", "reported task", "copied task", "unrelated task"]));
  // Unassigned and other people's Issues are visible but cannot be pinned by the current user.
  expect(screen.getByRole("button", { name: "固定 assigned" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "固定 unrelated" })).toBeNull();
});

it("reveals an external selection by widening to a scope that contains it", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([
    { ...base, id: "assigned", title: "assigned task" },
    { ...base, id: "copied", title: "copied task", assigneeSubject: "bob", ccSubjects: ["alice"] },
    { ...base, id: "unrelated", title: "unrelated task", assigneeSubject: "bob" },
  ]);
  const [reveal, setReveal] = createSignal<Parameters<typeof IssueQueue>[0]["reveal"]>(undefined);
  const [selected, setSelected] = createSignal("assigned");
  render(() => <Queue selectedId={selected()} keepExternalSelection userSubject="alice" reveal={reveal()} onSelect={setSelected} />);
  await screen.findByText("assigned task");
  setSelected("copied");
  setReveal({ key: "copied", subject: "alice", issue: { assigneeSubject: "bob", reporterSubject: "reporter", ccSubjects: ["alice"], status: "open", workspaceStatus: "ready", agentRunning: false } });
  await screen.findByText("copied task");
  expect(screen.getByLabelText("按范围筛选").textContent).toContain("抄送我的");
  setSelected("unrelated");
  setReveal({ key: "unrelated", subject: "alice", issue: { assigneeSubject: "bob", reporterSubject: "reporter", ccSubjects: [], status: "open", workspaceStatus: "ready", agentRunning: false } });
  await screen.findByText("unrelated task");
  expect(screen.getByLabelText("按范围筛选").textContent).toContain("全部");
  // A scope that already contains the revealed Issue is kept.
  setSelected("copied");
  setReveal({ key: "copied", subject: "alice", issue: { assigneeSubject: "bob", reporterSubject: "reporter", ccSubjects: ["alice"], status: "open", workspaceStatus: "ready", agentRunning: false } });
  await waitFor(() => expect(screen.getByText("unrelated task")).toBeTruthy());
  expect(screen.getByLabelText("按范围筛选").textContent).toContain("全部");
  expect(selected()).toBe("copied");
});

it("lists unresolved Issues by default and shows every status to reveal a resolved one", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([base, { ...base, id: "done", title: "done task", status: "resolved", resolvedAt: new Date().toISOString() }]);
  const [reveal, setReveal] = createSignal<Parameters<typeof IssueQueue>[0]["reveal"]>(undefined);
  const [selected, setSelected] = createSignal("alice");
  render(() => <Queue selectedId={selected()} keepExternalSelection userSubject="alice" reveal={reveal()} onSelect={setSelected} />);
  await screen.findByText("alice task");
  expect(screen.getByLabelText("按状态筛选").textContent).toContain("未解决");
  expect(screen.queryByText("done task")).toBeNull();
  // An unresolved Issue keeps the status filter.
  setReveal({ key: "alice", subject: "alice", issue: { assigneeSubject: "alice", reporterSubject: "reporter", ccSubjects: [], status: "open", workspaceStatus: "ready", agentRunning: false } });
  await settle();
  expect(screen.getByLabelText("按状态筛选").textContent).toContain("未解决");
  setSelected("done");
  setReveal({ key: "done", subject: "alice", issue: { assigneeSubject: "alice", reporterSubject: "reporter", ccSubjects: [], status: "resolved", workspaceStatus: "ready", agentRunning: false } });
  await screen.findByText("done task");
  expect(screen.getByLabelText("按状态筛选").textContent).toContain("全部工单");
});

it("opens with a home count's status filter and filters execution state and unassigned Issues", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([
    { ...base, id: "failed", title: "failed task", workspaceStatus: "failed" },
    { ...base, id: "running", title: "running task", agentRunning: true },
    { ...base, id: "free", title: "free task", assigneeSubject: null, assignee: null, reporterSubject: "alice" },
    { ...base, id: "done", title: "done task", status: "resolved", workspaceStatus: "failed", resolvedAt: new Date().toISOString() },
  ]);
  const [selected, setSelected] = createSignal("");
  const select = vi.fn<(id: string, automatic?: boolean) => void>((id) => setSelected(id));
  render(() => <Queue selectedId={selected()} userSubject="alice" initialStatus="failed" onSelect={select} />);
  await screen.findByText("failed task");
  expect(screen.getByLabelText("按状态筛选").textContent).toContain("执行失败");
  expect(screen.queryByText("running task")).toBeNull();
  expect(screen.queryByText("done task")).toBeNull();
  // The queue selects the first match, as with any filter change, and says the choice was its own.
  await waitFor(() => expect(selected()).toBe("failed"));
  expect(select).toHaveBeenCalledWith("failed", true);
  fireEvent.click(screen.getByLabelText("按状态筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "正在执行" }));
  await screen.findByText("running task");
  expect(screen.queryByText("failed task")).toBeNull();
  fireEvent.click(screen.getByLabelText("按范围筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "全部" }));
  fireEvent.click(screen.getByLabelText("按状态筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "未分配" }));
  await screen.findByText("free task");
  expect(screen.queryByText("running task")).toBeNull();
});

it("says how many matching version Issues the flat list leaves out and offers the tree", async () => {
  const base = rows()[0]!;
  mocks.list.mockResolvedValue([
    { ...base, id: "plain", title: "plain task", workspaceStatus: "failed" },
    { ...base, id: "main", title: "main task", versionName: "1.0.0" },
    { ...base, id: "child", title: "child task", parentId: "main", workspaceStatus: "failed" },
  ]);
  const versions = vi.fn<() => void>();
  const view = render(() => <Queue selectedId="plain" userSubject="alice" initialStatus="failed" onSelect={() => {}} onShowVersions={versions} />);
  await screen.findByText("plain task");
  expect(screen.getByText("另有 1 张版本工单符合筛选")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "在版本中查看" }));
  expect(versions).toHaveBeenCalledOnce();
  view.unmount();
  // An ordinary visit to the list keeps it free of the note.
  render(() => <Queue selectedId="plain" userSubject="alice" onSelect={() => {}} onShowVersions={versions} />);
  await screen.findByText("plain task");
  expect(screen.queryByText(/张版本工单符合筛选/)).toBeNull();
});

it("offers the other Issues and a new one when the chosen scope is empty", async () => {
  const bob = rows()[1]!;
  mocks.list.mockResolvedValue([bob, { ...bob, id: "carol", title: "carol task", assigneeSubject: "carol" }]);
  const [selected, setSelected] = createSignal("");
  render(() => <Queue selectedId={selected()} userSubject="alice" onSelect={setSelected} />);
  const empty = (await screen.findByText("分配给你的 0 张")).closest<HTMLElement>(".queue-scope-empty")!;
  fireEvent.click(within(empty).getByRole("button", { name: "新建工单" }));
  expect(await screen.findByRole("dialog", { name: "新建工单" })).toBeTruthy();
  fireEvent.click(within(empty).getByRole("button", { name: "查看全部（2）" }));
  await screen.findByText("bob task");
  expect(screen.getByLabelText("按范围筛选").textContent).toContain("全部");
  expect(screen.getByText("carol task")).toBeTruthy();
  await waitFor(() => expect(selected()).toBe("bob"));
  // The count keeps the other filters; with nothing to offer the queue says so plainly.
  fireEvent.click(screen.getByLabelText("按范围筛选"));
  fireEvent.click(await screen.findByRole("option", { name: "我报告的" }));
  await screen.findByText("你报告的 0 张");
  fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "carol" } });
  await screen.findByRole("button", { name: "查看全部（1）" });
  fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "nobody" } });
  await screen.findByText("没有匹配的工单");
  expect(screen.queryByRole("button", { name: /查看全部/ })).toBeNull();
});

it("asks for the title and description of a new Issue first and marks what it requires", async () => {
  render(() => <Queue selectedId="" userSubject="alice" onSelect={() => {}} />);
  await screen.findByText("alice task");
  fireEvent.click(screen.getByRole("button", { name: "新建工单" }));
  const dialog = await screen.findByRole("dialog", { name: "新建工单" });
  const order = ["工单标题", "工单描述", "工单处理方式", "工单服务", "工单优先级", "工单处理人"].map((label) => within(dialog).getByLabelText(label));
  for (const [index, field] of order.slice(1).entries()) expect(order[index]!.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const required = [...dialog.querySelectorAll(".create-required")].map((mark) => mark.parentElement?.textContent);
  expect(required).toEqual(["标题*", "入口服务*"]);
  // The related-Issue label states the limit, not how many candidates exist.
  expect(within(dialog).getByText("关联工单（最多 20 个）")).toBeTruthy();
});

/** A version with three children (one depends on another) next to an ordinary Issue, newest first as the server lists them. */
function versionRows(): IssueExecutionItem[] {
  const base = rows()[0]!;
  const approval = (state: "pending" | "approved" | "stale") => ({
    state,
    by: state === "pending" ? null : "李娜",
    at: state === "pending" ? null : "2026-12-04T00:00:00Z",
  });
  const main: IssueExecutionItem = { ...base, id: "ISSUE-20261201-001", title: "v8.6.0 版本", versionName: "v8.6.0", environmentKey: "dev", type: "feature_development", revision: "main:1" };
  const child = (id: string, title: string, createdAt: string, fields: Partial<IssueExecutionItem>): IssueExecutionItem => ({
    ...base,
    id,
    title,
    createdAt,
    parentId: main.id,
    environmentKey: "dev",
    type: "feature_development",
    revision: `${id}:1`,
    ...fields,
  });
  const upstream = child("ISSUE-20261201-002", "入库审核时间刷数", "2026-12-01T00:00:00Z", { approval: approval("approved") });
  const downstream = child("ISSUE-20261130-001", "入库单批量审核", "2026-11-30T00:00:00Z", { approval: approval("pending"), dependsOn: [upstream.id] });
  const billing = child("ISSUE-20261202-001", "供应商对账单", "2026-12-02T00:00:00Z", { approval: approval("stale"), service: { key: "billing", name: "Billing" } });
  return [billing, upstream, downstream, main, { ...base, id: "ordinary", title: "ordinary task" }];
}
const treeTitles = () =>
  within(screen.getByRole("list", { name: "版本" }))
    .getAllByRole("listitem")
    .map((item) => item.querySelector(".version-folder-name strong, .queue-title")?.textContent);

it("shows versions as folders of their children in dependency order and keeps selecting through the tree", async () => {
  const members = versionRows();
  mocks.list.mockResolvedValue(members);
  // Merge state is not in the summaries; the tree reads it for its versions.
  mocks.versionMerges.mockResolvedValue({ "ISSUE-20261201-002": "merged", "ISSUE-20261202-001": "outdated", "ISSUE-20261130-001": "unmerged" });
  const [selected, setSelected] = createSignal("");
  const [reveal, setReveal] = createSignal<Parameters<typeof IssueQueue>[0]["reveal"]>(undefined);
  render(() => <Queue tree selectedId={selected()} userSubject="alice" reveal={reveal()} onSelect={setSelected} />);
  await waitFor(() => expect(treeTitles()).toEqual(["v8.6.0", "入库审核时间刷数", "入库单批量审核", "供应商对账单"]));
  // The first visible row is the version's main Issue.
  await waitFor(() => expect(selected()).toBe("ISSUE-20261201-001"));
  const folder = screen.getByText("v8.6.0").closest<HTMLElement>("[role=listitem]")!;
  expect(folder.getAttribute("aria-current")).toBe("true");
  expect(folder.textContent).toContain("待批准 2");
  // Merged children include those with newer commits not merged yet.
  await waitFor(() => expect(folder.textContent).toContain("2/3 已合入"));
  expect(within(folder).getByText("Orders")).toBeTruthy();
  expect(within(folder).getByText("Billing")).toBeTruthy();
  const childRow = (title: string) => screen.getByText(title).closest<HTMLElement>("[role=listitem]")!;
  // The upstream is merged, so the dependency is only named.
  expect(childRow("入库单批量审核").textContent).toContain("依赖 入库审核时间刷数");
  expect(childRow("入库单批量审核").querySelector(".version-state")?.textContent).toBe("待批准");
  expect(childRow("供应商对账单").querySelector(".version-state")?.textContent).toBe("有新提交");
  expect(childRow("入库审核时间刷数").querySelector(".version-state")?.textContent).toBe("已合入");
  expect(screen.queryByText("ordinary task")).toBeNull();
  // A merge advances the members' revisions, so the tree reads the states again.
  mocks.versionMerges.mockResolvedValue({ "ISSUE-20261201-002": "unmerged", "ISSUE-20261202-001": "outdated", "ISSUE-20261130-001": "unmerged" });
  feed.push({ changed: [{ ...members[1]!, revision: "ISSUE-20261201-002:2" }], removed: [] });
  await waitFor(() => expect(childRow("入库单批量审核").textContent).toContain("上游未合入：入库审核时间刷数"));
  expect(childRow("入库审核时间刷数").querySelector(".version-state")?.textContent).toBe("已批准");
  expect(folder.textContent).toContain("1/3 已合入");

  fireEvent.click(childRow("入库单批量审核"));
  await waitFor(() => expect(selected()).toBe("ISSUE-20261130-001"));
  await waitFor(() => expect(childRow("入库单批量审核").getAttribute("aria-current")).toBe("true"));

  // Collapsing hides the children without changing the selection; expanding restores them.
  fireEvent.click(within(folder).getByRole("button", { name: "收起版本 v8.6.0" }));
  await waitFor(() => expect(treeTitles()).toEqual(["v8.6.0"]));
  expect(within(folder).getByRole("button", { name: "展开版本 v8.6.0" }).getAttribute("aria-expanded")).toBe("false");
  await settle();
  expect(selected()).toBe("ISSUE-20261130-001");
  fireEvent.click(within(folder).getByRole("button", { name: "展开版本 v8.6.0" }));
  await waitFor(() => expect(treeTitles()).toHaveLength(4));
  // Opening a child from elsewhere opens its collapsed folder.
  fireEvent.click(within(folder).getByRole("button", { name: "收起版本 v8.6.0" }));
  await waitFor(() => expect(treeTitles()).toHaveLength(1));
  setReveal({
    key: "ISSUE-20261202-001",
    subject: "alice",
    issue: { assigneeSubject: "alice", reporterSubject: "reporter", ccSubjects: [], status: "open", workspaceStatus: "ready", agentRunning: false },
  });
  await waitFor(() => expect(treeTitles()).toHaveLength(4));

  // A matching child keeps its whole version; an explicit filter that hides everything clears the selection.
  fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "对账" } });
  await settle();
  expect(treeTitles()).toEqual(["v8.6.0", "入库审核时间刷数", "入库单批量审核", "供应商对账单"]);
  fireEvent.input(screen.getByLabelText("搜索工单"), { target: { value: "no such issue" } });
  await screen.findByText("没有匹配的版本");
  await waitFor(() => expect(selected()).toBe(""));
});

it("creates a version from the tree with a validated version name that the title follows", async () => {
  const created = { ...versionRows()[3]!, id: "ISSUE-20261206-009", versionName: "v8.7.0", title: "v8.7.0" };
  mocks.create.mockResolvedValueOnce(created);
  const [selected, setSelected] = createSignal("");
  render(() => <Queue tree selectedId={selected()} userSubject="alice" onSelect={setSelected} />);
  expect(screen.queryByRole("button", { name: "新建工单" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新建版本" }));
  const dialog = await screen.findByRole("dialog", { name: "新建版本" });
  const save = within(dialog).getByRole("button", { name: "创建" });
  fireEvent.input(within(dialog).getByLabelText("版本号"), { target: { value: "8.7 bad" } });
  expect((await within(dialog).findByText(/版本号只能包含/)).textContent).toContain("最多 64 个字符");
  expect(save).toHaveProperty("disabled", true);
  fireEvent.input(within(dialog).getByLabelText("版本号"), { target: { value: "v8.7.0" } });
  await waitFor(() => expect(within(dialog).getByLabelText("工单标题")).toHaveProperty("value", "v8.7.0"));
  expect(within(dialog).queryByText(/版本号只能包含/)).toBeNull();
  // A version's main Issue always plans from production; the dialog offers no work-mode choice.
  expect(within(dialog).queryByLabelText("工单处理方式")).toBeNull();
  await waitFor(() => expect(save).toHaveProperty("disabled", false));
  fireEvent.click(save);
  await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
  const [input] = mocks.create.mock.calls[0]!;
  expect(input).toMatchObject({ versionName: "v8.7.0", title: "v8.7.0", workMode: "production_analysis", serviceKey: "orders" });
  expect(input).not.toHaveProperty("parentIssueKey");
  await waitFor(() => expect(selected()).toBe(created.id));
  expect(screen.queryByRole("dialog", { name: "新建版本" })).toBeNull();
});

it("creates a child from its version folder and offers no creation in the tree to other roles", async () => {
  mocks.list.mockResolvedValue(versionRows());
  render(() => <Queue tree selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  const folder = (await screen.findByText("v8.6.0")).closest<HTMLElement>("[role=listitem]")!;
  fireEvent.click(within(folder).getByRole("button", { name: "新建子工单 v8.6.0" }));
  const dialog = await screen.findByRole("dialog", { name: "新建子工单" });
  expect(dialog.querySelector(".create-issue-parent")?.textContent).toContain("v8.6.0");
  cleanup();
  mocks.role = "product";
  render(() => <Queue tree selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  const productFolder = (await screen.findByText("v8.6.0")).closest<HTMLElement>("[role=listitem]")!;
  expect(within(productFolder).queryByRole("button", { name: "新建子工单 v8.6.0" })).toBeNull();
  expect(screen.queryByRole("button", { name: "新建版本" })).toBeNull();
  expect(screen.queryByRole("button", { name: "新建工单" })).toBeNull();
  expect(screen.queryByRole("group", { name: "新建" })).toBeNull();
});

it("offers every version when the tree's scope holds none, and a new version only to roles that create them", async () => {
  mocks.list.mockResolvedValue(versionRows().map((row) => ({ ...row, assigneeSubject: "bob" })));
  render(() => <Queue tree selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  const empty = (await screen.findByText("分配给你的版本 0 个")).closest<HTMLElement>(".queue-scope-empty")!;
  expect(within(empty).getByRole("button", { name: "新建版本" })).toBeTruthy();
  fireEvent.click(within(empty).getByRole("button", { name: "查看全部（1）" }));
  await screen.findByText("v8.6.0");
  cleanup();
  mocks.role = "product";
  render(() => <Queue tree selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  const productEmpty = (await screen.findByText("分配给你的版本 0 个")).closest<HTMLElement>(".queue-scope-empty")!;
  expect(within(productEmpty).queryByRole("button", { name: "新建版本" })).toBeNull();
});

it("keeps versions and their children out of the flat queue and its create button outside the version tree", async () => {
  mocks.list.mockResolvedValue(versionRows());
  render(() => <Queue selectedId="" keepExternalSelection userSubject="alice" onSelect={() => {}} />);
  await screen.findByText("ordinary task");
  expect(screen.queryByRole("list", { name: "版本" })).toBeNull();
  expect(screen.getAllByRole("listitem").map((item) => item.querySelector(".queue-title")?.textContent)).toEqual(["ordinary task"]);
  expect(screen.getByRole("button", { name: "新建工单" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "新建版本" })).toBeNull();
});
