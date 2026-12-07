import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monacoTestState } from "../test-monaco";
import CodeBrowser from "./CodeBrowser";
import { createSignal } from "solid-js";
import { issuePilotConfig } from "../../../../issue-pilot.config.ts";
import { copyText } from "../ui/clipboard";
import { settle } from "../test-settle";
vi.mock("../ui/clipboard", () => ({ copyText: vi.fn<typeof import("../ui/clipboard").copyText>() }));

const api = vi.hoisted(() => ({
  loadSourceRepositories: vi.fn<typeof import("../data/client").loadSourceRepositories>(),
  loadSourceTree: vi.fn<typeof import("../data/client").loadSourceTree>(),
  loadSourceFile: vi.fn<typeof import("../data/client").loadSourceFile>(),
  saveSourceFile: vi.fn<typeof import("../data/client").saveSourceFile>(),
  searchSource: vi.fn<typeof import("../data/client").searchSource>(),
  loadSourceDiff: vi.fn<typeof import("../data/client").loadSourceDiff>(),
  loadSourceDiffFile: vi.fn<typeof import("../data/client").loadSourceDiffFile>(),
  loadSourceIssueDiff: vi.fn<typeof import("../data/client").loadSourceIssueDiff>(),
  loadSourceIssueDiffFile: vi.fn<typeof import("../data/client").loadSourceIssueDiffFile>(),
  discardSourcePaths: vi.fn<typeof import("../data/client").discardSourcePaths>(),
  commitSourceChanges: vi.fn<typeof import("../data/client").commitSourceChanges>(),
  loadSourceHistory: vi.fn<typeof import("../data/client").loadSourceHistory>(),
  loadSourceCommit: vi.fn<typeof import("../data/client").loadSourceCommit>(),
  loadSourceCommitFile: vi.fn<typeof import("../data/client").loadSourceCommitFile>(),
  loadSourceBlame: vi.fn<typeof import("../data/client").loadSourceBlame>(),
  createSourceFile: vi.fn<typeof import("../data/client").createSourceFile>(),
  createSourceDirectory: vi.fn<typeof import("../data/client").createSourceDirectory>(),
  deleteSourcePath: vi.fn<typeof import("../data/client").deleteSourcePath>(),
  renameSourcePath: vi.fn<typeof import("../data/client").renameSourcePath>(),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), ...api }));
const revision = "c".repeat(40);
const changedFile: import("../data/client").SourceCommitFile = { path: "a.txt", previousPath: null, status: "modified" };
const file = (path: string, content = `${path} content`) => ({ path, content, size: content.length, sha256: "a".repeat(64) });
type BrowserProps = Partial<Parameters<typeof CodeBrowser>[0]>;
const mount = (overrides: BrowserProps = {}) =>
  render(() => <CodeBrowser issueKey="ISSUE-20261017-001" agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} {...overrides} />);
const clickReady = async (name: string | RegExp) => {
  await waitFor(() => expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name }));
};
const open = async (name = "a.txt") => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(name.replaceAll(".", "\\.")) }));
  return (await screen.findByLabelText(`代码内容 ${name}`)) as HTMLTextAreaElement;
};

describe("native code browser", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.loadSourceRepositories.mockResolvedValue([{ name: "app", url: "https://example.test/app.git", branch: "main", baseCommit: null, access: "write" }]);
    api.loadSourceTree.mockResolvedValue({ path: "", entries: ["a.txt", "b.txt"].map((name) => ({ name, path: name, type: "file", size: 12 })), truncated: false });
    api.loadSourceFile.mockImplementation(async (_key: string, _repo: string, path: string) => file(path));
    api.saveSourceFile.mockImplementation(async (_key: string, _repo: string, path: string, content: string) => ({ ...file(path, content), sha256: "b".repeat(64) }));
    api.searchSource.mockResolvedValue({ matches: [{ path: "b.txt", line: 1, column: 1, preview: "needle" }], truncated: false });
    api.loadSourceDiff.mockResolvedValue({ files: [], truncated: false });
    api.loadSourceIssueDiff.mockResolvedValue({ base: "e".repeat(40), versionBranch: null, files: [], truncated: false });
    api.loadSourceDiffFile.mockResolvedValue({
      file: changedFile,
      before: { path: "a.txt", version: "head", content: "before" },
      after: { path: "a.txt", version: "working-tree", content: "after" },
    });
    api.loadSourceHistory.mockResolvedValue({
      nextCursor: null,
      commits: [{ hash: revision, shortHash: "cccccccc", parents: [], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Saved change" }],
      truncated: false,
    });
    api.loadSourceCommit.mockResolvedValue({ files: [changedFile], truncated: false });
    api.loadSourceCommitFile.mockResolvedValue({
      file: changedFile,
      before: { path: "a.txt", revision: "b".repeat(40), content: "old revision" },
      after: { path: "a.txt", revision, content: "new revision" },
    });
    api.loadSourceBlame.mockResolvedValue({ path: "a.txt", line: 1, commit: revision, shortCommit: "cccccccc", author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Saved change" });
    api.createSourceFile.mockImplementation(async (_key: string, _repo: string, path: string) => file(path, ""));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("saves only on request, with Ctrl+S or the save button, using the read hash", async () => {
    mount();
    const editor = await open();
    expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存");
    await fireEvent.input(editor, { target: { value: "edited" } });
    expect(screen.getByLabelText("文件保存状态").textContent).toBe("● 未保存");
    // No timer writes a draft: only an explicit request does.
    await settle();
    expect(api.saveSourceFile).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", "edited", "a".repeat(64)));
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存"));
    await fireEvent.input(editor, { target: { value: "edited again" } });
    await clickReady("保存");
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenLastCalledWith("ISSUE-20261017-001", "app", "a.txt", "edited again", "b".repeat(64)));
    expect(api.saveSourceFile).toHaveBeenCalledTimes(2);
  });

  it("keeps a draft editable but never saves it while the Agent runs", async () => {
    const [running, setRunning] = createSignal(true);
    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" agentRunning={running()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    const editor = await open();
    expect(editor.readOnly).toBe(false);
    await fireEvent.input(editor, { target: { value: "draft during a run" } });
    expect(screen.getByText("Agent 运行中，结束后可保存")).toBeTruthy();
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await settle();
    expect(api.saveSourceFile).not.toHaveBeenCalled();
    setRunning(false);
    await waitFor(() => expect(screen.queryByText("Agent 运行中，结束后可保存")).toBeNull());
    await clickReady("保存");
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", "draft during a run", "a".repeat(64)));
  });

  it("follows a clean file on disk after Agent activity and keeps the cursor", async () => {
    const [activity, setActivity] = createSignal(0);
    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" workspaceActivity={activity()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    api.loadSourceFile.mockResolvedValueOnce(file("a.txt", "first\nsecond\n"));
    const editor = await open();
    editor.setSelectionRange(8, 8);
    api.loadSourceFile.mockResolvedValueOnce({ ...file("a.txt", "first\nsecond\nthird\n"), sha256: "c".repeat(64) });
    setActivity(1);
    await waitFor(() => expect(editor.value).toBe("first\nsecond\nthird\n"));
    expect(editor.selectionStart).toBe(8);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存");
  });

  it("keeps a dirty draft when the file changes on disk and offers diff, overwrite and discard", async () => {
    const [activity, setActivity] = createSignal(0);
    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" workspaceActivity={activity()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    const editor = await open();
    await fireEvent.input(editor, { target: { value: "my draft" } });
    const disk = { ...file("a.txt", "agent version"), sha256: "c".repeat(64) };
    api.loadSourceFile.mockResolvedValue(disk);
    setActivity(1);
    const bar = await screen.findByRole("alert");
    expect(bar.textContent).toContain("磁盘上的文件已被修改");
    expect(editor.value).toBe("my draft");
    fireEvent.click(within(bar).getByRole("button", { name: "查看差异" }));
    const diff = await screen.findByRole("region", { name: "代码差异" });
    expect(diff.querySelector('[data-side="original"]')?.textContent).toBe("agent version");
    expect(diff.querySelector('[data-side="modified"]')?.textContent).toBe("my draft");
    fireEvent.click(screen.getByRole("button", { name: "关闭差异" }));
    // Overwrite re-reads the disk hash, so the write still replaces exactly the version the user saw.
    api.loadSourceFile.mockResolvedValueOnce({ ...disk, sha256: "d".repeat(64) });
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "用我的覆盖" }));
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", "my draft", "d".repeat(64)));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

    await fireEvent.input(await screen.findByLabelText("代码内容 a.txt"), { target: { value: "second draft" } });
    api.saveSourceFile.mockRejectedValueOnce(new Error("source_file_changed"));
    api.loadSourceFile.mockResolvedValue({ ...file("a.txt", "newer agent version"), sha256: "e".repeat(64) });
    fireEvent.keyDown(screen.getByLabelText("代码内容 a.txt"), { key: "s", ctrlKey: true });
    const refused = await screen.findByRole("alert");
    expect(refused.textContent).toContain("磁盘上的文件已被修改");
    expect((screen.getByLabelText("代码内容 a.txt") as HTMLTextAreaElement).value).toBe("second draft");
    fireEvent.click(within(refused).getByRole("button", { name: "放弃我的" }));
    await waitFor(() => expect(screen.getByLabelText("代码内容 a.txt")).toHaveProperty("value", "newer agent version"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存");
  });

  it("shows why a file is read-only", async () => {
    api.loadSourceRepositories.mockResolvedValue([{ name: "app", url: "https://example.test/app.git", branch: "main", baseCommit: "f".repeat(40), access: "read" }]);
    const view = mount({ environment: "prod" });
    await open();
    expect(screen.getByLabelText("只读原因").textContent).toBe("只读 · 生产快照 ffffffff");
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    view.unmount();
    mount({ environment: "dev", resolved: true });
    fireEvent.click(await screen.findByRole("button", { name: "资源管理器" }));
    await open();
    expect(screen.getByLabelText("只读原因").textContent).toBe("只读 · 已解决");
  });

  it("releases the editor when a comparison supersedes an in-flight save", async () => {
    let finish!: (value: ReturnType<typeof file>) => void;
    api.saveSourceFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    const editor = await open();
    await fireEvent.input(editor, { target: { value: "edited" } });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("保存中…"));
    // A read-only comparison owns the panel while the save is still in flight; the save must settle anyway.
    fireEvent.click(screen.getByRole("button", { name: "源代码管理" }));
    fireEvent.click(await screen.findByRole("button", { name: /Saved change/ }));
    fireEvent.click(await screen.findByRole("button", { name: /提交文件 a\.txt/ }));
    await waitFor(() => expect(api.loadSourceCommitFile).toHaveBeenCalledTimes(1));
    finish({ ...file("a.txt", "edited"), sha256: "b".repeat(64) });
    fireEvent.click(await screen.findByRole("button", { name: "关闭差异" }));
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存"));
  });

  it("refreshes changes after Agent activity and keeps Changes visible when Graph history fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let modified = false;
    api.loadSourceHistory.mockRejectedValue(new Error("source_history_failed"));
    api.loadSourceDiff.mockImplementation(async () => ({ files: modified ? [changedFile] : [], truncated: false }));
    const [activity, setActivity] = createSignal(0);
    render(() => (
      <CodeBrowser issueKey="ISSUE-20261017-001" environment="dev" workspaceActivity={activity()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    modified = true;
    // Without Agent activity there is no background polling.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.queryByRole("button", { name: "查看差异 a.txt" })).toBeNull();
    setActivity(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByRole("button", { name: "查看差异 a.txt" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("读取提交历史失败，请稍后重试。");
  });

  it("preserves existing CRLF line endings when saving", async () => {
    api.loadSourceFile.mockResolvedValueOnce(file("a.txt", "first\r\nsecond\r\n"));
    mount();
    const editor = await open();
    await fireEvent.input(editor, { target: { value: "first\nchanged\n" } });
    await clickReady("保存");
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", "first\r\nchanged\r\n", "a".repeat(64)));
  });

  for (const content of ["first\nsecond\r\nthird\n", "first\rsecond\n"])
    it(`opens a file with mixed line endings read-only instead of rewriting them (${JSON.stringify(content)})`, async () => {
      api.loadSourceFile.mockResolvedValueOnce(file("a.txt", content));
      mount();
      const editor = await open();
      expect(editor.readOnly).toBe(true);
      expect(screen.getByLabelText("只读原因").textContent).toBe("只读 · 混合换行");
      expect(api.saveSourceFile).not.toHaveBeenCalled();
    });

  it("keeps unsaved text when switching files is declined", async () => {
    mount();
    const editor = await open();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    await fireEvent.input(editor, { target: { value: "unsaved" } });
    fireEvent.click(screen.getByRole("button", { name: /b\.txt/ }));
    expect(editor.value).toBe("unsaved");
    expect(api.loadSourceFile).toHaveBeenCalledTimes(1);
  });

  it("keeps read-only repositories uneditable and does not send mutations", async () => {
    api.loadSourceRepositories.mockResolvedValue([{ name: "app", url: "https://example.test/app.git", branch: "main", baseCommit: null, access: "read" }]);
    mount();
    const editor = await open();
    expect(editor.readOnly).toBe(true);
    fireEvent.click(screen.getByLabelText("文件操作"));
    const unavailable = await screen.findByRole("menuitem", { name: "新建文件" });
    expect(unavailable.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(unavailable);
    expect(screen.queryByLabelText("文件操作路径")).toBeNull();
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    expect(api.saveSourceFile).not.toHaveBeenCalled();
  });

  it("searches through the Source API and opens the selected result", async () => {
    mount();
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await fireEvent.input(await screen.findByLabelText("代码搜索文字"), { target: { value: "needle" } });
    fireEvent.submit(screen.getByLabelText("代码搜索文字").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "打开搜索结果 app/b.txt:1" }));
    const editor = (await screen.findByLabelText("代码内容 b.txt")) as HTMLTextAreaElement;
    expect(editor.value).toBe("b.txt content");
    expect(api.searchSource).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "needle", { caseSensitive: false, wordMatch: false }, expect.any(AbortSignal));
    // A save neither clears nor repeats the visible search.
    await fireEvent.input(editor, { target: { value: "needle edited" } });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存"));
    await settle();
    expect(api.searchSource).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "打开搜索结果 app/b.txt:1" })).toBeTruthy();
  });

  it("re-runs a visible search when the tree changes, keeping the old results meanwhile", async () => {
    const [contentVersion, setContentVersion] = createSignal("first");
    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" contentVersion={contentVersion()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await fireEvent.input(await screen.findByLabelText("代码搜索文字"), { target: { value: "needle" } });
    fireEvent.submit(screen.getByLabelText("代码搜索文字").closest("form")!);
    await screen.findByRole("button", { name: "打开搜索结果 app/b.txt:1" });
    let finish!: (value: Awaited<ReturnType<typeof api.searchSource>>) => void;
    api.searchSource.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    setContentVersion("Agent updated");
    await waitFor(() => expect(api.searchSource).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "打开搜索结果 app/b.txt:1" })).toBeTruthy();
    finish({ matches: [{ path: "c.txt", line: 3, column: 1, preview: "needle" }], truncated: false });
    expect(await screen.findByRole("button", { name: "打开搜索结果 app/c.txt:3" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开搜索结果 app/b.txt:1" })).toBeNull();
    // A hidden search keeps its results and does not search on tree changes.
    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    setContentVersion("Agent updated again");
    await settle();
    expect(api.searchSource).toHaveBeenCalledTimes(2);
  });

  it("keeps a broad AI search bounded and reveals more results without rerunning it", async () => {
    api.searchSource.mockResolvedValue({ matches: Array.from({ length: 10_000 }, (_, index) => ({ path: "many.txt", line: index + 1, column: 1, preview: "AI detail main" })), truncated: false });
    mount();
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await fireEvent.input(await screen.findByLabelText("代码搜索文字"), { target: { value: "AI" } });
    fireEvent.submit(screen.getByLabelText("代码搜索文字").closest("form")!);
    const more = await screen.findByRole("button", { name: /显示更多结果/ });
    expect(document.querySelectorAll(".source-search-match")).toHaveLength(issuePilotConfig.web.sourceSearchPageMatches);
    expect(screen.getByText("结果达到上限，请缩小搜索范围。")).toBeTruthy();
    fireEvent.click(more);
    await waitFor(() => expect(document.querySelectorAll(".source-search-match")).toHaveLength(issuePilotConfig.web.sourceSearchPageMatches * 2));
    expect(api.searchSource).toHaveBeenCalledTimes(1);
  });

  it("cancels an obsolete search and ignores its late results", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.searchSource>>) => void;
    api.searchSource.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    const input = await screen.findByLabelText("代码搜索文字");
    await fireEvent.input(input, { target: { value: "AI" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(api.searchSource).toHaveBeenCalledTimes(1));
    const signal = api.searchSource.mock.calls[0]![4] as AbortSignal;
    await fireEvent.input(input, { target: { value: "needle" } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("button", { name: "打开搜索结果 app/b.txt:1" })).toBeTruthy();
    expect(signal.aborted).toBe(true);
    finish({ matches: [{ path: "stale.txt", line: 1, column: 1, preview: "AI" }], truncated: false });
    await settle();
    expect(screen.queryByRole("button", { name: /打开搜索结果.*stale/ })).toBeNull();
  });

  it("lists uncommitted changes once, compares them with HEAD and commits all of them", async () => {
    api.loadSourceDiff.mockResolvedValue({ files: [changedFile], truncated: false });
    mount({ environment: "dev" });
    await clickReady("查看差异 a.txt");
    expect(await screen.findByText("before")).toBeTruthy();
    expect(screen.getByRole("region", { name: "代码差异" }).querySelector('[data-side="original"]')?.textContent).toBe("before");
    expect(screen.getByText("a.txt · 未提交改动")).toBeTruthy();
    expect(api.loadSourceDiffFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", expect.any(AbortSignal));
    expect(screen.getByLabelText("提交说明").getAttribute("placeholder")).toBe("提交说明（Ctrl+Enter 提交）");
    await fireEvent.input(screen.getByLabelText("提交说明"), { target: { value: "update text" } });
    api.loadSourceDiff.mockResolvedValue({ files: [], truncated: false });
    await clickReady("提交全部");
    await waitFor(() => expect(api.commitSourceChanges).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "update text"));
    await waitFor(() => expect(screen.getByText("没有未提交改动")).toBeTruthy());
    expect((screen.getByLabelText("提交说明") as HTMLInputElement).value).toBe("");
  });

  it("leaves the Ctrl+Enter hint out of the commit box on touch devices", async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => Object.assign(matchMedia(query), { matches: query === "(pointer: coarse)" }));
    mount({ environment: "dev" });
    expect((await screen.findByLabelText("提交说明")).getAttribute("placeholder")).toBe("提交说明");
  });

  it("discards one file after confirmation and refuses Git writes while the Agent runs", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    api.loadSourceDiff.mockResolvedValue({ files: [{ status: "renamed", path: "new.txt", previousPath: "old.txt" }], truncated: false });
    const [running, setRunning] = createSignal(true);
    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" environment="dev" agentRunning={running()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    await screen.findByRole("button", { name: "查看差异 new.txt" });
    expect((screen.getByRole("button", { name: "放弃 new.txt" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "提交全部" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Agent 运行中，结束后可提交")).toBeTruthy();
    setRunning(false);
    await clickReady("放弃 new.txt");
    await waitFor(() => expect(api.discardSourcePaths).toHaveBeenCalledWith("ISSUE-20261017-001", "app", ["old.txt", "new.txt"]));
    expect(screen.queryByRole("button", { name: /暂存/ })).toBeNull();
  });

  it("lists the Issue's cumulative change with line counts and compares it with the base", async () => {
    api.loadSourceIssueDiff.mockResolvedValue({
      base: "e".repeat(40),
      versionBranch: null,
      files: [
        { status: "modified", path: "src/a.ts", previousPath: null, additions: 3, deletions: 1 },
        { status: "added", path: "logo.png", previousPath: null, additions: null, deletions: 0 },
      ],
      truncated: false,
    });
    api.loadSourceIssueDiffFile.mockResolvedValue({
      file: { status: "modified", path: "src/a.ts", previousPath: null },
      base: "e".repeat(40),
      versionBranch: null,
      before: "base text",
      after: "issue text",
    });
    mount({ environment: "dev" });
    const section = await screen.findByRole("region", { name: "本工单改动" });
    await waitFor(() => expect(section.textContent).toContain("+3"));
    expect(section.textContent).toContain("−1");
    expect(section.textContent).toContain("基线 eeeeeeee");
    expect(within(section).getByRole("button", { name: "查看本工单改动 logo.png" }).closest(".source-change")?.textContent).not.toContain("+");
    fireEvent.click(within(section).getByRole("button", { name: "查看本工单改动 src/a.ts" }));
    expect(await screen.findByText("a.ts · 本工单改动（基线 eeeeeeee）")).toBeTruthy();
    expect(screen.getByRole("region", { name: "代码差异" }).querySelector('[data-side="original"]')?.textContent).toBe("base text");
    expect(api.loadSourceIssueDiffFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "src/a.ts", expect.any(AbortSignal));
  });

  it("names the version branch when a version child's change is compared from it", async () => {
    api.loadSourceIssueDiff.mockResolvedValue({
      base: "f".repeat(40),
      versionBranch: "dev-v1",
      files: [{ status: "modified", path: "src/a.ts", previousPath: null, additions: 1, deletions: 0 }],
      truncated: false,
    });
    api.loadSourceIssueDiffFile.mockResolvedValue({
      file: { status: "modified", path: "src/a.ts", previousPath: null },
      base: "f".repeat(40),
      versionBranch: "dev-v1",
      before: "base",
      after: "child",
    });
    mount({ environment: "dev" });
    const section = await screen.findByRole("region", { name: "本工单改动" });
    await waitFor(() => expect(section.textContent).toContain("相对版本分支 ffffffff"));
    expect(section.textContent).not.toContain("基线 ffffffff");
    fireEvent.click(within(section).getByRole("button", { name: "查看本工单改动 src/a.ts" }));
    expect(await screen.findByText("a.ts · 本工单改动（相对版本分支 ffffffff）")).toBeTruthy();
  });

  it("offers no Issue change for a prod or test snapshot", async () => {
    mount({ environment: "prod" });
    fireEvent.click(await screen.findByRole("button", { name: "源代码管理" }));
    await screen.findByRole("region", { name: "提交历史" });
    expect(screen.queryByRole("region", { name: "本工单改动" })).toBeNull();
    expect(api.loadSourceIssueDiff).not.toHaveBeenCalled();
  });

  it("keeps unchanged lines visible in a full-file comparison", async () => {
    const unchanged = Array.from({ length: 20 }, (_, index) => `unchanged line ${index + 1}`).join("\n");
    api.loadSourceDiff.mockResolvedValue({ files: [changedFile], truncated: false });
    api.loadSourceDiffFile.mockResolvedValue({
      file: changedFile,
      before: { path: "a.txt", version: "head", content: unchanged + "\nold ending\n" },
      after: { path: "a.txt", version: "working-tree", content: unchanged + "\nnew ending\n" },
    });
    mount({ environment: "dev" });
    await clickReady("查看差异 a.txt");
    await waitFor(() => expect(monacoTestState.models.at(-1)?.getValue()).toBe(unchanged + "\nnew ending\n"));
    expect(monacoTestState.models.at(-2)?.getValue()).toBe(unchanged + "\nold ending\n");
  });

  it("requires a message before committing", async () => {
    api.loadSourceDiff.mockResolvedValue({ files: [changedFile], truncated: false });
    mount({ environment: "dev" });
    await clickReady("提交全部");
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "请填写提交说明");
    expect(api.commitSourceChanges).not.toHaveBeenCalled();
  });

  it("loads older history from its cursor while keeping expanded commits", async () => {
    const cursor = { revision, offset: 1 };
    api.loadSourceHistory.mockResolvedValueOnce({
      commits: [{ hash: revision, shortHash: "cccccccc", parents: ["d".repeat(40)], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Saved change" }],
      truncated: true,
      nextCursor: cursor,
    });
    api.loadSourceHistory.mockResolvedValue({
      commits: [{ hash: "d".repeat(40), shortHash: "dddddddd", parents: [], author: "Fixture", date: "2026-10-16T00:00:00Z", subject: "Earlier change" }],
      truncated: false,
      nextCursor: null,
    });
    mount({ environment: "dev" });
    await clickReady(/Saved change/);
    await screen.findByRole("button", { name: "提交文件 a.txt" });
    await clickReady("加载更早提交");
    expect(await screen.findByRole("button", { name: /Earlier change/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交文件 a.txt" })).toBeTruthy();
    expect(api.loadSourceHistory).toHaveBeenLastCalledWith("ISSUE-20261017-001", "app", "", expect.any(AbortSignal), cursor);
    expect(screen.queryByRole("button", { name: "加载更早提交" })).toBeNull();
  });

  it("ignores older history arriving after the selected repository changes", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.loadSourceHistory>>) => void;
    api.loadSourceRepositories.mockResolvedValue(["app", "other"].map((name) => ({ name, url: `https://example.test/${name}.git`, branch: "main", baseCommit: null, access: "write" })));
    api.loadSourceHistory.mockResolvedValueOnce({
      commits: [{ hash: revision, shortHash: "cccccccc", parents: [], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "App change" }],
      truncated: true,
      nextCursor: { revision, offset: 1 },
    });
    api.loadSourceHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.loadSourceHistory.mockResolvedValue({
      commits: [{ hash: "d".repeat(40), shortHash: "dddddddd", parents: [], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Other repository" }],
      truncated: false,
      nextCursor: null,
    });
    mount({ environment: "dev" });
    await clickReady("加载更早提交");
    await waitFor(() => expect(api.loadSourceHistory).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "仓库 other" }));
    expect(await screen.findByRole("button", { name: /Other repository/ })).toBeTruthy();
    finish({ commits: [{ hash: "e".repeat(40), shortHash: "eeeeeeee", parents: [], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Stale history" }], truncated: false, nextCursor: null });
    await settle();
    expect(screen.queryByRole("button", { name: /Stale history/ })).toBeNull();
    expect((api.loadSourceHistory.mock.calls[1]![3] as AbortSignal).aborted).toBe(true);
  });

  it("expands the Graph file list and opens the clicked file in the central area", async () => {
    mount({ environment: "dev" });
    await clickReady(/Saved change/);
    expect(api.loadSourceCommitFile).not.toHaveBeenCalled();
    await clickReady("提交文件 a.txt");
    expect(await screen.findByText("old revision")).toBeTruthy();
    expect(screen.getByText("new revision")).toBeTruthy();
    expect(screen.getByRole("region", { name: "代码差异" })).toBeTruthy();
    expect(api.loadSourceCommitFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", revision, "a.txt", expect.any(AbortSignal));
  });

  it("lists all Graph files under their commit and loads only the selected comparison", async () => {
    api.loadSourceCommit.mockResolvedValue({
      files: [changedFile, { path: "new.txt", previousPath: "old.txt", status: "renamed" }, { path: "gone.txt", previousPath: null, status: "deleted" }],
      truncated: false,
    });
    api.loadSourceCommitFile.mockImplementation(async (_key: string, _repo: string, _revision: string, path: string) => ({
      file: { ...changedFile, path },
      before: { path, revision: "b".repeat(40), content: `before ${path}` },
      after: { path, revision: _revision, content: `after ${path}` },
    }));
    mount({ environment: "dev" });
    await clickReady(/Saved change/);
    const files = await screen.findByRole("group", { name: "Saved change 涉及的文件" });
    for (const path of ["a.txt", "new.txt", "gone.txt"]) expect(within(files).getByRole("button", { name: `提交文件 ${path}` })).toBeTruthy();
    expect(within(files).getByRole("button", { name: "提交文件 new.txt" }).getAttribute("title")).toContain("old.txt → new.txt");
    expect(api.loadSourceCommitFile).not.toHaveBeenCalled();
    await clickReady("提交文件 new.txt");
    expect(await screen.findByText("before new.txt")).toBeTruthy();
    expect(screen.getAllByRole("region", { name: "代码差异" })).toHaveLength(1);
    await clickReady(/Saved change/);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Saved change 涉及的文件" })).toBeNull());
    expect(screen.getByText("before new.txt")).toBeTruthy();
  });

  it("keeps files nested under each of several expanded Graph commits", async () => {
    api.loadSourceHistory.mockResolvedValue({
      nextCursor: null,
      commits: [
        { hash: revision, shortHash: "cccccccc", parents: ["d".repeat(40)], author: "Fixture", date: "2026-10-17T00:00:00Z", subject: "Newest" },
        { hash: "d".repeat(40), shortHash: "dddddddd", parents: [], author: "Fixture", date: "2026-10-16T00:00:00Z", subject: "Older" },
      ],
      truncated: false,
    });
    api.loadSourceCommit.mockImplementation(async (_key: string, _repository: string, hash: string) => ({
      files: [{ ...changedFile, path: hash === revision ? "new.txt" : "old.txt" }],
      truncated: false,
    }));
    mount({ environment: "dev" });
    await clickReady(/Newest/);
    await clickReady(/Older/);
    expect(await screen.findByRole("button", { name: "提交文件 old.txt" })).toBeTruthy();
    const groups = document.querySelectorAll(".source-history-commit");
    expect(groups).toHaveLength(2);
    expect(within(groups[0] as HTMLElement).getByRole("button", { name: "提交文件 new.txt" })).toBeTruthy();
    expect(within(groups[1] as HTMLElement).getByRole("button", { name: "提交文件 old.txt" })).toBeTruthy();
  });

  it("shows an empty Graph commit without replacing the central editor", async () => {
    api.loadSourceCommit.mockResolvedValue({ files: [], truncated: false });
    mount({ environment: "dev" });
    await clickReady(/Saved change/);
    expect((await screen.findByRole("group", { name: "Saved change 涉及的文件" })).textContent).toContain("没有文件改动");
    expect(screen.queryByRole("region", { name: "代码差异" })).toBeNull();
    expect(api.loadSourceCommitFile).not.toHaveBeenCalled();
  });

  it("reads line information, history and a commit comparison", async () => {
    mount();
    await open();
    await waitFor(() => expect(screen.getByLabelText("当前行归属").textContent).toContain("Fixture"));
    fireEvent.click(screen.getByRole("button", { name: "源代码管理" }));
    fireEvent.click(await screen.findByRole("button", { name: /Saved change/ }));
    fireEvent.click(await screen.findByRole("button", { name: "提交文件 a.txt" }));
    expect(await screen.findByText("old revision")).toBeTruthy();
    expect(screen.getByText("new revision")).toBeTruthy();
    expect(api.loadSourceCommitFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", revision, "a.txt", expect.any(AbortSignal));
  });

  it("updates the permanent status bar from the clicked line and ignores stale blame", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.loadSourceBlame>>) => void;
    api.loadSourceFile.mockResolvedValue(file("a.txt", "first\nsecond\nthird\n"));
    api.loadSourceBlame.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.loadSourceBlame.mockResolvedValue({ path: "a.txt", line: 2, commit: revision, shortCommit: "cccccccc", author: "Second author", date: "2026-10-17T00:00:00Z", subject: "Second line" });
    mount();
    const editor = await open();
    await waitFor(() => expect(api.loadSourceBlame).toHaveBeenCalledTimes(1));
    editor.setSelectionRange(6, 6);
    fireEvent.click(editor);
    await waitFor(() => expect(screen.getByLabelText("当前行归属").textContent).toContain("Second author"));
    expect(api.loadSourceBlame).toHaveBeenLastCalledWith("ISSUE-20261017-001", "app", "a.txt", 2, expect.any(AbortSignal));
    expect(api.loadSourceBlame.mock.calls[0]![4]?.aborted).toBe(true);
    finish({ path: "a.txt", line: 1, author: "Stale author", commit: revision, shortCommit: "cccccccc", date: "2026-10-17T00:00:00Z", subject: "Stale line" });
    await settle();
    expect(screen.getByLabelText("当前行归属").textContent).toContain("Second author");
    expect(screen.getByText("行 2，列 1")).toBeTruthy();
  });

  it("shows the short hash of an expanded commit and copies the full one", async () => {
    vi.mocked(copyText).mockResolvedValue();
    mount({ environment: "dev" });
    fireEvent.click(await screen.findByRole("button", { name: /Saved change/ }));
    const files = await screen.findByRole("group", { name: "Saved change 涉及的文件" });
    expect(files.textContent).toContain("cccccccc");
    fireEvent.click(within(files).getByRole("button", { name: "复制提交号 cccccccc" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(revision));
    expect(await within(files).findByText("已复制")).toBeTruthy();
    const row = screen.getByRole("button", { name: /Saved change/ });
    expect(row.textContent).toContain("Fixture");
    expect(row.textContent).toContain("cccccccc");
  });

  it("searches every repository and reveals the selected Unicode match", async () => {
    api.loadSourceRepositories.mockResolvedValue(["app", "other"].map((name) => ({ name, url: `https://example.test/${name}.git`, branch: "main", baseCommit: null, access: "write" })));
    api.searchSource.mockImplementation(async (_key: string, repository: string) => ({
      matches: repository === "other" ? [{ path: "result.txt", line: 2, column: 4, preview: "订单 needle" }] : [],
      truncated: false,
    }));
    api.loadSourceFile.mockImplementation(async (_key: string, _repo: string, path: string) => file(path, "first\n订单 needle\nlast"));
    mount();
    await screen.findByRole("button", { name: "仓库 other" });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await fireEvent.input(await screen.findByLabelText("代码搜索文字"), { target: { value: "needle" } });
    fireEvent.submit(screen.getByLabelText("代码搜索文字").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "打开搜索结果 other/result.txt:2" }));
    const editor = (await screen.findByLabelText("代码内容 result.txt")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("needle"));
    expect(api.searchSource.mock.calls.map((call) => call[1])).toEqual(["app", "other"]);
    expect(api.loadSourceFile).toHaveBeenLastCalledWith("ISSUE-20261017-001", "other", "result.txt", expect.any(AbortSignal));
    expect(screen.getByText("行 2，列 10")).toBeTruthy();
  });

  it("opens independent roots and single-child chains, preserving expansion after a save", async () => {
    api.loadSourceRepositories.mockResolvedValue(["app", "other"].map((name) => ({ name, url: `https://example.test/${name}.git`, branch: "main", baseCommit: null, access: "write" })));
    api.loadSourceTree.mockImplementation(async (_key: string, repository: string, path = "") => ({
      path,
      truncated: false,
      entries:
        repository === "other"
          ? [{ path: "readme.md", name: "readme.md", type: "file", size: 12 }]
          : path === ""
            ? [{ path: "src", name: "src", type: "directory", size: null }]
            : path === "src"
              ? [{ path: "src/main", name: "main", type: "directory", size: null }]
              : path === "src/main"
                ? [{ path: "src/main/code", name: "code", type: "directory", size: null }]
                : [{ path: "src/main/code/value.ts", name: "value.ts", type: "file", size: 12 }],
    }));
    mount();
    expect((await screen.findByRole("button", { name: "仓库 app" })).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "仓库 other" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(await screen.findByRole("button", { name: "src" }));
    fireEvent.click(await screen.findByRole("button", { name: "value.ts" }));
    const editor = (await screen.findByLabelText("代码内容 src/main/code/value.ts")) as HTMLTextAreaElement;
    await fireEvent.input(editor, { target: { value: "edited" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "仓库 other" }));
    expect(editor.value).toBe("edited");
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "仓库 app" }).getAttribute("aria-expanded")).toBe("true");
    const reads = api.loadSourceTree.mock.calls.length;
    await clickReady("保存");
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存"));
    // Saving an existing file changes no directory listing, so the tree is not read again.
    await settle();
    expect(api.loadSourceTree.mock.calls.length).toBe(reads);
    expect(screen.getByRole("button", { name: "value.ts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "main" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "code" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("reads each line's blame once per file version", async () => {
    api.loadSourceFile.mockResolvedValue(file("a.txt", "first\nsecond\nthird\n"));
    mount();
    const editor = await open();
    await waitFor(() => expect(api.loadSourceBlame).toHaveBeenCalledTimes(1));
    const moveTo = async (offset: number, line: number) => {
      editor.setSelectionRange(offset, offset);
      fireEvent.click(editor);
      await screen.findByText(`行 ${line}，列 1`);
    };
    await moveTo(6, 2);
    await waitFor(() => expect(api.loadSourceBlame).toHaveBeenCalledTimes(2));
    await moveTo(0, 1);
    await moveTo(6, 2);
    // Longer than the blame debounce: a cached line sends nothing.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, issuePilotConfig.web.sourceBlameDebounceMs + 100);
    });
    expect(api.loadSourceBlame.mock.calls.map((call) => call[3])).toEqual([1, 2]);
    expect(screen.getByLabelText("当前行归属").textContent).toContain("Fixture");
    // A saved version is a new file version: its lines are read again.
    await fireEvent.input(editor, { target: { value: "first\nsecond changed\nthird\n" } });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(api.loadSourceBlame).toHaveBeenCalledTimes(3));
  });

  it("offers binary and oversized files as downloads instead of opening them", async () => {
    api.loadSourceFile.mockImplementation(async (_key: string, _repo: string, path: string) => {
      if (path === "b.txt") throw new Error("source_file_binary");
      return file(path);
    });
    mount();
    await open();
    fireEvent.click(screen.getByRole("button", { name: "b.txt" }));
    const placeholder = await screen.findByText("二进制文件，无法在编辑器中显示，可下载查看。");
    const link = within(placeholder.parentElement!).getByRole("link", { name: "下载 b.txt" });
    expect(link.getAttribute("href")).toBe("/api/issues/ISSUE-20261017-001/files/download?path=app%2Fb.txt");
    // The file bar offers the same download.
    expect(screen.getAllByRole("link", { name: "下载 b.txt" })).toHaveLength(2);
    expect(screen.queryByLabelText(/代码内容/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reveals the repository chosen in the work directory list", async () => {
    api.loadSourceRepositories.mockResolvedValue(["app", "other"].map((name) => ({ name, url: `https://example.test/${name}.git`, branch: "main", baseCommit: null, access: "write" as const })));
    const [target, setTarget] = createSignal<{ repository: string } | undefined>(undefined);
    render(() => (
      <CodeBrowser issueKey="ISSUE-20261017-001" environment="dev" revealRepository={target()} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />
    ));
    expect((await screen.findByRole("button", { name: "源代码管理" })).getAttribute("aria-pressed")).toBe("true");
    setTarget({ repository: "other" });
    await waitFor(() => expect(screen.getByRole("button", { name: "资源管理器" }).getAttribute("aria-pressed")).toBe("true"));
    expect(await screen.findByRole("button", { name: "仓库 other" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "源代码管理" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "仓库 other" }).getAttribute("aria-pressed")).toBe("true"));
  });

  it("returns to a file's last cursor when it is opened again", async () => {
    api.loadSourceFile.mockImplementation(async (_key: string, _repo: string, path: string) => file(path, "first\nsecond\nthird\n"));
    mount();
    const editor = await open();
    editor.setSelectionRange(8, 8);
    fireEvent.click(editor);
    await screen.findByText("行 2，列 3");
    await open("b.txt");
    await screen.findByText("行 1，列 1");
    await open("a.txt");
    await screen.findByText("行 2，列 3");
    expect((screen.getByLabelText("代码内容 a.txt") as HTMLTextAreaElement).selectionStart).toBe(8);
  });

  it("moves focus into the editor only when a search result is clicked", async () => {
    mount();
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await fireEvent.input(await screen.findByLabelText("代码搜索文字"), { target: { value: "needle" } });
    fireEvent.submit(screen.getByLabelText("代码搜索文字").closest("form")!);
    const result = await screen.findByRole("button", { name: "打开搜索结果 app/b.txt:1" });
    result.focus();
    // Keyboard activation reports no click count and keeps the results focused.
    fireEvent.click(result, { detail: 0 });
    const editor = await screen.findByLabelText("代码内容 b.txt");
    await settle();
    expect(document.activeElement).toBe(result);
    fireEvent.click(result, { detail: 1 });
    await waitFor(() => expect(document.activeElement).toBe(editor));
  });

  it("keeps listed entries while a directory refreshes", async () => {
    mount();
    await screen.findByRole("button", { name: "a.txt" });
    let finish!: (value: Awaited<ReturnType<typeof api.loadSourceTree>>) => void;
    api.loadSourceTree.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新代码" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(screen.getByRole("button", { name: "a.txt" })).toBeTruthy();
    expect(screen.queryByText("加载中…")).toBeNull();
    finish({ path: "", entries: [{ name: "c.txt", path: "c.txt", type: "file", size: 1 }], truncated: false });
    expect(await screen.findByRole("button", { name: "c.txt" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "a.txt" })).toBeNull();
  });

  it("uses the navigation as a drawer on narrow screens, toggled from the active view", async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => Object.assign(matchMedia(query), { matches: query === "(max-width: 700px)" }));
    mount();
    const navigation = screen.getByRole("navigation", { name: "代码导航" });
    expect(navigation.hasAttribute("data-open")).toBe(true);
    await open();
    // Opening a file hands the screen to the editor.
    await waitFor(() => expect(navigation.hasAttribute("data-open")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    await waitFor(() => expect(navigation.hasAttribute("data-open")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    await waitFor(() => expect(navigation.hasAttribute("data-open")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(navigation.hasAttribute("data-open")).toBe(true));
  });

  it("ignores a file response superseded by a later selection", async () => {
    let finish!: (value: ReturnType<typeof file>) => void;
    api.loadSourceFile.mockImplementation((_key: string, _repo: string, path: string) =>
      path === "a.txt"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(file(path)),
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /a\.txt/ }));
    await waitFor(() => expect(api.loadSourceFile).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /b\.txt/ }));
    expect(await screen.findByLabelText("代码内容 b.txt")).toHaveProperty("value", "b.txt content");
    finish(file("a.txt"));
    await settle();
    expect(screen.getByLabelText("代码内容 b.txt")).toHaveProperty("value", "b.txt content");
  });

  it("a successful file save replaces an older changes refresh", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let releaseRefresh!: (value: { files: Array<typeof changedFile>; truncated: boolean }) => void;
    let calls = 0;
    api.loadSourceHistory.mockResolvedValue({ commits: [], nextCursor: null, truncated: false });
    api.loadSourceDiff.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { files: [], truncated: false };
      if (calls === 2)
        return new Promise((resolve) => {
          releaseRefresh = resolve;
        });
      return { files: [changedFile], truncated: false };
    });
    mount();
    const editor = await open();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "源代码管理" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    fireEvent.focus(window);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    await fireEvent.input(editor, { target: { value: "edited" } });
    await vi.advanceTimersByTimeAsync(0);
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.saveSourceFile).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存");
    expect(calls).toBe(3);
    releaseRefresh({ files: [], truncated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByRole("button", { name: "查看差异 a.txt" })).toBeTruthy();
  });

  it("lets a write supersede a refresh that started before it", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let releaseRefresh!: (value: { files: Array<typeof changedFile>; truncated: boolean }) => void;
    let calls = 0;
    api.loadSourceHistory.mockResolvedValue({ commits: [], nextCursor: null, truncated: false });
    api.loadSourceDiff.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { files: [changedFile], truncated: false };
      if (calls === 2) {
        return new Promise((resolve) => {
          releaseRefresh = resolve;
        });
      }
      return { files: [], truncated: false };
    });
    api.discardSourcePaths.mockResolvedValue({ ok: true });
    mount({ environment: "dev" });
    await screen.findByRole("button", { name: "查看差异 a.txt" });
    // A focus-driven refresh is now in flight and will answer with pre-write rows.
    fireEvent.focus(window);
    await waitFor(() => expect(calls).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "放弃 a.txt" }));
    await waitFor(() => expect(api.discardSourcePaths).toHaveBeenCalled());
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    await waitFor(() => expect(screen.queryByRole("button", { name: "查看差异 a.txt" })).toBeNull());
    releaseRefresh({ files: [changedFile], truncated: false });
    await settle();
    expect(screen.queryByRole("button", { name: "查看差异 a.txt" })).toBeNull();
  });

  it("creates, renames and deletes paths through the existing API", async () => {
    mount();
    await screen.findByRole("button", { name: /a\.txt/ });
    fireEvent.click(screen.getByLabelText("文件操作"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "新建文件" }));
    await fireEvent.input(await screen.findByLabelText("文件操作路径"), { target: { value: "new.txt" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => expect(api.createSourceFile).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "new.txt", ""));
    expect(await screen.findByLabelText("代码内容 new.txt")).toHaveProperty("value", "");
    fireEvent.click(screen.getByLabelText("文件操作"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    await fireEvent.input(await screen.findByLabelText("文件操作路径"), { target: { value: "renamed.txt" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => expect(api.renameSourcePath).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "new.txt", "renamed.txt", false));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    fireEvent.click(screen.getByLabelText("文件操作"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    const dialog = await screen.findByRole("dialog", { name: "删除路径" });
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(api.deleteSourcePath).toHaveBeenCalledWith("ISSUE-20261017-001", "app", "a.txt", false));
  });
  it("does not reset the browser or break a running save when the Issue object is replaced with identical content", async () => {
    // The parent derives repositoryVersion from the Issue object; a refresh replaces the object with equal content.
    const [issueRepositories, setIssueRepositories] = createSignal([{ name: "app", url: "https://example.test/app.git", branch: "main", baseCommit: null, access: "write" }]);
    let finishSave!: (value: ReturnType<typeof file>) => void;
    api.saveSourceFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    render(() => (
      <CodeBrowser issueKey="ISSUE-20261017-001" repositoryVersion={JSON.stringify(issueRepositories())} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />
    ));
    const editor = await open();
    await fireEvent.input(editor, { target: { value: "edited" } });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(api.saveSourceFile).toHaveBeenCalledTimes(1));
    const loads = api.loadSourceRepositories.mock.calls.length;
    // The parent replaces the Issue object (workspace tool events) but the derived repository version is unchanged.
    setIssueRepositories([...issueRepositories()]);
    await settle();
    expect(api.loadSourceRepositories).toHaveBeenCalledTimes(loads);
    finishSave({ ...file("a.txt", "edited"), sha256: "b".repeat(64) });
    await waitFor(() => expect(screen.getByLabelText("文件保存状态").textContent).toBe("已保存"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps code editing read-only for a non-developer on a code-writable Issue", async () => {
    const changes = render(() => (
      <CodeBrowser issueKey="ISSUE-20261017-001" environment="dev" codeWriteAllowed={false} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />
    ));
    expect(await screen.findByText(/只有开发角色可以修改开发工单的代码/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "提交全部" })).toBeNull();
    changes.unmount();

    render(() => <CodeBrowser issueKey="ISSUE-20261017-001" codeWriteAllowed={false} agentOpen detailsOpen onClose={() => {}} onToggleAgent={() => {}} onToggleDetails={() => {}} />);
    const editor = await open();
    expect(editor.readOnly).toBe(true);
    expect(screen.getByLabelText("只读原因").textContent).toBe("只读 · 非开发角色");
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    await fireEvent.input(editor, { target: { value: "edited" } });
    expect(api.saveSourceFile).not.toHaveBeenCalled();
  });
});
