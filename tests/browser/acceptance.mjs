import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentEventBus } from "../../src/agent/events.ts";
import { createPrivateSessionManager } from "../../src/agent/pi-session.ts";
import { readIssueSessionHistory } from "../../src/agent/session-reset.ts";
import { persistNestedQuery, savedQueryCompletion } from "../../src/agent/query-results.ts";
import { buildApi } from "../../src/http/api.ts";
import { openDatabase } from "../../src/db/client.ts";
import { agentSessions, issueCcRecipients, issueRelations, issueRepositories, issueWorkspaces, issues } from "../../src/db/schema.ts";
import { WorktreeManager } from "../../src/workspace/git.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { prepareIssueRuntime } from "../../src/workspace/runtime.ts";
import { waitFor } from "../helpers/async.ts";
import { createService, createIssue, modelCatalog, servicePayload, TestAgentController } from "../http/fixture.ts";
import { launchChromium } from "./chromium.mjs";

const terminalTimeout = 60_000;
async function readyTerminal(target) {
  const terminal = target.locator(".agent-panel:visible .pi-terminal[data-ready=true] .xterm");
  await terminal.waitFor({ timeout: terminalTimeout });
  return terminal;
}

async function waitForDraft(target, text) {
  const terminal = await readyTerminal(target);
  await target.waitForFunction(
    ({ rows, text }) => rows.innerText.replaceAll("\u00a0", " ").includes(text),
    { rows: await terminal.locator(".xterm-rows").elementHandle(), text },
    { timeout: terminalTimeout },
  );
}

async function typeDraft(target, text) {
  const terminal = await readyTerminal(target);
  await terminal.click();
  await terminal.locator('.xterm-helper-textarea[aria-label="Pi 终端输入"]:focus').waitFor({ state: "attached" });
  await target.keyboard.insertText(text);
  await waitForDraft(target, text);
}

const record = (target) => target.locator("dialog[open] .agent-scroll .agent-conversation");
async function openRecord(target) {
  await readyTerminal(target);
  await target.getByRole("button", { name: "会话记录", exact: true }).click();
  await record(target).waitFor({ state: "attached" });
}

async function closeRecord(target) {
  await target.keyboard.press("Escape");
  await record(target).waitFor({ state: "detached" });
}

/** Resizes the page; narrow screens show one Issue pane at a time, so pick the one the next checks read. */
async function setWidth(target, width, height, pane) {
  await target.setViewportSize({ width, height });
  if (!pane) return;
  const switcher = target.getByRole("radiogroup", { name: "工单视图", exact: true });
  if (await switcher.isVisible()) await switcher.getByRole("radio", { name: pane, exact: true }).click();
}
/** The computed color of a theme token in the page's current scheme and brand. */
const tokenColor = (page, token) =>
  page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
const exec = promisify(execFile);
const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-browser-"));
let app, gatewayApp, gatewayRoot, browser, page;
try {
  const engine = new TestAgentController();
  const events = new AgentEventBus();
  const databaseFile = path.join(root, "issues.db");
  const webRoot = path.resolve(process.env.ISSUE_PILOT_BROWSER_WEB_ROOT ?? "src/web/dist");
  app = await buildApi({ stateRoot: root, databaseFile, engine, events, modelCatalog, logger: false, webRoot });
  await createService(app, "browser", ["dev"]);
  const mdmRepositories = Array.from({ length: 24 }, (_, index) => `git@example.test:digital-biz-projects/mdm/servers/repository-${index}.git`);
  const mallRepository = "git@example.test:digital-biz-projects/xhgj-mall/fronts/mall.git";
  const groupedService = servicePayload("grouped", ["dev", "test"], [...mdmRepositories, mallRepository]);
  for (const { alias, url } of groupedService.repositories) {
    const registered = await app.inject({ method: "POST", url: "/api/repositories", payload: { name: alias, url, group: url === mallRepository ? "mall" : "mdm" } });
    assert.equal(registered.statusCode, 201, registered.body);
  }
  assert.equal((await app.inject({ method: "POST", url: "/api/services", payload: groupedService })).statusCode, 201);
  const created = await createIssue(app, "browser", "dev", "Browser acceptance fixture");
  const searchTargetTitle = "审批提交后一直转圈";
  const searchTarget = await createIssue(app, "browser", "dev", searchTargetTitle);
  const database = openDatabase(databaseFile);
  let issue;
  try {
    [issue] = await database.db.select().from(issues).where(eq(issues.key, created.id));
  } finally {
    database.close();
  }
  engine.running.clear();
  const source = path.join(root, "seed");
  const copyBefore = '\texport const original = "订单\u00a0value";\r\n  export const stable = true;\r\n';
  const copyAfter = '\texport const modified = "订单\u00a0value";\r\n  export const stable = false;\r\n';
  await exec("git", ["init", "-b", "main", source]);
  await writeFile(path.join(source, "sample.json"), '{\r\n  "message": "original 订单",\r\n  "enabled": true\r\n}\r\n');
  await writeFile(path.join(source, "notes.ts"), "export const ready = true;\n");
  await writeFile(path.join(source, "copy-whitespace.ts"), copyBefore);
  await exec("git", ["-C", source, "add", "."]);
  await exec("git", ["-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial fixture"]);
  const {
    workspacePath: checkout,
    workingBranch,
    baseCommit,
  } = await new WorktreeManager(root).prepare({
    issueKey: issue.key,
    url: source,
    workspaceName: "application",
    mode: "hotfix",
    baseBranch: "main",
  });
  await writeFile(path.join(checkout, "copy-whitespace.ts"), copyAfter);
  const seedDatabase = openDatabase(databaseFile);
  try {
    await seedDatabase.db
      .insert(issueRepositories)
      .values({ issueId: issue.id, url: source, baseBranch: "main", workingBranch, localPath: checkout, workspaceName: "application", commitBefore: baseCommit });
    await seedDatabase.db.update(issueWorkspaces).set({ status: "ready", runtimeReady: true }).where(eq(issueWorkspaces.issueId, issue.id));
  } finally {
    seedDatabase.close();
  }
  await prepareIssueRuntime(root, issue.key, [{ name: "application", repositoryPath: checkout }], "write");
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  assert.equal((await fetch(`${origin}/health`)).status, 200);
  browser = await launchChromium({ ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--host-resolver-rules=MAP issue-pilot.test 127.0.0.1", "--no-proxy-server"] });
  // ISSUE_PILOT_BROWSER_COLOR_SCHEME=dark repeats the walkthrough with the system preference dark.
  page = await browser.newPage({ viewport: { width: 1680, height: 1050 }, colorScheme: process.env.ISSUE_PILOT_BROWSER_COLOR_SCHEME ?? "light", permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(15000);
  // Exercise the Web's recovery from a known commit without creating a second Issue. The HTTP
  // owner tests separately inject real enqueue/summary failures after the SQLite commit.
  const receiptPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    let posts = 0;
    await receiptPage.route("**/api/issues", (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      return route.fulfill({ status: 500, json: { error: "issue_created_summary_unavailable", outcome: "committed", issueKey: issue.key } });
    });
    await receiptPage.goto(`${origin}/?issue=${issue.key}`);
    await receiptPage.getByRole("button", { name: "新建工单", exact: true }).click();
    const form = receiptPage.getByRole("dialog", { name: "新建工单" });
    await form.getByLabel("工单标题", { exact: true }).fill("Synthetic receipt fixture");
    await form.getByRole("button", { name: "创建", exact: true }).click();
    const receipt = receiptPage.getByRole("dialog", { name: "工单已创建" });
    const [opened] = await Promise.all([receiptPage.waitForEvent("popup"), receipt.getByRole("link").click()]);
    await opened.getByRole("heading", { name: issue.title, exact: true }).waitFor();
    assert.equal(new URL(opened.url()).searchParams.get("issue"), issue.key);
    await opened.close();
    await receipt.getByRole("button", { name: "关闭", exact: true }).click();
    assert.equal(posts, 1);
  } finally {
    await receiptPage.close();
  }
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(message.text());
  });
  page.on("requestfailed", (request) => {
    if (!request.failure()?.errorText.includes("ERR_ABORTED")) failures.push(`${request.url()}: ${request.failure()?.errorText}`);
  });
  const searchRequests = [];
  await page.route("**/api/catalog", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), issueSearchEnabled: true } });
  });
  await page.route("**/api/issue-search", async (route) => {
    searchRequests.push({ method: route.request().method(), body: route.request().postDataJSON() });
    await route.fulfill({
      json: [
        { key: issue.key, title: issue.title, status: "open", assignee: null },
        { key: searchTarget.id, title: searchTargetTitle, status: "open", assignee: null },
      ],
    });
  });
  await Promise.all([page.waitForResponse("**/api/catalog"), page.goto(`${origin}/?issue=${issue.key}`)]);
  await page.getByRole("button", { name: "浏览工单代码", exact: true }).waitFor();
  const searchOpener = page.getByRole("radio", { name: "工单", exact: true });
  const searchDialog = page.getByRole("dialog", { name: "查找相似工单" });
  const searchInput = searchDialog.getByRole("textbox", { name: "工单搜索词" });
  const firstResult = searchDialog.getByRole("link", { name: issue.title, exact: true });
  const secondResult = searchDialog.getByRole("link", { name: searchTargetTitle, exact: true });
  const isFocused = (locator) => locator.evaluate((element) => document.activeElement === element);
  await searchOpener.focus();
  await page.keyboard.press("Alt+k");
  assert.ok(await isFocused(searchInput), "Alt+K focuses the search field");
  await searchInput.fill(searchTargetTitle);
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    assert.ok(
      await searchInput.evaluate((input, init) => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })), ime),
      "composition Enter remains available to the IME",
    );
  }
  assert.deepEqual(searchRequests, []);
  await page.keyboard.press("Enter");
  await secondResult.waitFor();
  assert.ok(await isFocused(searchInput), "search results do not steal focus");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  assert.ok(await isFocused(firstResult), "ArrowDown from the search field focuses the first result");
  await page.keyboard.press("ArrowDown");
  assert.ok(await isFocused(secondResult), "ArrowDown advances to the next result");
  await page.keyboard.press("ArrowUp");
  assert.ok(await isFocused(firstResult), "ArrowUp returns to the previous result");
  await page.keyboard.press("ArrowUp");
  assert.ok(await isFocused(searchInput), "ArrowUp from the first result returns to the search field");
  await page.keyboard.press("ArrowUp");
  assert.ok(await isFocused(secondResult), "ArrowUp from the search field focuses the last result");
  await page.keyboard.press("Escape");
  await searchDialog.waitFor({ state: "hidden" });
  assert.ok(await isFocused(searchOpener), "Escape restores focus to the opener");
  const expectedSearch = { method: "POST", body: { query: searchTargetTitle } };
  assert.deepEqual(searchRequests, [expectedSearch]);
  await page.keyboard.press("Alt+k");
  await searchInput.fill(searchTargetTitle);
  await page.keyboard.press("Enter");
  await secondResult.waitFor();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await searchDialog.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: searchTargetTitle, exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("issue"), searchTarget.id);
  assert.ok(await isFocused(searchOpener), "opening a result restores focus to the surviving opener");
  assert.deepEqual(searchRequests, [expectedSearch, expectedSearch]);
  const navigation = page.getByRole("radiogroup", { name: "工作台视图" });
  for (const [key, name, content] of [
    ["Home", "首页", page.getByRole("list", { name: "未解决工单列表" })],
    ["End", "配置", page.getByRole("tablist", { name: "配置分类" })],
  ]) {
    await page.keyboard.press(key);
    await navigation.getByRole("radio", { name, checked: true }).waitFor();
    assert.ok(await isFocused(navigation.getByRole("radio", { name })), `${key} focuses the activated view`);
    await content.waitFor();
  }
  await page.unroute("**/api/catalog");
  await page.unroute("**/api/issue-search");
  await page.goto(`${origin}/?issue=${issue.key}`);
  await page.getByRole("button", { name: "浏览工单代码", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").some((entry) => /\/(monaco-|editor\.|CodeBrowser-|SettingsView-)/.test(entry.name))), false);
  const editOpener = page.getByRole("button", { name: "编辑工单", exact: true });
  const editOpenerElement = await editOpener.elementHandle();
  await editOpener.click();
  const issueEditor = page.getByRole("dialog", { name: "编辑工单", exact: true });
  const issueTitle = issueEditor.getByLabel("编辑工单标题", { exact: true });
  await issueTitle.fill("Unsaved native dialog draft");
  await editOpenerElement.evaluate((button) => button.focus());
  assert.equal(await issueTitle.evaluate((input) => input === document.activeElement), true);
  await page.mouse.click(4, 4);
  assert.equal(await issueTitle.inputValue(), "Unsaved native dialog draft");
  const assignee = issueEditor.getByRole("combobox", { name: "编辑工单处理人", exact: true });
  await assignee.click();
  const assigneeList = issueEditor.getByRole("listbox", { name: "编辑工单处理人", exact: true });
  await assigneeList.getByRole("option").first().waitFor();
  const extraBottomSpace = await assigneeList.evaluate((list) => {
    const popup = list.closest(".ui-select-popup");
    const style = getComputedStyle(popup);
    return popup.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom - parseFloat(style.paddingBottom) - parseFloat(style.borderBottomWidth);
  });
  assert.ok(Math.abs(extraBottomSpace) <= 1, `populated dropdown has ${extraBottomSpace}px of extra space below the list`);
  await page.keyboard.press("Escape");
  await issueEditor.getByRole("listbox").waitFor({ state: "hidden" });
  assert.ok(await isFocused(assignee), "Escape closes only the assignee dropdown and restores its trigger");
  await page.keyboard.press("Enter");
  await issueEditor.getByRole("listbox", { name: "编辑工单处理人", exact: true }).getByRole("option").first().waitFor();
  await page.keyboard.press("Enter");
  const clearAssignee = issueEditor.getByRole("button", { name: "清除 编辑工单处理人", exact: true });
  await page.keyboard.press("Tab");
  assert.ok(await isFocused(clearAssignee), "Tab reaches the assignee clear button");
  await page.keyboard.press("Enter");
  assert.equal(await clearAssignee.count(), 0, "Enter activates the clear button instead of opening the dropdown");
  assert.equal(await issueEditor.getByRole("listbox").count(), 0);
  assert.ok(await isFocused(assignee), "clearing returns focus to the trigger");
  const cc = issueEditor.getByRole("combobox", { name: "编辑工单抄送人", exact: true });
  await cc.click();
  const ccFilter = issueEditor.getByRole("combobox", { name: "搜索 编辑工单抄送人", exact: true });
  const ccList = issueEditor.getByRole("listbox", { name: "编辑工单抄送人", exact: true });
  // The native popover enters the top layer before its search field receives focus.
  await page.waitForFunction((input) => input === document.activeElement, await ccFilter.elementHandle());
  await ccFilter.fill("no-such-fixture-recipient");
  await issueEditor.getByText("没有匹配项", { exact: true }).waitFor();
  // A body-level live region is inert behind showModal(), even when its DOM text is correct.
  const assertModalStatus = async (selector, text) => {
    await issueEditor.locator(selector).filter({ hasText: text }).waitFor({ state: "attached" });
    const session = await page.context().newCDPSession(page);
    try {
      const { root } = await session.send("DOM.getDocument");
      const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: `dialog[open] ${selector}` });
      const {
        nodes: [node],
      } = await session.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
      assert.equal(node.ignored, false, "Chromium must expose the status inside the active dialog");
      assert.equal(node.role.value, "status");
      assert.ok(node.properties.some((p) => p.name === "live" && p.value.value === "polite"));
    } finally {
      await session.detach();
    }
  };
  await ccFilter.fill("@");
  await assertModalStatus("[data-slot='select-status']", /^找到 1 项$/);
  await ccFilter.fill("");
  const firstCc = ccList.getByRole("option").first();
  await firstCc.waitFor();
  const popupGap = await ccList.evaluate((list) => list.closest(".ui-select-popup").getBoundingClientRect().bottom - list.getBoundingClientRect().bottom);
  assert.ok(popupGap >= 0 && popupGap <= 6, `nonempty select must not reserve an empty message row (gap ${popupGap}px)`);
  assert.equal(await firstCc.getAttribute("aria-selected"), "false");
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    const handled = await ccFilter.evaluate((input, init) => !input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })), ime);
    assert.equal(handled, false, "composition Enter must remain available to the input method");
    assert.equal(await firstCc.getAttribute("aria-selected"), "false");
  }
  await page.keyboard.press("Enter");
  assert.equal(await firstCc.getAttribute("aria-selected"), "true", "ordinary Enter selects the highlighted option");
  await page.keyboard.press("Backspace");
  assert.equal(await firstCc.getAttribute("aria-selected"), "false");
  await firstCc.click();
  await cc
    .locator("..")
    .getByRole("button", { name: /^移除 / })
    .click();
  assert.equal(await firstCc.getAttribute("aria-selected"), "false", "removing a chip must not toggle the dropdown");
  await page.keyboard.press("Escape");
  await ccList.waitFor({ state: "hidden" });
  assert.ok(await isFocused(cc), "Escape closes only the searchable dropdown and restores its trigger");
  assert.equal(await issueTitle.inputValue(), "Unsaved native dialog draft");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), issueEditor.getByRole("button", { name: "添加附件" }).click()]);
  await chooser.setFiles({ name: "sdk-picker.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  await assertModalStatus(".attachment-picker-header [role='status']", /附件\s*1\s*个/);
  await issueEditor.getByRole("button", { name: "移除sdk-picker.txt" }).click();
  await issueEditor.getByText("sdk-picker.txt", { exact: true }).waitFor({ state: "hidden" });
  await assertModalStatus(".attachment-picker-header [role='status']", /附件\s*0\s*个/);
  const descriptionInput = issueEditor.getByRole("textbox", { name: "编辑工单描述", exact: true });
  const descriptionHeight = () => descriptionInput.evaluate((input) => input.clientHeight);
  await descriptionInput.fill("");
  const shortHeight = await descriptionHeight();
  await descriptionInput.fill("one\ntwo\nthree\nfour");
  const fourLineHeight = await descriptionHeight();
  assert.ok(fourLineHeight > shortHeight);
  await descriptionInput.fill("many lines\n".repeat(20));
  const cappedHeight = await descriptionHeight();
  assert.ok(cappedHeight > fourLineHeight);
  assert.ok(await descriptionInput.evaluate((input) => input.scrollHeight > input.clientHeight));
  await descriptionInput.fill("many lines\n".repeat(40));
  assert.equal(await descriptionHeight(), cappedHeight);
  await descriptionInput.fill("");
  assert.equal(await descriptionHeight(), shortHeight);
  const expandDescription = issueEditor.getByRole("button", { name: "放大编辑工单描述", exact: true });
  await expandDescription.click();
  const expandedDescription = page.getByRole("dialog", { name: "编辑描述", exact: true });
  const expandedInput = expandedDescription.getByLabel("放大描述编辑器", { exact: true });
  await expandedInput.waitFor();
  assert.equal(await expandedInput.evaluate((input) => input === document.activeElement), true);
  await page.keyboard.press("Escape");
  await expandedDescription.waitFor({ state: "hidden" });
  assert.equal(await expandDescription.evaluate((button) => button === document.activeElement), true);
  // Dirty Issue edits require an explicit discard, including Escape from the parent dialog.
  page.once("dialog", (dialog) => {
    assert.equal(dialog.type(), "confirm");
    assert.match(dialog.message(), /尚未保存/);
    return dialog.accept();
  });
  await page.keyboard.press("Escape");
  await issueEditor.waitFor({ state: "hidden" });
  assert.equal(await editOpener.evaluate((button) => button === document.activeElement), true);
  await page.getByRole("button", { name: "浏览工单代码", exact: true }).click();
  const sourceToolbar = page.getByRole("toolbar", { name: "代码视图" });
  const fileTab = sourceToolbar.getByRole("button", { name: "文件", exact: true });
  await fileTab.click();
  await fileTab.press("ArrowRight");
  assert.ok(await isFocused(sourceToolbar.getByRole("button", { name: "搜索", exact: true })), "toolbar arrows move focus without changing the open source view");
  assert.equal(await fileTab.getAttribute("aria-pressed"), "true");
  const actionsTrigger = page.getByRole("button", { name: "文件操作", exact: true });
  await actionsTrigger.press("ArrowDown");
  const fileMenu = page.getByRole("menu", { name: "文件操作", exact: true });
  await fileMenu.getByRole("menuitem", { name: "新建文件" }).waitFor();
  await page.keyboard.press("Escape");
  await fileMenu.waitFor({ state: "hidden" });
  assert.ok(await isFocused(actionsTrigger), "dismissing the file menu restores focus without executing an action");
  await actionsTrigger.click();
  await fileMenu.getByRole("menuitem", { name: "新建文件" }).click();
  const createPathDialog = page.getByRole("dialog", { name: "新建文件", exact: true });
  const pathDraft = createPathDialog.getByLabel("文件操作路径");
  await page.waitForFunction((input) => input === document.activeElement, await pathDraft.elementHandle());
  await page.keyboard.press("Escape");
  await createPathDialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "sample.json", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "代码内容 sample.json", exact: true });
  await editor.waitFor();
  assert.ok(await page.locator(".monaco-editor .view-lines").innerText());
  await page.waitForFunction(() => new Set(Array.from(document.querySelectorAll(".view-lines span[class^=mtk]"), (span) => getComputedStyle(span).color)).size >= 3);
  // Switching palettes must retheme an already open editor, including JSON's specific string rules.
  await page.getByRole("button", { name: "账户与外观", exact: true }).click();
  const chooseAppearance = (name) => page.locator(".account-panel").getByRole("radio", { name, exact: true }).click();
  for (const scheme of ["浅色", "深色"]) {
    await chooseAppearance(scheme);
    for (const name of ["GitHub", "One Dark Pro", "Dracula", "Tokyo Night"]) {
      await chooseAppearance(name);
      const background = await tokenColor(page, "--sunken");
      const string = await tokenColor(page, "--syntax-string");
      await page.waitForFunction(
        ([bg, fg]) => {
          const editor = document.querySelector(".monaco-editor");
          const value = Array.from(editor.querySelectorAll(".view-lines span[class^=mtk]")).find((span) => span.textContent.includes("original"));
          return value && getComputedStyle(value).color === fg && getComputedStyle(editor.querySelector(".monaco-editor-background")).backgroundColor === bg;
        },
        [background, string],
      );
    }
  }
  await chooseAppearance("跟随系统");
  await chooseAppearance("松烟护眼绿");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".editor-file-icon")).every((image) => image.complete && image.naturalWidth > 0));
  await editor.press("Control+Home");
  await editor.press("Control+f");
  await page.getByRole("textbox", { name: "Find", exact: true }).fill("original");
  await page.keyboard.press("Escape");
  await editor.press("Control+Home");
  await editor.press("Control+a");
  await page.evaluate((value) => navigator.clipboard.writeText(value), '{\n  "message": "edited 订单",\n  "enabled": false\n}\n');
  await editor.press("Control+v");
  await editor.press("Control+s");
  await page.getByLabel("文件保存状态", { exact: true }).filter({ hasText: "已保存" }).waitFor();
  assert.equal(await readFile(path.join(checkout, "sample.json"), "utf8"), '{\r\n  "message": "edited 订单",\r\n  "enabled": false\r\n}\r\n');
  await editor.press("Control+z");
  await editor.press("Control+s");
  await page.getByLabel("文件保存状态", { exact: true }).filter({ hasText: "已保存" }).waitFor();
  assert.match(await readFile(path.join(checkout, "sample.json"), "utf8"), /original 订单/);
  await editor.press("Control+y");
  await editor.press("Control+s");
  await page.getByLabel("文件保存状态", { exact: true }).filter({ hasText: "已保存" }).waitFor();
  assert.match(await readFile(path.join(checkout, "sample.json"), "utf8"), /edited 订单/);
  await sourceToolbar.getByRole("button", { name: "变更", exact: true }).click();
  const initialCommit = page.getByRole("button", { name: "Initial fixture, Fixture", exact: true });
  await initialCommit.click();
  const commitFiles = page.getByRole("group", { name: "Initial fixture 涉及的文件" });
  await commitFiles.getByRole("button", { name: "提交文件 sample.json", exact: true }).waitFor();
  await initialCommit.hover();
  const commitCard = page.getByRole("group", { name: "提交信息", exact: true });
  await commitCard.getByRole("button", { name: "复制提交号", exact: true }).click();
  await commitCard.getByRole("status").filter({ hasText: "已复制" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), baseCommit);
  await page.getByRole("button", { name: "查看差异 sample.json", exact: true }).click();
  await page.getByRole("region", { name: "代码差异", exact: true }).waitFor();
  await page.locator(".source-diff-summary .added").filter({ hasText: "+2" }).waitFor();
  await page.getByRole("button", { name: "账户与外观", exact: true }).click();
  await chooseAppearance("Tokyo Night");
  for (const [side, token] of [
    ["insert", "--ok-soft"],
    ["delete", "--fail-soft"],
  ]) {
    const change = page.locator(`.monaco-diff-editor .char-${side}`).first();
    await change.waitFor();
    assert.equal(await change.evaluate((element) => getComputedStyle(element).backgroundColor), await tokenColor(page, token));
  }
  await chooseAppearance("松烟护眼绿");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "关闭差异", exact: true }).click();
  const verifyDiffCopy = async (copyPage, secure) => {
    assert.equal(await copyPage.evaluate(() => isSecureContext), secure);
    assert.equal(await copyPage.evaluate(() => typeof navigator.clipboard), secure ? "object" : "undefined");
    await copyPage.getByRole("button", { name: "查看差异 copy-whitespace.ts", exact: true }).click();
    await copyPage.locator(".source-diff-summary .added").filter({ hasText: "+2" }).waitFor();
    const copy = async (label, expected, perform) => {
      // A trusted localhost page reads the real clipboard after copying from the HTTP page.
      await page.bringToFront();
      await page.evaluate(() => navigator.clipboard.writeText("copy sentinel"));
      await copyPage.bringToFront();
      await perform();
      await page.bringToFront();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected, `${secure ? "localhost" : "HTTP"} ${label}`);
    };
    // A wide page shows the comparison side by side.
    await copyPage.locator(".monaco-diff-editor .editor.original").waitFor();
    for (const [side, expected] of [
      ["original", copyBefore],
      ["modified", copyAfter],
    ]) {
      await copy(side, expected, async () => {
        const input = copyPage.locator(`.monaco-diff-editor .editor.${side} textarea.inputarea`);
        await input.press("Control+a");
        await input.press("Control+c");
      });
    }
    // The restored browser uses explicit diff layout controls rather than switching on resize.
    await copyPage.getByRole("region", { name: "代码差异", exact: true }).hover();
    await copyPage.getByRole("button", { name: "行内", exact: true }).click();
    const viewport = copyPage.viewportSize();
    const details = copyPage.getByRole("button", { name: "工单详情", exact: true });
    const detailsOpen = (await details.getAttribute("aria-pressed")) === "true";
    if (detailsOpen) await details.click();
    await copyPage.setViewportSize({ width: 1000, height: viewport.height });
    const deletedLines = copyPage.locator(".line-delete-selectable .view-line");
    await deletedLines.first().waitFor();
    for (const method of ["keyboard", "copy event"]) {
      await copy(`inline deletion ${method}`, copyBefore.slice(0, -2), async () => {
        const endpoints = await deletedLines.evaluateAll((lines) => {
          const endpoint = (element, atEnd) => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let text = walker.nextNode();
            if (atEnd) while (walker.nextNode()) text = walker.currentNode;
            const caret = document.createRange();
            caret.setStart(text, atEnd ? text.length : 0);
            caret.collapse(true);
            const box = caret.getBoundingClientRect();
            return { x: box.x + (atEnd ? -0.3 : 0.3), y: box.y + box.height / 2 };
          };
          return { start: endpoint(lines[0], false), end: endpoint(lines.at(-1), true) };
        });
        await copyPage.mouse.move(endpoints.start.x, endpoints.start.y);
        await copyPage.mouse.down();
        await copyPage.mouse.move(endpoints.end.x, endpoints.end.y, { steps: 10 });
        await copyPage.mouse.up();
        const selected = await copyPage.evaluate(() => window.getSelection()?.toString());
        assert.match(selected, /original/);
        if (method === "keyboard") await copyPage.keyboard.press("Control+c");
        else assert.equal(await copyPage.evaluate(() => document.execCommand("copy")), true);
        assert.equal(await copyPage.evaluate(() => window.getSelection()?.toString()), selected, "copy preserves the native selection");
      });
    }
    await copyPage.setViewportSize(viewport);
    if (detailsOpen) await details.click();
    await copyPage.getByRole("button", { name: "关闭差异", exact: true }).click();
  };
  await verifyDiffCopy(page, true);
  const httpPage = await browser.newPage({ viewport: { width: 1680, height: 1050 } });
  try {
    await httpPage.goto(`${origin.replace("127.0.0.1", "issue-pilot.test")}/?issue=${issue.key}`);
    await httpPage.getByRole("button", { name: "浏览工单代码", exact: true }).click();
    await httpPage.getByRole("toolbar", { name: "代码视图" }).getByRole("button", { name: "变更", exact: true }).click();
    await verifyDiffCopy(httpPage, false);
    await httpPage.getByRole("button", { name: "关闭代码浏览器", exact: true }).click();
    assert.equal(await httpPage.evaluate(() => typeof crypto.randomUUID), "undefined");
    const text = "Browser plain HTTP message";
    // A second window must not inherit the first editor or consume its keystrokes.
    await httpPage.getByText("终端正在使用中", { exact: false }).first().waitFor();
    await page.getByRole("button", { name: "关闭 Agent 面板", exact: true }).click();
    await page.locator(".pi-terminal .xterm").waitFor({ state: "detached" });
    await httpPage.getByRole("button", { name: "重新连接", exact: true }).click();
    await typeDraft(httpPage, text);
    await httpPage.keyboard.press("Enter");
    await waitFor(() => engine.messages.at(-1) === text, { attempts: 600, intervalMs: 25 });
  } finally {
    await httpPage.close();
  }
  assert.equal(await readFile(path.join(checkout, "copy-whitespace.ts"), "utf8"), copyAfter);
  await fileTab.click();
  await page.getByRole("button", { name: "notes.ts", exact: true }).click();
  await page.getByRole("textbox", { name: "代码内容 notes.ts", exact: true }).waitFor();
  await page.getByRole("button", { name: "sample.json", exact: true }).click();
  await editor.waitFor();
  assert.equal(failures.length, 0, failures.join("\n"));
  const external = '{"external": true}\r\n';
  await writeFile(path.join(checkout, "sample.json"), external);
  await editor.press("Control+End");
  const conflict = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/source/file") && response.status() === 409);
  await page.keyboard.insertText("// retained draft");
  await editor.press("Control+s");
  await conflict;
  await page.getByRole("alert").filter({ hasText: "文件已被其他操作修改" }).waitFor();
  await page.getByLabel("文件保存状态", { exact: true }).filter({ hasText: "保存失败 · 草稿已保留" }).waitFor();
  assert.equal(await readFile(path.join(checkout, "sample.json"), "utf8"), external);
  assert.match(await page.locator(".monaco-editor .view-lines").innerText(), /retained.*draft/);
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("radio", { name: "首页", exact: true }).click();
  await editor.waitFor();
  assert.match(await page.locator(".monaco-editor .view-lines").innerText(), /retained.*draft/);
  page.once("dialog", (dialog) => {
    assert.equal(dialog.type(), "confirm");
    assert.match(dialog.message(), /放弃这些修改/);
    return dialog.accept();
  });
  await page.locator(".source-monaco-editor").hover();
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await page.getByLabel("文件保存状态", { exact: true }).filter({ hasText: "已保存" }).waitFor();
  await page.waitForFunction(() => document.querySelector(".monaco-editor .view-lines")?.textContent.includes("external"));
  await page.getByRole("button", { name: "关闭代码浏览器", exact: true }).click();
  const draft = "unsent browser draft";
  await typeDraft(page, draft);
  await page.getByRole("radio", { name: "首页", exact: true }).click();
  await page.getByRole("radio", { name: "工单", exact: true }).click();
  await waitForDraft(page, draft);
  for (const width of [960, 980, 1020, 1180, 1200, 1260]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.evaluate(() => ({
      contentWidth: document.querySelector(".app-content").scrollWidth,
      detailRight: document.querySelector(".issue-workspace").getBoundingClientRect().right,
    }));
    assert.ok(layout.contentWidth <= width && layout.detailRight <= width, `Issue actions are clipped at ${width}px: ${JSON.stringify(layout)}`);
  }
  await page.setViewportSize({ width: 1680, height: 1050 });
  await readyTerminal(page);
  const publish = (event) => events.publish({ id: randomUUID(), issueId: issue.id, createdAt: new Date().toISOString(), event });
  publish({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Browser reasoning evidence" },
        {
          type: "text",
          text: 'Browser SSE evidence\n\nSecond paragraph 订单\n\n```text\nvalue\n```~\n<img src="x">\n```\n\n[unfinished](/file\\) and [valid](https://example.test/file\\))',
        },
      ],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      timestamp: Date.now(),
      stopReason: "stop",
      usage: {
        input: 8_000,
        output: 960,
        cacheRead: 8_000,
        cacheWrite: 1_040,
        totalTokens: 18_000,
        cost: { input: 1, output: 1, cacheRead: 2, cacheWrite: 1.767, total: 5.767, totalFromProvider: false },
      },
    },
  });
  // The status line keeps context, tokens and cost; pressing it opens every metric with its meaning.
  const usageGroup = page.getByRole("group", { name: "会话用量", exact: true });
  await usageGroup.getByText(/\$5\.77/).waitFor();
  await usageGroup.getByRole("button").click();
  const usagePanel = page.getByRole("dialog", { name: "会话用量", exact: true });
  const usageDetails = await usagePanel.innerText();
  assert.match(usageDetails, /会话累计费用，记录来源不等于最终账单\s*\$5\.767（估算）/);
  assert.match(usageDetails, /最近一次主模型请求的缓存命中率\s*46\.9%/);
  await page.keyboard.press("Escape");
  await usagePanel.waitFor({ state: "hidden" });
  for (const width of [1680, 1200, 980, 520, 390]) {
    await setWidth(page, width, 900, "对话");
    const fits = await usageGroup.evaluate((element) => {
      const footer = element.closest("footer").getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return bounds.left >= footer.left - 1 && bounds.right <= footer.right + 1;
    });
    assert.ok(fits, `The usage summary leaves the status line at ${width}px`);
  }
  await page.setViewportSize({ width: 1680, height: 1050 });
  await openRecord(page);
  await record(page).getByText("Second paragraph 订单", { exact: true }).waitFor();
  const message = page.locator(".agent-message.assistant");
  assert.equal(await message.locator("pre code").textContent(), 'value\n```~\n<img src="x">\n');
  assert.equal(await message.locator("img").count(), 0);
  assert.equal(await message.locator("a").count(), 1);
  assert.match(await message.innerText(), /\[unfinished\]\(\/file\)/);
  assert.equal(await message.getByRole("link", { name: "valid", exact: true }).getAttribute("href"), "https://example.test/file)");
  const selected = await page.locator(".agent-message.assistant").evaluate((element) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  assert.match(selected, /Browser SSE evidence/);
  assert.match(selected, /Second paragraph 订单/);
  await page.evaluate(() => window.getSelection().removeAllRanges());
  // Finished thinking folds to one line and opens on request.
  const thinking = message.locator("details.agent-thinking");
  assert.match(await thinking.locator("summary").innerText(), /^思考 · \d+ 字$/);
  await thinking.locator("summary").click();
  await page.getByText("Browser reasoning evidence", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1920, height: 1050 });
  const transcriptWidth = await page.locator(".agent-scroll").evaluate((element) => element.clientWidth);
  const conversationWidth = await page.locator(".agent-conversation").evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(Math.abs(transcriptWidth - conversationWidth) < 2, `Conversation width ${conversationWidth} does not fill ${transcriptWidth}`);
  await page.setViewportSize({ width: 1680, height: 1050 });

  const queryMetadata = {
    region: "cn-hangzhou",
    project: "fixture-project",
    logstore: "application-log",
    from: 1_700_000_000,
    to: 1_700_003_600,
    timezone: "Asia/Shanghai",
    queryMode: "query",
    order: "newest_first",
    pagination: "offset",
    returnedRows: 65,
    possiblyIncomplete: false,
  };
  const queryRecords = Array.from({ length: 65 }, (_, index) => ({
    id: index,
    message: `fixture log ${index}`,
    level: index % 2 ? "INFO" : "WARN",
    latency: index,
    details: { enabled: false, trace: "x".repeat(220) },
    source: "<img src=x onerror=alert(1)>",
  }));
  const queryText = JSON.stringify({ query: queryMetadata, records: queryRecords });
  publish({ type: "tool_execution_start", toolCallId: "query-table", toolName: "service_query", args: { capability: "sls", environment: "test", service: "browser" } });
  publish({
    type: "tool_execution_end",
    toolCallId: "query-table",
    toolName: "service_query",
    isError: false,
    result: { content: [{ type: "text", text: queryText }], details: { provider: "aliyun-sls-cli", ...queryMetadata } },
  });
  const queryCard = page.locator("details.agent-tool", { has: page.getByLabel("工具 SLS test/browser", { exact: true }) });
  await queryCard.waitFor();
  assert.equal(await queryCard.locator("table, pre").count(), 0, "query results remain lazy while collapsed");
  await queryCard.locator("summary").click();
  await queryCard.getByRole("table").waitFor();
  assert.equal(await queryCard.locator("tbody tr").count(), 50);
  assert.equal(await queryCard.locator("img").count(), 0);
  await queryCard.getByRole("button", { name: "按 id 升序排列", exact: true }).focus();
  await page.keyboard.press("Enter");
  await queryCard.locator('th[aria-sort="ascending"]').waitFor();
  await page.keyboard.press("Enter");
  await queryCard.locator('th[aria-sort="descending"]').waitFor();
  assert.equal(await queryCard.locator("tbody tr").first().locator("td").nth(1).textContent(), "64");
  await page.keyboard.press("Enter");
  await queryCard.locator("th[aria-sort]").waitFor({ state: "detached" });
  await queryCard.getByRole("button", { name: "下一页", exact: true }).click();
  await queryCard.getByText("51–65 / 65 条", { exact: true }).waitFor();
  assert.equal(await queryCard.locator("tbody tr").count(), 15);
  await queryCard.getByRole("textbox", { name: "筛选本次查询结果" }).fill("wArN");
  await queryCard.getByText("1–33 / 33 条", { exact: true }).waitFor();
  await queryCard.getByRole("radio", { name: "原文", exact: true }).click();
  await queryCard.locator("pre").waitFor();
  assert.equal(await queryCard.locator("pre").textContent(), queryText);
  await page.keyboard.press("ArrowLeft");
  await queryCard.getByRole("table").waitFor();
  assert.equal(await queryCard.getByRole("textbox").inputValue(), "wArN");
  await queryCard.getByRole("button", { name: "复制筛选结果", exact: true }).click();
  await queryCard.getByText("已复制筛选结果（33 条）", { exact: true }).waitFor();
  assert.deepEqual(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText())),
    queryRecords.filter((row) => row.level === "WARN"),
  );
  const recordOpener = queryCard.getByRole("button", { name: "查看第 1 条记录", exact: true });
  await recordOpener.click();
  const recordDialog = page.getByRole("dialog", { name: "查询记录 · 第 1 条", exact: true });
  await recordDialog.waitFor();
  assert.ok((await recordDialog.innerText()).includes("x".repeat(220)), "record details retain the entire long field");
  const browserClipboard = await page.evaluateHandle(() => navigator.clipboard);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  try {
    await recordDialog.getByRole("button", { name: "复制字段 details", exact: true }).click();
    await recordDialog.getByText("已复制字段 details", { exact: true }).waitFor();
    assert.deepEqual(JSON.parse(await browserClipboard.evaluate((clipboard) => clipboard.readText())), queryRecords[0].details);
  } finally {
    await page.evaluate((clipboard) => Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard }), browserClipboard);
    await browserClipboard.dispose();
  }
  const abortRequests = [];
  const trackAbort = (request) => {
    if (request.method() === "POST" && request.url().endsWith(`/api/issues/${issue.key}/abort`)) abortRequests.push(request.url());
  };
  page.on("request", trackAbort);
  engine.running.add(issue.id);
  publish({ type: "issue_run_state", state: "running" });
  await page.getByTitle("停止当前处理并取消后续排队，保留未发送草稿", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(abortRequests, [], "Escape in a record dialog must not abort the active Agent");
  await recordDialog.waitFor({ state: "hidden" });
  assert.ok(await isFocused(recordOpener), "record dialog restores focus to the original row");
  for (const width of [1680, 980, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await queryCard.evaluate((element) => {
      const scroll = element.querySelector(".agent-query-scroll");
      return { right: element.getBoundingClientRect().right, width: element.clientWidth, content: element.scrollWidth, scrollHeight: scroll.clientHeight };
    });
    assert.ok(bounds.right <= width && bounds.content <= bounds.width && bounds.scrollHeight <= 360, `Query table overflows at ${width}px: ${JSON.stringify(bounds)}`);
    if (width === 390) {
      await queryCard.getByRole("textbox", { name: "筛选本次查询结果" }).fill("fixture log 64");
      await queryCard.getByText("1–1 / 1 条", { exact: true }).waitFor();
      await queryCard.getByRole("radio", { name: "原文", exact: true }).click();
      await queryCard.locator("pre").waitFor();
      await queryCard.getByRole("radio", { name: "表格", exact: true }).click();
      await queryCard.getByRole("textbox").fill("wArN");
      await queryCard.getByText("1–33 / 33 条", { exact: true }).waitFor();
      await recordOpener.click();
      await recordDialog.waitFor();
      const recordBounds = await recordDialog.boundingBox();
      assert.ok(recordBounds.x >= 0 && recordBounds.x + recordBounds.width <= width);
      await recordDialog.getByRole("button", { name: "关闭", exact: true }).click();
      await recordDialog.waitFor({ state: "hidden" });
    }
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
      await mkdir(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, { recursive: true });
      await queryCard.locator("summary").scrollIntoViewIfNeeded();
      await page
        .locator("dialog[open]")
        .filter({ has: queryCard })
        .screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `query-result-${width}.png`) });
    }
  }
  const queryScroll = queryCard.getByRole("region", { name: "查询结果表格，可滚动" });
  await queryScroll.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".agent-query-scroll").scrollLeft > 0);
  await queryCard.locator("summary").click();
  await queryCard.getByRole("table").waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await closeRecord(page);
  assert.deepEqual(abortRequests, [], "Closing the conversation record must not abort the active Agent");
  page.off("request", trackAbort);
  engine.running.delete(issue.id);
  publish({ type: "issue_run_state", state: "idle" });
  await page.getByTitle("停止当前处理并取消后续排队，保留未发送草稿", { exact: true }).waitFor({ state: "hidden" });
  await waitForDraft(page, draft);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await waitFor(() => engine.messages.at(-1) === draft, { attempts: 600, intervalMs: 25 });
  const resources = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .filter((entry) => entry.name.endsWith(".js"))
      .map((entry) => ({ url: new URL(entry.name).pathname, bytes: entry.encodedBodySize })),
  );
  assert.equal(
    resources.some(({ url }) => /jsonMode|json\.worker/.test(url)),
    false,
  );
  if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
    await mkdir(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, "application.png"), fullPage: true });
  }
  await openRecord(page);
  publish({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: [
            `Long paragraph evidence ${"采购单核实结论与生产证据。".repeat(100)}`,
            `Long identifier evidence \`${"order_trace_".repeat(120)}\``,
            `| 时间 | 核实结果 |\n| --- | --- |\n| 11 月 5 日 13:40 | ${"生产接口返回关联采购单状态与核实结果。".repeat(50)} |`,
            `| ${Array.from({ length: 48 }, (_, index) => `列${index}`).join(" | ")} |\n| ${Array(48).fill("---").join(" | ")} |\n| ${Array(48).fill("证据").join(" | ")} |`,
          ].join("\n\n"),
        },
      ],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  });
  const overflowMessage = page.locator(".agent-message.assistant").filter({ hasText: "Long paragraph evidence" });
  await overflowMessage.waitFor();
  for (const width of [1280, 1680, 1920]) {
    await page.setViewportSize({ width, height: 1050 });
    const layout = await overflowMessage.evaluate((element) => {
      const scroll = element.closest(".agent-scroll");
      const body = element.querySelector(".markdown-body");
      const bounds = body.getBoundingClientRect();
      const paragraph = [...body.querySelectorAll("p")].find((p) => p.textContent.startsWith("Long paragraph evidence"));
      const identifier = [...body.querySelectorAll("p")].find((p) => p.textContent.startsWith("Long identifier evidence"));
      const wideTable = body.querySelectorAll("table")[1];
      return {
        bodyFits: bounds.right <= scroll.getBoundingClientRect().right,
        noMessageOverflow: element.scrollWidth <= element.clientWidth + 1,
        paragraphWraps: paragraph.offsetHeight > parseFloat(getComputedStyle(paragraph).lineHeight) * 2,
        identifierFits: identifier.scrollWidth <= identifier.clientWidth + 1,
        tableFits: wideTable.getBoundingClientRect().right <= bounds.right + 1,
        tableScrolls: wideTable.scrollWidth > wideTable.clientWidth && getComputedStyle(wideTable).overflowX === "auto",
      };
    });
    assert.ok(Object.values(layout).every(Boolean), `Markdown overflow at ${width}px: ${JSON.stringify(layout)}`);
  }
  await closeRecord(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "浏览工单代码", exact: true }).click();
  await fileTab.click();
  await page.getByRole("button", { name: "sample.json", exact: true }).click();
  await editor.waitFor();
  const bounds = await page.locator(".source-monaco-editor").boundingBox();
  assert.ok(bounds.width > 100 && bounds.height > 100 && bounds.x >= 0 && bounds.x + bounds.width <= 1280);
  if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
    await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, "code-1280.png"), fullPage: true });
  }
  for (let index = 0; index < 20; index += 1) {
    const suffix = String(index).padStart(2, "0");
    const email = `member-${suffix}@example.test`;
    const response = await app.inject({
      method: "POST",
      url: "/api/users",
      headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
      payload: { subject: email, name: `Scroll fixture member ${suffix}`, email, role: "product" },
    });
    assert.equal(response.statusCode, 201, response.body);
  }
  await page.getByRole("button", { name: "关闭代码浏览器", exact: true }).click();
  for (let index = 0; index < 300; index += 1) {
    const registered = await app.inject({
      method: "POST",
      url: "/api/repositories",
      payload: { name: `Repository ${index}`, url: `git@example.test:repo-${String(index).padStart(3, "0")}.git`, group: "other" },
    });
    assert.equal(registered.statusCode, 201, registered.body);
  }
  const longName = "example-mall-docking-chinarailway";
  const longUrl = `git@example.test:digital-biz-projects/example/docking-servers/${longName}.git`;
  const longRepository = await app.inject({ method: "POST", url: "/api/repositories", payload: { name: longName, url: longUrl, group: "other" } });
  assert.equal(longRepository.statusCode, 201, longRepository.body);
  await createService(app, "ai-platform", ["test"], [longUrl]);
  await page.getByRole("radio", { name: "配置", exact: true }).click();
  await page.getByRole("tab", { name: "仓库", exact: true }).click();
  const repositoryList = page.getByRole("region", { name: "仓库列表", exact: true });
  // The page opens on repositories services use; these fixtures are not used yet.
  await page.getByRole("radiogroup", { name: "使用状态" }).getByRole("radio", { name: "全部" }).click();
  await repositoryList.getByText("Repository 299", { exact: true }).waitFor({ state: "attached" });
  for (const width of [1280, 520]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await repositoryList.getAttribute("tabindex"), "0");
    assert.equal(await repositoryList.evaluate((element) => element.scrollHeight > element.clientHeight && getComputedStyle(element).overflowY === "auto"), true);
    await repositoryList.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const listBounds = await repositoryList.boundingBox();
    const lastBounds = await repositoryList.getByRole("row").last().boundingBox();
    assert.ok(lastBounds.y >= listBounds.y && lastBounds.y + lastBounds.height <= listBounds.y + listBounds.height + 1);
    assert.equal(await page.getByRole("button", { name: "登记仓库", exact: true }).isVisible(), true);
    const longRow = repositoryList.getByRole("row").filter({ has: page.getByText(longName, { exact: true }) });
    await longRow.scrollIntoViewIfNeeded();
    const nameCell = longRow.getByText(longName, { exact: true });
    const addressCell = longRow.getByText(longUrl, { exact: true });
    const serviceCell = longRow.getByRole("button", { name: "ai-platform", exact: true });
    assert.equal(await nameCell.getAttribute("title"), longName);
    assert.equal(await addressCell.getAttribute("title"), longUrl);
    assert.equal(await serviceCell.getAttribute("title"), "ai-platform");
    assert.equal(await addressCell.evaluate((element) => getComputedStyle(element).whiteSpace), "nowrap");
    assert.ok((await addressCell.boundingBox()).height <= 20);
    assert.ok((await serviceCell.boundingBox()).height <= 32);
    if (width === 1280) assert.ok((await longRow.boundingBox()).height <= 56);
    assert.equal(await repositoryList.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `repositories-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("tab", { name: "服务", exact: true }).click();
  const compactTabs = page.getByRole("tablist", { name: "服务列表", exact: true });
  await compactTabs.getByRole("tab").first().waitFor();
  // The service list sits beside the selected service and never scrolls sideways.
  const compactBounds = await compactTabs.boundingBox();
  const compactDetail = await page.locator(".service-detail").boundingBox();
  assert.ok(compactBounds.x + compactBounds.width <= compactDetail.x, JSON.stringify({ compactBounds, compactDetail }));
  assert.equal(await compactTabs.evaluate((element) => getComputedStyle(element).overflowX === "hidden" && element.scrollWidth <= element.clientWidth), true);
  const descriptionLines = Array.from({ length: 32 }, (_, index) => `Service description fixture paragraph ${index + 1}.`);
  const longDescription = await app.inject({
    method: "POST",
    url: "/api/services",
    headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
    payload: { ...servicePayload("description-scroll", ["test"], [mallRepository]), description: descriptionLines.join("\n\n") },
  });
  assert.equal(longDescription.statusCode, 201, longDescription.body);
  for (let index = 0; index < 20; index += 1) await createService(app, `demo-namespace-${String(index).padStart(2, "0")}-servers`, ["test"]);
  await page.reload();
  await page.getByRole("radio", { name: "配置", exact: true }).click();
  await page.getByRole("tab", { name: "服务", exact: true }).click();
  const serviceTabs = page.getByRole("tablist", { name: "服务列表", exact: true });
  const serviceAdd = page.locator(".service-list-header").getByRole("button", { name: "添加", exact: true });
  const serviceEdit = page.locator(".service-title").getByRole("button", { name: "编辑", exact: true });
  await serviceTabs.getByRole("tab", { name: "demo-namespace-19-servers", exact: true }).waitFor({ state: "attached" });
  const serviceCategory = page.getByRole("tablist", { name: "配置分类" }).getByRole("tab", { name: "服务", exact: true });
  await serviceCategory.focus();
  await page.keyboard.press("Tab");
  assert.ok(await isFocused(serviceAdd), "Tab leaves the settings categories for the list's own action");
  await page.keyboard.press("Tab");
  assert.ok(await isFocused(serviceTabs.getByRole("tab", { selected: true })), "the next Tab enters the selected service");
  await page.keyboard.press("End");
  const endTab = serviceTabs.getByRole("tab").last();
  assert.ok(await isFocused(endTab));
  assert.equal(await endTab.getAttribute("aria-selected"), "true");
  await page.keyboard.press("Tab");
  assert.ok(await isFocused(serviceEdit), "editing follows the tablist with the selected service");
  await page.keyboard.press("Shift+Tab");
  assert.ok(await isFocused(endTab), "backward tabbing re-enters on the selected service");
  for (const width of [1280, 700, 520]) {
    await page.setViewportSize({ width, height: 800 });
    const tabBounds = await serviceTabs.boundingBox();
    const actionBounds = await serviceEdit.boundingBox();
    const detailBounds = await page.locator(".service-detail").boundingBox();
    const layout = JSON.stringify({ width, tabBounds, actionBounds, detailBounds });
    assert.ok(tabBounds.x >= 0 && actionBounds.x + actionBounds.width <= width && detailBounds.x + detailBounds.width <= width + 0.5, layout);
    // Wide screens put the list beside the service; narrow ones stack list, actions and detail.
    if (width > 700) assert.ok(tabBounds.x + tabBounds.width <= detailBounds.x && tabBounds.x + tabBounds.width <= actionBounds.x, layout);
    else assert.ok(tabBounds.y + tabBounds.height <= actionBounds.y && actionBounds.y + actionBounds.height <= detailBounds.y, layout);
    // Many services scroll inside the list, never sideways.
    assert.equal(await serviceTabs.evaluate((element) => element.scrollHeight > element.clientHeight && element.scrollWidth <= element.clientWidth), true);
    const lastService = serviceTabs.getByRole("tab", { name: "demo-namespace-19-servers", exact: true });
    await lastService.scrollIntoViewIfNeeded();
    await lastService.click();
    assert.equal(await lastService.getAttribute("aria-selected"), "true");
    const activeStyle = await lastService.evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      radius: getComputedStyle(element).borderRadius,
      border: getComputedStyle(element).borderBottomWidth,
    }));
    assert.deepEqual(activeStyle, { background: await tokenColor(page, "--accent-soft"), radius: "7px", border: "0px" });
    assert.equal(await page.getByRole("combobox", { name: "选择服务", exact: true }).count(), 0);
    assert.equal(await serviceAdd.isVisible(), true);
    assert.equal(await serviceEdit.isVisible(), true);
    assert.equal(await page.locator(".service-title h2").textContent(), "demo-namespace-19-servers");
    await page.locator(".service-detail h3").first().click();
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `services-${width}.png`), fullPage: true });
  }
  await serviceEdit.click();
  const serviceDialog = page.getByRole("dialog", { name: "编辑服务", exact: true });
  await serviceDialog.waitFor();
  await serviceDialog.getByRole("button", { name: "取消", exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("radio", { name: "配置", exact: true }).click();
  const settingsTabs = page.getByRole("tablist", { name: "配置分类" });
  const repositoryListRequests = [];
  const recordRepositoryList = (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/repositories") repositoryListRequests.push(url.pathname + url.search);
  };
  page.on("request", recordRepositoryList);
  await settingsTabs.getByRole("tab", { name: "仓库", exact: true }).click();
  const repositories = page.getByRole("region", { name: "仓库管理" });
  const list = repositories.getByRole("region", { name: "仓库列表" });
  const add = repositories.getByRole("button", { name: "登记仓库" });
  const group = repositories.getByRole("combobox", { name: "仓库分组" });
  const assertSubtleScrollbar = async (area) => {
    const style = await area.evaluate((node) => {
      const { scrollbarWidth, scrollbarColor, scrollbarGutter } = getComputedStyle(node);
      return { scrollbarWidth, scrollbarColor, scrollbarGutter };
    });
    assert.equal(style.scrollbarWidth, "thin");
    assert.match(style.scrollbarColor, / rgba\(0, 0, 0, 0\)$/);
    assert.equal(style.scrollbarGutter, "auto");
  };
  const scrollToEnd = async (area) => {
    const tabsTop = (await settingsTabs.boundingBox()).y;
    assert.ok(await area.evaluate((node) => getComputedStyle(node).overflowY === "auto" && node.scrollHeight > node.clientHeight));
    await assertSubtleScrollbar(area);
    await area.press("End");
    await page.waitForFunction((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1, await area.elementHandle());
    assert.equal((await settingsTabs.boundingBox()).y, tabsTop);
  };
  const selectGroup = async (name) => {
    await group.click();
    const options = page.getByRole("listbox", { name: "仓库分组" });
    await options.getByRole("option", { name, exact: true }).click();
    await options.waitFor({ state: "hidden" });
  };
  await list.getByText(mallRepository, { exact: true }).waitFor();
  assert.deepEqual(repositoryListRequests, ["/api/repositories"]);
  assert.equal(await group.innerText(), "全部");
  const addPosition = await add.boundingBox();
  await scrollToEnd(list);
  assert.deepEqual(await add.boundingBox(), addPosition);
  await selectGroup("mdm");
  await list.getByText(mdmRepositories[0], { exact: true }).waitFor();
  assert.equal(await list.getByText(mallRepository, { exact: true }).count(), 0);
  await page.waitForFunction((node) => node.scrollTop === 0, await list.elementHandle());
  await selectGroup("mall");
  await list.getByText(mallRepository, { exact: true }).waitFor();
  assert.equal(await list.getByText(mdmRepositories[0], { exact: true }).count(), 0);
  assert.ok(await list.evaluate((node) => node.scrollHeight === node.clientHeight && node.offsetWidth === node.clientWidth));
  await selectGroup("全部");
  assert.deepEqual(repositoryListRequests, ["/api/repositories"]);
  const usage = repositories.getByRole("radiogroup", { name: "使用状态" });
  const searchRepositories = repositories.getByRole("textbox", { name: "搜索仓库" });
  assert.equal(await usage.getByRole("radio", { name: "在用" }).getAttribute("aria-checked"), "true");
  assert.equal(await list.getByText("Repository 299", { exact: true }).count(), 0);
  await list.getByText(mdmRepositories[0], { exact: true }).waitFor();
  await usage.getByRole("radio", { name: "未使用" }).click();
  await list.getByText("Repository 299", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await list.getByText(mdmRepositories[0], { exact: true }).count(), 0);
  await usage.getByRole("radio", { name: "全部" }).click();
  // Address search matches too.
  await searchRepositories.fill("repo-042");
  await list.getByText("Repository 42", { exact: true }).waitFor();
  assert.equal(await list.getByText(mdmRepositories[0], { exact: true }).count(), 0);
  await searchRepositories.clear();
  await list.getByText(mdmRepositories[0], { exact: true }).waitFor();
  await add.click();
  const registration = page.getByRole("dialog", { name: "登记仓库" });
  const customGroupRepo = "git@example.test:digital-biz-projects/mdm/custom-group-fixture.git";
  await registration.getByRole("textbox", { name: "仓库地址" }).fill(customGroupRepo);
  await registration.getByRole("combobox", { name: "仓库分组" }).click();
  await page.getByRole("option", { name: "新建分组…" }).click();
  await registration.getByRole("textbox", { name: "新分组名称" }).fill("Platform Ops");
  await registration.getByRole("button", { name: "保存" }).click();
  await registration.waitFor({ state: "hidden" });
  await list.getByText(customGroupRepo, { exact: true }).waitFor();
  await selectGroup("platform ops");
  await list.getByText(customGroupRepo, { exact: true }).waitFor();
  assert.equal(await list.getByText(mdmRepositories[0], { exact: true }).count(), 0);
  await list.getByRole("button", { name: "编辑", exact: true }).click();
  const repositoryEdit = page.getByRole("dialog", { name: "编辑仓库" });
  const editGroup = repositoryEdit.getByRole("combobox", { name: "仓库分组" });
  assert.equal(await editGroup.innerText(), "platform ops");
  await editGroup.click();
  await page.getByRole("option", { name: "mall", exact: true }).click();
  await repositoryEdit.getByRole("button", { name: "保存" }).click();
  await repositoryEdit.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector('.repository-toolbar [aria-label="仓库分组"]')?.textContent === "全部");
  await selectGroup("mall");
  await list.getByText(customGroupRepo, { exact: true }).waitFor();
  await selectGroup("全部");
  assert.ok(repositoryListRequests.every((url) => url === "/api/repositories"));
  page.off("request", recordRepositoryList);

  const settingsViewport = { width: 520, height: 540 };
  await page.setViewportSize(settingsViewport);
  await scrollToEnd(list);
  for (const control of [searchRepositories, usage, group, add]) {
    const box = await control.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= settingsViewport.width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await settingsTabs.getByRole("tab", { name: "用户", exact: true }).click();
  const usersPanel = page.getByRole("tabpanel", { name: "用户", exact: true });
  const people = usersPanel.getByRole("region", { name: "人员列表" });
  const credentials = usersPanel.getByRole("region", { name: "我的凭证" });
  const searchPeople = usersPanel.getByRole("textbox", { name: "搜索人员" });
  const addPerson = usersPanel.getByRole("button", { name: "添加人员" });
  const tableHeading = people.getByRole("columnheader", { name: "姓名" });
  await people.getByText("Scroll fixture member 19", { exact: true }).waitFor();
  const fixedControls = [credentials, searchPeople, addPerson, tableHeading];
  const fixedPositions = await Promise.all(fixedControls.map((control) => control.boundingBox()));
  await scrollToEnd(people);
  assert.deepEqual(await Promise.all(fixedControls.map((control) => control.boundingBox())), fixedPositions);
  assert.ok(await usersPanel.evaluate((node) => node.scrollHeight === node.clientHeight));
  await searchPeople.fill("member 19");
  assert.equal(await people.getByText("Scroll fixture member 00", { exact: true }).count(), 0);
  assert.ok(await people.evaluate((node) => node.scrollHeight === node.clientHeight && node.offsetWidth === node.clientWidth));
  await searchPeople.clear();
  await page.setViewportSize(settingsViewport);
  await people.scrollIntoViewIfNeeded();
  await scrollToEnd(people);

  const endpointsViewport = { width: 1280, height: 1100 };
  await page.setViewportSize(endpointsViewport);
  await settingsTabs.getByRole("tab", { name: "端点", exact: true }).click();
  const endpointsPanel = page.getByRole("tabpanel", { name: "端点", exact: true });
  const clientConfig = endpointsPanel.getByRole("region", { name: "客户端接入配置" });
  const tools = endpointsPanel.getByRole("region", { name: "工具列表" });
  const copyConfig = endpointsPanel.getByRole("button", { name: "复制配置" });
  await tools.waitFor();
  const assertPanelFixed = async (panel) => {
    assert.deepEqual(
      await panel.evaluate((node) => {
        node.scrollTop = 200;
        return [node.scrollTop, node.closest(".app-content").scrollTop, window.scrollY];
      }),
      [0, 0, 0],
    );
  };
  for (const viewport of [endpointsViewport, { width: 1280, height: 800 }, settingsViewport]) {
    await page.setViewportSize(viewport);
    const preview = endpointsPanel.getByLabel("MCP 客户端配置");
    assert.ok(await preview.evaluate((node) => node.scrollWidth === node.clientWidth));
    assert.ok(await endpointsPanel.evaluate((node) => node.scrollWidth <= node.clientWidth));
    const configBounds = await clientConfig.boundingBox();
    const toolsBounds = await tools.boundingBox();
    // Wide screens put the tools beside the configuration; narrow ones stack them.
    if (viewport.width > 960) assert.ok(configBounds.x + configBounds.width <= toolsBounds.x, JSON.stringify({ viewport, configBounds, toolsBounds }));
    else assert.ok(configBounds.y + configBounds.height <= toolsBounds.y, JSON.stringify({ viewport, configBounds, toolsBounds }));
    if (await tools.evaluate((node) => node.scrollHeight > node.clientHeight)) await scrollToEnd(tools);
    await copyConfig.scrollIntoViewIfNeeded();
    assert.equal(await copyConfig.isVisible(), true);
  }

  await settingsTabs.getByRole("tab", { name: "参数", exact: true }).click();
  const parametersPanel = page.getByRole("tabpanel", { name: "参数", exact: true });
  const parameters = parametersPanel.getByRole("region", { name: "参数表单" });
  const saveParameters = parametersPanel.getByRole("button", { name: "保存参数" });
  await saveParameters.waitFor();
  assert.deepEqual(await parameters.locator(".parameter-group > h3").allTextContents(), ["执行", "工作区回收", "查询超时"]);
  const lastParameter = parameters.getByRole("radiogroup", { name: "工单搜索" });
  for (const viewport of [settingsViewport, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const savePosition = await saveParameters.boundingBox();
    // The number of fields can grow; keep scrolling in the form and the save action fixed.
    if (viewport === settingsViewport || (await parameters.evaluate((node) => node.scrollHeight > node.clientHeight))) await scrollToEnd(parameters);
    await assertPanelFixed(parametersPanel);
    assert.deepEqual(await saveParameters.boundingBox(), savePosition);
    const formBounds = await parameters.boundingBox();
    const lastParameterBounds = await lastParameter.boundingBox();
    assert.ok(lastParameterBounds.y >= formBounds.y && lastParameterBounds.y + lastParameterBounds.height <= formBounds.y + formBounds.height + 1);
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `parameters-${viewport.width}.png`), fullPage: true });
  }
  const networkMode = parameters.getByRole("radiogroup", { name: "工单网络访问" });
  assert.equal(await networkMode.getByRole("radio", { name: "开放网络" }).getAttribute("aria-checked"), "true");
  assert.equal(await parameters.getByRole("textbox", { name: "Agent 网络基础白名单" }).count(), 0);

  await networkMode.getByRole("radio", { name: "域名白名单" }).click();
  const allowedDomains = parameters.getByRole("textbox", { name: "Agent 网络基础白名单" });
  await allowedDomains.fill("gitlab.example.test:443");
  const compactionTimeout = parameters.getByRole("textbox", { name: "上下文压缩超时", exact: true });
  assert.equal(await compactionTimeout.inputValue(), "180");
  await compactionTimeout.fill("90");
  const submitParameters = async () => {
    const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/api/config/parameters"));
    await saveParameters.click();
    const response = await saved;
    assert.equal(response.status(), 200);
    return response.json();
  };
  const restrictedNetwork = await submitParameters();
  assert.equal(restrictedNetwork.values.modelCompactionTimeoutMs, 90_000);
  assert.equal(restrictedNetwork.values.networkMode, "allowlist");
  assert.deepEqual(restrictedNetwork.values.networkAllowedDomains, ["gitlab.example.test:443"]);
  await networkMode.getByRole("radio", { name: "开放网络" }).click();
  assert.equal(await allowedDomains.count(), 0);
  const openNetwork = await submitParameters();
  assert.equal(openNetwork.values.modelCompactionTimeoutMs, 90_000);
  assert.equal(openNetwork.values.networkMode, "open");
  assert.deepEqual(openNetwork.values.networkAllowedDomains, ["gitlab.example.test:443"]);

  await settingsTabs.getByRole("tab", { name: "服务", exact: true }).click();
  const servicesPanel = page.getByRole("tabpanel", { name: "服务", exact: true });
  const serviceTabsList = page.getByRole("tablist", { name: "服务列表" });
  const descriptionTab = serviceTabsList.getByRole("tab", { name: "description-scroll", exact: true });
  const serviceDetail = servicesPanel.getByRole("region", { name: "服务描述", exact: true });
  const branchTable = servicesPanel.getByRole("region", { name: "仓库与环境分支" });
  const detailPane = servicesPanel.locator(".service-detail-pane");
  const lastParagraph = serviceDetail.locator("p").last();
  for (const viewport of [{ width: 1280, height: 800 }, settingsViewport]) {
    await page.setViewportSize(viewport);
    await descriptionTab.click();
    await lastParagraph.waitFor();
    await assertPanelFixed(servicesPanel);
    await assertSubtleScrollbar(branchTable);
    assert.ok(await branchTable.evaluate((node) => node.scrollHeight === node.clientHeight));
    const listPosition = await serviceTabsList.boundingBox();
    await detailPane.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await page.waitForFunction((node) => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1, await detailPane.elementHandle());
    assert.deepEqual(await serviceTabsList.boundingBox(), listPosition);
    const paneBounds = await detailPane.boundingBox();
    const paragraphBounds = await lastParagraph.boundingBox();
    assert.ok(paragraphBounds.y >= paneBounds.y && paragraphBounds.y + paragraphBounds.height <= paneBounds.y + paneBounds.height + 1, JSON.stringify({ viewport, paneBounds, paragraphBounds }));
    await serviceTabsList.getByRole("tab", { name: "grouped", exact: true }).click();
    await page.waitForFunction((node) => node.scrollTop === 0, await detailPane.elementHandle());
    await branchTable.press("End");
    await page.waitForFunction((node) => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1, await branchTable.elementHandle());
    await assertPanelFixed(servicesPanel);
  }
  for (let index = 1; index <= 6; index += 1) await createIssue(app, "browser", "dev", `Home scroll fixture ${index}`);
  engine.running.clear();
  const homeViewports = [
    { width: 1280, height: 800 },
    { width: 1220, height: 540 },
    { width: 568, height: 320 },
    { width: 390, height: 570 },
  ];
  await page.getByRole("radio", { name: "首页", exact: true }).click();
  const home = page.getByRole("main", { name: "首页", exact: true });
  const activity = home.getByRole("list", { name: "未解决工单列表" });
  const summary = home.getByRole("region", { name: "当前运营状态" });
  const attention = home.getByRole("region", { name: "未解决工单" });
  const statistics = home.getByRole("region", { name: "统计", exact: true });
  const storage = home.getByRole("region", { name: "工作区存储" });
  await home.getByText("Home scroll fixture 1", { exact: true }).waitFor();
  for (const viewport of homeViewports) {
    await page.setViewportSize(viewport);
    const box = await home.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, `Home bounds ${box.x}+${box.width} exceed viewport ${viewport.width}`);
    // Nothing scrolls sideways; a short screen scrolls the home page itself, never the window.
    assert.ok(await home.evaluate((node) => node.scrollWidth <= node.clientWidth));
    const [summaryBox, attentionBox, statisticsBox] = await Promise.all([summary, attention, statistics].map((part) => part.boundingBox()));
    const layout = JSON.stringify({ viewport, summaryBox, attentionBox, statisticsBox });
    assert.ok(summaryBox.y + summaryBox.height <= attentionBox.y, layout);
    // Wide screens put the statistics beside the unresolved Issues; narrow ones stack them.
    if (viewport.width > 960) assert.ok(attentionBox.x + attentionBox.width <= statisticsBox.x && Math.abs(attentionBox.y - statisticsBox.y) < 1, layout);
    else assert.ok(attentionBox.y + attentionBox.height <= statisticsBox.y, layout);
    // The unresolved list scrolls inside its card instead of growing the page.
    assert.ok(await activity.evaluate((node) => node.clientHeight > 0 && node.scrollHeight > node.clientHeight), layout);
    await activity.press("End");
    await page.waitForFunction((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1, await activity.elementHandle());
    await activity.evaluate((node) => node.scrollTo(0, 0));
    await storage.getByText("共享 Git 占用", { exact: true }).scrollIntoViewIfNeeded();
    // The bootstrap user is an administrator, so the home page includes workspace storage.
    assert.ok(await storage.getByRole("button", { name: "重新采样" }).isVisible());
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `home-${viewport.width}x${viewport.height}.png`) });
    await home.evaluate((node) => node.scrollTo(0, 0));
  }
  // The period is a choice on the statistics card, not a separate page.
  const statisticsPeriod = statistics.getByRole("radiogroup", { name: "统计周期" });
  await statisticsPeriod.getByRole("radio", { name: "7 天" }).click();
  assert.equal(await statisticsPeriod.getByRole("radio", { name: "7 天" }).getAttribute("aria-checked"), "true");
  await statisticsPeriod.getByRole("radio", { name: "30 天" }).click();
  // One real SSE lifecycle updates the conversation, queue and details; navigation shares the list.
  const synchronization = openDatabase(databaseFile);
  try {
    await synchronization.db.update(issues).set({ assigneeSubject: issuePilotConfig.bootstrapUser.subject, status: "pending", resolvedAt: null }).where(eq(issues.id, issue.id));
    app.issueSummariesChanged();
    const [related] = await synchronization.db.select().from(issues).where(eq(issues.title, "Home scroll fixture 1"));
    await synchronization.db.update(issues).set({ assigneeSubject: issuePilotConfig.bootstrapUser.subject, status: "pending", resolvedAt: null }).where(eq(issues.id, related.id));
    app.issueSummariesChanged();
    await synchronization.db.insert(issueRelations).values({ issueId: issue.id, relatedIssueId: related.id });
    app.issueSummariesChanged();
    await page.setViewportSize({ width: 1680, height: 1050 });
    await page.goto(`${origin}/?issue=${issue.key}`);
    await page.getByRole("button", { name: "编辑工单", exact: true }).waitFor();
    await readyTerminal(page);
    engine.running.add(issue.id);
    publish({ type: "issue_run_state", state: "running" });
    await page.getByTitle("停止当前处理并取消后续排队，保留未发送草稿", { exact: true }).waitFor();
    // An active Issue cannot be edited; the header shows the execution state instead.
    await page.waitForFunction((button) => button.disabled, await page.getByRole("button", { name: "编辑工单", exact: true }).elementHandle());
    const edit = page.getByRole("dialog", { name: "编辑工单", exact: true });
    publish({ type: "issue_status", status: "complete" });
    // Business completion still leaves cleanup activity in the authoritative execution state.
    await page.getByTitle("停止当前处理并取消后续排队，保留未发送草稿", { exact: true }).waitFor();
    const synchronizedTitle = "Synchronized browser Issue";
    await synchronization.db.update(issues).set({ title: synchronizedTitle, updatedAt: new Date() }).where(eq(issues.id, issue.id));
    app.issueSummariesChanged();
    engine.running.delete(issue.id);
    publish({ type: "issue_run_state", state: "idle" });
    await page.getByTitle("停止当前处理并取消后续排队，保留未发送草稿", { exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: synchronizedTitle, exact: true }).waitFor();
    await page.getByLabel("工单队列", { exact: true }).getByText(synchronizedTitle, { exact: true }).waitFor();
    await page.getByRole("button", { name: "编辑工单", exact: true }).click();
    // No bound conversation in this fixture yet. Saving metadata stays available, resetting does not.
    assert.equal(await edit.getByRole("button", { name: "重置", exact: true }).isDisabled(), true);
    assert.equal(await edit.getByRole("button", { name: "保存", exact: true }).isEnabled(), true);
    await edit.getByRole("button", { name: "取消", exact: true }).click();
    const externallyEditedDescription = "Description changed without an updated timestamp";
    await synchronization.db.update(issues).set({ description: externallyEditedDescription }).where(eq(issues.id, issue.id));
    app.issueSummariesChanged();
    await page.getByText(externallyEditedDescription, { exact: true }).waitFor();
    await page.getByRole("radio", { name: "首页", exact: true }).click();
    await page.getByRole("list", { name: "未解决工单列表", exact: true }).getByText(synchronizedTitle, { exact: true }).waitFor();
    await synchronization.db.update(issues).set({ description: "Description changed while viewing the homepage", updatedAt: new Date() }).where(eq(issues.id, issue.id));
    app.issueSummariesChanged();
    await page.getByRole("radio", { name: "工单", exact: true }).click();
    await page.getByText("Description changed while viewing the homepage", { exact: true }).waitFor();
    // Changing only the related Issue must invalidate the embedded card, even with an open editor.
    const queue = page.getByLabel("工单队列", { exact: true });
    await queue.getByText(related.title, { exact: true }).click();
    await page.getByRole("heading", { name: related.title, exact: true }).waitFor();
    await queue.getByText(synchronizedTitle, { exact: true }).click();
    await page.getByRole("heading", { name: synchronizedTitle, exact: true }).waitFor();
    await page.getByLabel("按状态筛选", { exact: true }).click();
    await page.getByRole("option", { name: "未解决", exact: true }).click();
    await typeDraft(page, "Preserve this linked-view draft");
    await page.getByRole("button", { name: "编辑工单", exact: true }).click();
    await edit.getByLabel("编辑工单标题", { exact: true }).fill("Unsaved linked-view title");
    const dialogs = [];
    const dismissNavigation = async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    };
    page.on("dialog", dismissNavigation);
    await synchronization.db.update(issues).set({ title: "Related renamed externally", status: "resolved", resolvedAt: new Date(), updatedAt: new Date() }).where(eq(issues.id, related.id));
    app.issueSummariesChanged();
    const card = page.getByRole("link", { name: `打开关联工单 ${related.key}`, exact: true });
    await page.waitForFunction((key) => document.querySelector(`[aria-label="打开关联工单 ${key}"]`)?.title === "Related renamed externally", related.key);
    await card.getByText("已解决", { exact: true }).waitFor();
    assert.equal(await edit.getByLabel("编辑工单标题", { exact: true }).inputValue(), "Unsaved linked-view title");
    // The current Issue can leave the filter without background navigation or a discard prompt.
    await synchronization.db.update(issues).set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() }).where(eq(issues.id, issue.id));
    app.issueSummariesChanged();
    await queue.getByText(synchronizedTitle, { exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: synchronizedTitle, exact: true }).waitFor();
    assert.equal(await edit.getByLabel("编辑工单标题", { exact: true }).inputValue(), "Unsaved linked-view title");
    await waitForDraft(page, "Preserve this linked-view draft");
    assert.deepEqual(dialogs, []);
    page.off("dialog", dismissNavigation);
    page.once("dialog", (dialog) => dialog.accept());
    await edit.getByRole("button", { name: "取消", exact: true }).click();
  } finally {
    synchronization.close();
  }
  // Queue scopes filter by the current identity; opening another person's Issue widens the scope, never the identity.
  const foreignIssue = await createIssue(app, "browser", "dev", "Foreign cc browser Issue");
  const failedIssue = await createIssue(app, "browser", "dev", "Failed round browser Issue");
  const scopeDatabase = openDatabase(databaseFile);
  try {
    const [foreign] = await scopeDatabase.db.select().from(issues).where(eq(issues.key, foreignIssue.id));
    await scopeDatabase.db.update(issues).set({ reporterSubject: "member-00@example.test", assigneeSubject: "member-01@example.test" }).where(eq(issues.id, foreign.id));
    app.issueSummariesChanged();
    await scopeDatabase.db.insert(issueCcRecipients).values({ issueId: foreign.id, subject: issuePilotConfig.bootstrapUser.subject });
    app.issueSummariesChanged();
    const [failed] = await scopeDatabase.db.select().from(issues).where(eq(issues.key, failedIssue.id));
    await scopeDatabase.db.update(issues).set({ assigneeSubject: issuePilotConfig.bootstrapUser.subject }).where(eq(issues.id, failed.id));
    app.issueSummariesChanged();
    await scopeDatabase.db.update(issueWorkspaces).set({ status: "failed", lastError: "model_api_key_not_configured" }).where(eq(issueWorkspaces.issueId, failed.id));
    app.issueSummariesChanged();
  } finally {
    scopeDatabase.close();
  }
  engine.running.clear();
  const identity = page.getByRole("button", { name: "账户与外观", exact: true });
  const scopeSelect = page.getByRole("combobox", { name: "按范围筛选", exact: true });
  const scopeQueue = page.getByLabel("工单队列", { exact: true });
  await page.setViewportSize({ width: 1680, height: 1050 });
  await page.goto(`${origin}/?issue=${failedIssue.id}`);
  await page.getByRole("heading", { name: "Failed round browser Issue", exact: true }).waitFor();
  const identityText = await identity.getAttribute("title");
  assert.match(identityText, new RegExp(issuePilotConfig.bootstrapUser.email.replace(/[.]/g, "\\.")));
  assert.equal(await scopeSelect.innerText(), "分配给我");
  const failedRow = scopeQueue.locator(".queue-item", { hasText: "Failed round browser Issue" });
  await failedRow.getByText("执行失败", { exact: true }).waitFor();
  await page.locator(".issue-header").getByText("执行失败", { exact: true }).waitFor();
  await page.getByRole("alert").getByText("尚未配置模型 API Key，请在用户配置中设置个人或共享 API Key 后重试。", { exact: true }).waitFor();
  assert.equal(await scopeQueue.getByText("Foreign cc browser Issue", { exact: true }).count(), 0);
  for (const width of [1680, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const failedHeader = await page.locator(".issue-header").boundingBox();
    assert.ok(failedHeader.x >= 0 && failedHeader.x + failedHeader.width <= width + 0.5, `Failed Issue header exceeds ${width}px`);
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.locator(".issue-header").screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `failed-header-${width}.png`) });
  }
  await page.setViewportSize({ width: 1680, height: 1050 });
  for (const [label, visible] of [
    ["我报告的", false],
    ["抄送我的", true],
    ["全部", true],
    ["分配给我", false],
  ]) {
    await scopeSelect.click();
    await page.getByRole("option", { name: label, exact: true }).click();
    assert.equal(await scopeSelect.innerText(), label);
    if (visible) await scopeQueue.getByText("Foreign cc browser Issue", { exact: true }).waitFor();
    else await scopeQueue.getByText("Foreign cc browser Issue", { exact: true }).waitFor({ state: "hidden" });
  }
  await page.getByRole("radio", { name: "首页", exact: true }).click();
  await page.getByRole("list", { name: "未解决工单列表", exact: true }).getByText("Foreign cc browser Issue", { exact: true }).click();
  await page.getByRole("heading", { name: "Foreign cc browser Issue", exact: true }).waitFor();
  await scopeQueue.getByText("Foreign cc browser Issue", { exact: true }).waitFor();
  assert.equal(await scopeSelect.innerText(), "抄送我的");
  assert.equal(await identity.getAttribute("title"), identityText);
  // At 390px the account trigger collapses to its avatar; its accessible name and tooltip still identify the user.
  const { name: bootstrapName, email: bootstrapEmail } = issuePilotConfig.bootstrapUser;
  const assertCompactIdentity = async () => {
    const avatar = identity.locator(".account-avatar");
    assert.equal(await avatar.isVisible(), true);
    assert.equal(await avatar.textContent(), bootstrapName.slice(0, 1));
    assert.equal(await identity.getAttribute("title"), `${bootstrapName} · ${bootstrapEmail}`);
    const box = await identity.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 + 0.5, `Account trigger clipped: ${JSON.stringify(box)}`);
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await assertCompactIdentity();
  await page.getByRole("radio", { name: "首页", exact: true }).click();
  await page.getByRole("list", { name: "未解决工单列表", exact: true }).getByText("Foreign cc browser Issue", { exact: true }).click();
  await page.getByRole("heading", { name: "Foreign cc browser Issue", exact: true }).waitFor();
  await assertCompactIdentity();
  await identity.focus();
  await page.keyboard.press("Enter");
  const identityOptions = page.getByRole("radiogroup", { name: "当前用户", exact: true });
  await identityOptions.waitFor();
  assert.equal(await identityOptions.getByRole("radio", { checked: true }).count(), 1);
  assert.match(await identityOptions.getByRole("radio", { checked: true }).innerText(), new RegExp(bootstrapName));
  const optionsBox = await page.locator(".account-panel").boundingBox();
  assert.ok(optionsBox.x >= 0 && optionsBox.x + optionsBox.width <= 390 + 0.5, `Account panel exceeds 390px: ${JSON.stringify(optionsBox)}`);
  if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, "identity-390.png") });
  const phone = page.viewportSize();
  for (const viewport of [{ width: 320, height: 568 }, phone]) {
    await page.setViewportSize(viewport);
    await page.waitForFunction(() => {
      const panel = document.querySelector(".account-panel");
      const bounds = panel.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth + 0.5 && bounds.bottom <= innerHeight + 0.5;
    });
    assert.ok(
      await page
        .locator(".account-panel")
        .evaluate(
          (panel) =>
            panel.scrollWidth <= panel.clientWidth &&
            Array.from(panel.querySelectorAll(".account-brands button")).every((button) => button.scrollWidth <= button.clientWidth && button.clientHeight >= 36),
        ),
    );
  }
  await chooseAppearance("GitHub");
  await page.reload();
  await identity.waitFor();
  assert.equal(await page.locator("html").getAttribute("data-brand"), "github");
  await identity.click();
  // Appearance is a browser preference on <html>: it applies at once and is restored before the first paint.
  const schemes = page.getByRole("radiogroup", { name: "颜色主题", exact: true });
  await schemes.getByRole("radio", { name: "深色", exact: true }).click();
  await page.getByRole("radiogroup", { name: "品牌色", exact: true }).getByRole("radio", { name: "拿铁暮紫", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.colorScheme, document.documentElement.dataset.brand]), ["dark", "catppuccin"]);
  const darkCanvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.reload();
  await page.getByRole("heading", { name: "Foreign cc browser Issue", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.colorScheme, document.documentElement.dataset.brand]), ["dark", "catppuccin"]);
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), darkCanvas);
  if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, "dark-catppuccin-390.png") });
  await identity.click();
  await schemes.getByRole("radio", { name: "跟随系统", exact: true }).click();
  await page.getByRole("radiogroup", { name: "品牌色", exact: true }).getByRole("radio", { name: "松烟护眼绿", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.colorScheme, document.documentElement.dataset.brand]), ["system", "everforest"]);
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), darkCanvas);
  await page.keyboard.press("Escape");
  await identityOptions.waitFor({ state: "hidden" });
  await assertCompactIdentity();
  await page.setViewportSize({ width: 1680, height: 1050 });
  // Workspace preparation and an active Agent round take precedence over the business status in the queue and header.
  const preparingIssue = await createIssue(app, "browser", "dev", "Preparing browser Issue");
  const preparingDatabase = openDatabase(databaseFile);
  let preparing;
  try {
    [preparing] = await preparingDatabase.db.select().from(issues).where(eq(issues.key, preparingIssue.id));
    await preparingDatabase.db.update(issues).set({ assigneeSubject: issuePilotConfig.bootstrapUser.subject }).where(eq(issues.id, preparing.id));
    app.issueSummariesChanged();
    await preparingDatabase.db.update(issueWorkspaces).set({ status: "preparing", lastError: null }).where(eq(issueWorkspaces.issueId, preparing.id));
    app.issueSummariesChanged();
  } finally {
    preparingDatabase.close();
  }
  engine.running.clear();
  await page.goto(`${origin}/?issue=${preparingIssue.id}`);
  await page.getByRole("heading", { name: "Preparing browser Issue", exact: true }).waitFor();
  const preparingRow = scopeQueue.locator(".queue-item", { hasText: "Preparing browser Issue" });
  const preparingHeader = page.locator(".issue-header");
  const assertExecutionLabel = async (label, others) => {
    await preparingRow.getByText(label, { exact: true }).waitFor();
    await preparingHeader.getByText(label, { exact: true }).waitFor();
    for (const other of others) {
      assert.equal(await preparingRow.getByText(other, { exact: true }).count(), 0, `queue row still shows ${other}`);
      assert.equal(await preparingHeader.getByText(other, { exact: true }).count(), 0, `header still shows ${other}`);
    }
  };
  await assertExecutionLabel("环境准备中", ["执行中", "待处理"]);
  const captureExecution = async (name) => {
    if (!process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) return;
    for (const width of [1680, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const box = await preparingHeader.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `${name} header exceeds ${width}px`);
      await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `${name}-${width}.png`) });
    }
    await page.setViewportSize({ width: 1680, height: 1050 });
  };
  await captureExecution("preparing");
  const readyDatabase = openDatabase(databaseFile);
  try {
    await readyDatabase.db.update(issueWorkspaces).set({ status: "ready", runtimeReady: true }).where(eq(issueWorkspaces.issueId, preparing.id));
    app.issueSummariesChanged();
  } finally {
    readyDatabase.close();
  }
  await readyTerminal(page);
  const publishPreparing = (event) => events.publish({ id: randomUUID(), issueId: preparing.id, createdAt: new Date().toISOString(), event });
  engine.running.add(preparing.id);
  publishPreparing({ type: "issue_run_state", state: "running" });
  await assertExecutionLabel("执行中", ["环境准备中", "待处理"]);
  await captureExecution("running");
  engine.running.delete(preparing.id);
  publishPreparing({ type: "issue_run_state", state: "idle" });
  await assertExecutionLabel("待处理", ["环境准备中", "执行中"]);
  // Resolved Issues offer no editing; with only its current session the header offers no 历史会话 either.
  const sessionCheck = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/issues/${issue.key}/sessions`);
  await page.goto(`${origin}/?issue=${issue.key}`);
  const resolvedHeader = page.locator(".issue-header");
  await resolvedHeader.getByText("已解决", { exact: true }).waitFor();
  assert.equal(await resolvedHeader.getByRole("button", { name: "编辑工单", exact: true }).count(), 0);
  assert.ok((await (await sessionCheck).json()).every((session) => session.current));
  assert.equal(await resolvedHeader.getByRole("button", { name: "历史会话", exact: true }).count(), 0);
  const historyDialog = page.getByRole("dialog", { name: "历史会话", exact: true });
  for (const width of [1680, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const headerBox = await resolvedHeader.boundingBox();
    assert.ok(headerBox.x >= 0 && headerBox.x + headerBox.width <= width + 0.5, `Issue header ${headerBox.x}+${headerBox.width} exceeds ${width}px`);
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
      await mkdir(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, { recursive: true });
      await resolvedHeader.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `issue-header-${width}.png`) });
      await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `issue-page-${width}.png`) });
    }
  }
  await page.setViewportSize({ width: 1680, height: 1050 });
  for (const width of [1680, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const filters = scopeQueue.locator(".queue-filter");
    if (await filters.isVisible()) {
      const box = await filters.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `Queue filters ${box.x}+${box.width} exceed ${width}px`);
    }
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
      await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `queue-page-${width}.png`) });
      if (await filters.isVisible()) await filters.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `queue-filters-${width}.png`) });
    }
  }
  await page.setViewportSize({ width: 1680, height: 1050 });
  // Real JSONL + HTTP reads + live SSE, then a fresh replay. No cloud query or result-file fixture.
  const evidenceIssue = await createIssue(app, "browser", "dev", "Stored query evidence");
  const evidenceId = engine.enqueued.at(-1);
  const evidenceRoot = issueRoot(root, evidenceIssue.id);
  const evidenceSession = await createPrivateSessionManager(evidenceRoot, evidenceRoot);
  const evidenceDatabase = openDatabase(databaseFile);
  try {
    await evidenceDatabase.db.insert(agentSessions).values({ issueId: evidenceId, sessionFile: evidenceSession.getSessionFile() });
  } finally {
    evidenceDatabase.close();
  }
  engine.running.clear();
  await page.goto(`${origin}/?issue=${evidenceIssue.id}`);
  // Wait for the stream snapshot before publishing a live child result.
  await openRecord(page);
  const completeRows = Array.from({ length: 70 }, (_, id) => ({ id, message: `complete row ${id} ${"evidence ".repeat(90)}` }));
  const completeText = JSON.stringify({ query: { ...queryMetadata, returnedRows: completeRows.length }, records: completeRows });
  const nestedQuery = persistNestedQuery(evidenceSession, {
    type: "tool_execution_end",
    toolName: "service_query",
    toolCallId: "script/1",
    parentToolCallId: "script",
    isError: false,
    result: { content: [{ type: "text", text: completeText }], details: { provider: "aliyun-sls-cli", environment: "test", service: "browser" } },
  });
  events.publish({ id: randomUUID(), issueId: evidenceId, createdAt: new Date().toISOString(), event: nestedQuery });
  const savedCard = page.locator("details.agent-tool", { has: page.getByLabel("工具 SLS test/browser", { exact: true }) });
  const fullReads = [];
  page.on("request", (request) => {
    if (request.url().includes("/query-results/")) fullReads.push(request.url());
  });
  await savedCard.waitFor();
  // Without its script's row on the page, a saved nested query stands alone as one row.
  assert.equal(await savedCard.count(), 1);
  assert.equal(fullReads.length, 0);
  // The stream carries the saved result's reference; expanding the card reads the text once.
  await savedCard.locator("summary").click();
  await savedCard.getByRole("table").waitFor();
  assert.equal(await savedCard.locator("tbody tr").count(), 50);
  await savedCard.getByRole("button", { name: "下一页", exact: true }).click();
  await savedCard.getByText("51–70 / 70 条", { exact: true }).waitFor();
  await savedCard.getByRole("radio", { name: "原文", exact: true }).click();
  assert.equal(await savedCard.locator("pre").textContent(), completeText);
  assert.equal(fullReads.length, 1);

  const dmsText = JSON.stringify({ tool: "executeScript", result: { content: [{ type: "text", text: "| id | state |\n| --- | --- |\n| 7 | ready |" }] } });
  const dmsEntry = evidenceSession.appendMessage({
    role: "toolResult",
    toolName: "service_query",
    toolCallId: "dms",
    isError: false,
    timestamp: Date.now(),
    content: [{ type: "text", text: dmsText }],
    details: { provider: "aliyun-dms-mcp", environment: "test", service: "browser", schema: "orders" },
  });
  events.publish({ id: randomUUID(), issueId: evidenceId, createdAt: new Date().toISOString(), event: savedQueryCompletion(evidenceSession.getSessionId(), evidenceSession.getEntry(dmsEntry)) });
  const dmsCard = page.locator("details.agent-tool", { has: page.getByLabel("工具 DMS test/browser", { exact: true }) });
  await dmsCard.locator("summary").click();
  await dmsCard.getByRole("cell", { name: "ready", exact: true }).waitFor();
  assert.equal(fullReads.length, 2);
  await page.reload();
  await openRecord(page);
  await savedCard.locator("summary").click();
  await savedCard.getByRole("table").waitFor();
  assert.equal(await savedCard.locator("tbody tr").count(), 50);
  await dmsCard.locator("summary").click();
  await dmsCard.getByRole("cell", { name: "ready", exact: true }).waitFor();
  assert.equal(fullReads.length, 4);
  await closeRecord(page);

  // Two resets through HTTP leave two read-only historical sessions with real JSONL transcripts.
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const appendRound = (manager, round) => {
    // The transcript shows application-admitted input, not raw Pi user messages.
    manager.appendCustomEntry("issue-pilot-user", { message: `History ${round} question` });
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: `History ${round} answer` }],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      timestamp: Date.now(),
      stopReason: "stop",
      usage: zeroUsage,
    });
  };
  const resetEvidence = async (expectedSessionId) => {
    engine.running.clear();
    const response = await app.inject({
      method: "POST",
      url: `/api/issues/${evidenceIssue.id}/reset-session`,
      headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
      payload: { expectedSessionId },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().sessionId;
  };
  appendRound(evidenceSession, "round one");
  await page.getByRole("button", { name: "编辑工单", exact: true }).click();
  const resetEditor = page.getByRole("dialog", { name: "编辑工单", exact: true });
  await resetEditor.getByLabel("编辑工单标题").fill("Stale reset draft");
  const secondSessionId = await resetEvidence(evidenceSession.getSessionId());
  const historyDatabase = openDatabase(databaseFile);
  try {
    appendRound(await readIssueSessionHistory(historyDatabase.db, root, { id: evidenceId, key: evidenceIssue.id }, secondSessionId), "round two");
  } finally {
    historyDatabase.close();
  }
  // A separate reset replaced this editor's generation without changing metadata. No third generation until explicit reload and a new reset.
  await resetEditor.getByRole("button", { name: "重置", exact: true }).click();
  await resetEditor.getByRole("alert").filter({ hasText: "会话已被重置" }).waitFor();
  assert.equal(await resetEditor.getByLabel("编辑工单标题").inputValue(), "Stale reset draft");
  assert.equal((await app.inject({ url: `/api/issues/${evidenceIssue.id}/sessions` })).json().length, 2);
  await resetEditor.getByRole("button", { name: "重新载入（放弃草稿）" }).click();
  await page.waitForFunction((input) => input.value !== "Stale reset draft", await resetEditor.getByLabel("编辑工单标题").elementHandle());
  await resetEditor.getByRole("button", { name: "重置", exact: true }).click();
  await resetEditor.waitFor({ state: "hidden" });
  const verifyHistory = async (label) => {
    const header = page.locator(".issue-header");
    await header.getByRole("button", { name: "历史会话", exact: true }).click();
    await historyDialog.waitFor();
    const transcriptRegion = historyDialog.getByRole("region", { name: "历史对话", exact: true });
    await transcriptRegion.getByText("History round two answer", { exact: true }).waitFor();
    await transcriptRegion.getByText("History round two question", { exact: true }).waitFor();
    // Read-only: no composer, send, abort or reset controls inside the history dialog.
    assert.equal(await historyDialog.getByRole("textbox").count(), 0);
    for (const name of ["发送消息", "重置", "停止", "中断"]) assert.equal(await historyDialog.getByRole("button", { name }).count(), 0, `${label} history offers ${name}`);
    const sessionSelect = historyDialog.getByRole("combobox", { name: "选择历史会话", exact: true });
    await sessionSelect.click();
    const sessionOptions = page.getByRole("listbox", { name: "选择历史会话", exact: true }).getByRole("option");
    assert.equal(await sessionOptions.count(), 2, `${label} lists both historical sessions`);
    // Newest first; the empty current session is not history. Labels may coincide (same minute and UUIDv7 prefix).
    await sessionOptions.nth(1).click();
    await transcriptRegion.getByText("History round one answer", { exact: true }).waitFor();
    assert.equal(await transcriptRegion.getByText("History round two answer", { exact: true }).count(), 0);
    for (const width of [1680, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const box = await historyDialog.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `${label} history dialog exceeds ${width}px: ${JSON.stringify(box)}`);
      assert.ok(await transcriptRegion.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), `${label} history transcript overflows at ${width}px`);
      if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `history-${label}-${width}.png`) });
    }
    await page.setViewportSize({ width: 1680, height: 1050 });
    await historyDialog.getByRole("button", { name: "关闭", exact: true }).last().click();
    await historyDialog.waitFor({ state: "hidden" });
  };
  await page.goto(`${origin}/?issue=${evidenceIssue.id}`);
  await readyTerminal(page);
  await verifyHistory("open");
  const resolveEvidence = openDatabase(databaseFile);
  try {
    await resolveEvidence.db.update(issues).set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() }).where(eq(issues.id, evidenceId));
    app.issueSummariesChanged();
  } finally {
    resolveEvidence.close();
  }
  await page.reload();
  await page.locator(".issue-header").getByText("已解决", { exact: true }).waitFor();
  await verifyHistory("resolved");

  // Gateway identity: the gateway supplies identity, so the page offers no switcher, forgets a remembered
  // choice and never sends its own subject header. The fixture has its own temporary root and database.
  gatewayRoot = await mkdtemp(path.join(tmpdir(), "issue-pilot-browser-gateway-"));
  gatewayApp = await buildApi({
    stateRoot: gatewayRoot,
    databaseFile: path.join(gatewayRoot, "issues.db"),
    engine: new TestAgentController(),
    events: new AgentEventBus(),
    modelCatalog,
    logger: false,
    webRoot,
    identity: "gateway",
  });
  await createService(gatewayApp, "browser", ["dev"]);
  const gatewayIssue = await createIssue(gatewayApp, "browser", "dev", "Gateway browser Issue");
  const gatewayMember = "gateway-member@example.test";
  const gatewayUser = await gatewayApp.inject({
    method: "POST",
    url: "/api/users",
    headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
    payload: { subject: gatewayMember, name: "Gateway member", email: gatewayMember, role: "product" },
  });
  assert.equal(gatewayUser.statusCode, 201, gatewayUser.body);
  const gatewayOrigin = await gatewayApp.listen({ host: "127.0.0.1", port: 0 });
  const gatewayPage = await browser.newPage({ viewport: { width: 1680, height: 1050 } });
  try {
    // The page's own headers, in order, with a marker when each /api/me response reveals the identity mode.
    const gatewayTraffic = [];
    const gatewayFailures = [];
    gatewayPage.on("pageerror", (error) => gatewayFailures.push(error.message));
    gatewayPage.on("request", (request) => {
      const subject = request.headers()["x-issue-pilot-subject"];
      if (subject !== undefined) gatewayTraffic.push(`${new URL(request.url()).pathname}: ${subject}`);
    });
    gatewayPage.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/me") gatewayTraffic.push("/api/me resolved");
    });
    // Stand in for the trusted gateway, which authenticates the browser and sets the subject itself.
    await gatewayPage.route(`${gatewayOrigin}/api/**`, (route) => route.continue({ headers: { ...route.request().headers(), "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject } }));
    const gatewayIdentity = gatewayPage.getByRole("button", { name: "账户与外观", exact: true });
    const gatewayEmail = gatewayPage.locator(".account-trigger", { has: gatewayPage.locator(".account-name", { hasText: issuePilotConfig.bootstrapUser.name }) });
    await gatewayPage.goto(`${gatewayOrigin}/`);
    await gatewayEmail.waitFor();
    assert.deepEqual(gatewayTraffic, ["/api/me resolved"], "a clean gateway page sends no subject header");
    // A subject remembered from an earlier selectable deployment on the same origin.
    await gatewayPage.evaluate((subject) => localStorage.setItem("issue-pilot.current-user", subject), gatewayMember);
    gatewayTraffic.length = 0;
    await gatewayPage.goto(`${gatewayOrigin}/?issue=${gatewayIssue.id}`);
    await gatewayPage.getByRole("heading", { name: "Gateway browser Issue", exact: true }).waitFor();
    await gatewayEmail.waitFor();
    assert.equal(await gatewayIdentity.getAttribute("title"), `${issuePilotConfig.bootstrapUser.name} · ${issuePilotConfig.bootstrapUser.email}`);
    await gatewayIdentity.click();
    await gatewayPage.locator(".account-panel").getByText(issuePilotConfig.bootstrapUser.email, { exact: true }).waitFor();
    assert.equal(await gatewayPage.getByRole("radiogroup", { name: "当前用户", exact: true }).count(), 0, "gateway mode offers no account switcher");
    await gatewayPage.keyboard.press("Escape");
    assert.equal(await gatewayPage.evaluate(() => localStorage.getItem("issue-pilot.current-user")), null, "gateway mode forgets the remembered subject");
    // Known gap: until the first /api/me response the page cannot know the mode, so its startup reads still carry
    // the stale remembered subject (the gateway overwrites it). Nothing after that response may carry one.
    const firstIdentity = gatewayTraffic.indexOf("/api/me resolved");
    assert.ok(firstIdentity >= 0);
    assert.deepEqual(
      gatewayTraffic.slice(firstIdentity + 1).filter((entry) => entry !== "/api/me resolved"),
      [],
      "no subject header after the gateway mode is known",
    );
    gatewayTraffic.length = 0;
    await gatewayPage.getByRole("radio", { name: "首页", exact: true }).click();
    await gatewayPage.getByRole("radio", { name: "工单", exact: true }).click();
    await gatewayPage.getByRole("heading", { name: "Gateway browser Issue", exact: true }).waitFor();
    await gatewayPage.reload();
    await gatewayPage.getByRole("heading", { name: "Gateway browser Issue", exact: true }).waitFor();
    await gatewayEmail.waitFor();
    assert.deepEqual(
      gatewayTraffic.filter((entry) => entry !== "/api/me resolved"),
      [],
      "after the remembered subject is cleared, gateway pages never send X-Issue-Pilot-Subject",
    );
    for (const width of [1680, 390]) {
      await gatewayPage.setViewportSize({ width, height: 844 });
      const box = await gatewayIdentity.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `Gateway identity exceeds ${width}px: ${JSON.stringify(box)}`);
      const navigation = await gatewayPage.locator(".app-header .header-context").boundingBox();
      assert.ok(navigation.x + navigation.width <= box.x + 0.5, `Gateway identity overlaps navigation at ${width}px: ${JSON.stringify({ navigation, box })}`);
      const radios = await gatewayPage.locator(".app-header .header-context [role=radio]").evaluateAll((items) => items.map((item) => item.scrollWidth <= item.clientWidth + 1));
      assert.ok(radios.every(Boolean), `Navigation labels clipped at ${width}px`);
      assert.equal(await gatewayIdentity.getAttribute("title"), `${issuePilotConfig.bootstrapUser.name} · ${issuePilotConfig.bootstrapUser.email}`);
      if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) await gatewayPage.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, `gateway-${width}.png`) });
    }
    assert.deepEqual(gatewayFailures, []);
  } finally {
    await gatewayPage.close();
  }

  const unexpected = failures.filter((failure) => !failure.startsWith("Failed to load resource: the server responded with a status of 409"));
  assert.deepEqual(unexpected, []);
  const inspection = openDatabase(databaseFile);
  try {
    assert.equal(inspection.client.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(inspection.client.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    inspection.close();
  }
  const revision = (await exec("git", ["rev-parse", "HEAD"])).stdout.trim();
  const sourceDiff = (await exec("git", ["diff", "HEAD", "--", "src", "package.json", "issue-pilot.config.ts"])).stdout;
  console.log(
    JSON.stringify(
      {
        chromium: browser.version(),
        revision,
        sourceDiffSha256: createHash("sha256").update(sourceDiff).digest("hex"),
        viewports: [
          { width: 1680, height: 1050 },
          { width: 1920, height: 1050 },
          { width: 1280, height: 800 },
          { width: 700, height: 800 },
          { width: 520, height: 800 },
          settingsViewport,
          endpointsViewport,
          ...homeViewports,
        ],
        issue: issue.key,
        checks: [
          "a committed creation receipt opens the recorded Issue without resubmitting",
          "Home and End activate and focus the first and last workbench views",
          "Chromium exposes Chinese search-result and attachment counts inside the active modal",
          "real HTTP and SQLite",
          "independent development checkout",
          "search keyboard navigation, focus restoration, IME guards and one POST per explicit search",
          "Select preserves IME Enter, supports keyboard clearing and dismisses only its dropdown inside a native modal",
          "JSON render",
          "find",
          "edit/save",
          "CRLF preservation",
          "clipboard paste",
          "undo/redo",
          "inline and side-by-side diff",
          "read-only diff copy on localhost and HTTP preserves tabs, NBSP, CRLF and the selection",
          "workbench columns remain visible between responsive breakpoints",
          "usage metrics wrap without truncating cost or context on desktop and narrow screens",
          "file switch",
          "conflict preserves disk and draft until confirmed reload",
          "dirty navigation guard",
          "agent draft survives navigation",
          "lazy loading and icons",
          "real SSE",
          "SLS result table mounts lazily, filters/pages locally, preserves raw text and scrolls by keyboard without narrow-screen overflow",
          "query sorting, complete filtered JSON copy and long-field details preserve data; modal fallback copy, Escape and focus work without aborting the Agent",
          "nested native evidence persists in JSONL, reads complete results on demand and survives reload; DMS Markdown tables render live and on replay",
          "Markdown fence and link parsing",
          "cross-paragraph selection",
          "thinking rendered inline without disclosure controls",
          "full-width conversation on a wide viewport",
          "long paragraphs and identifiers wrap without message overflow; wide tables scroll locally at 1280/1680/1920px",
          "300 repositories scroll in a focusable region on desktop and mobile",
          "long repository names and URLs stay on one line with full titles",
          "service labels do not split across lines",
          "service Tabs retain their original rounded rail and white selected pill",
          "service Tabs shrink to content, stay centered and never show a vertical scrollbar",
          "service toolbar stays fixed while long descriptions scroll inside the detail card",
          "Pi terminal sends via Enter on plain HTTP and via the send button at 1280px",
          "1280px editor layout",
          "unfiltered repository GET, local group filtering and manual group assignment",
          "independent personnel list and expanded endpoint tool list scrolling on desktop and narrow screens",
          "fixed endpoint panel with scrollable tools; parameter save action stays visible on narrow screens",
          "network modes save through HTTP and preserve the hidden allowlist in open mode",
          "fixed home layout for wheel, keyboard and programmatic scrolling, with reachable activity and statistics on desktop and mobile",
          "health and database integrity",
          "SSE running/cleanup/idle synchronizes conversation controls and detail actions",
          "metadata refresh updates the queue and homepage without changing business status",
          "an open Issue receives description changes even when its update timestamp stays the same",
          "returning from the homepage reloads the same selected Issue details",
          "related Issue changes update embedded cards while retaining an open editor",
          "background filter exclusion preserves the selected Issue, editor and Agent draft without navigation prompts",
          "queue scopes filter by the current identity; opening another person's Issue from the homepage widens the scope without changing identity",
          "failed rounds show the 执行失败 badge in the queue and header with the unified error text",
          "resolved Issues offer no edit action and, with only their current session, no 历史会话; the header fits desktop and 390px",
          "at 390px the account trigger collapses to an avatar whose name and tooltip identify the current user, unchanged after opening another person's Issue; the account panel lists identities and fits 390px",
          "dark scheme and a brand chosen in the account panel apply to <html> at once and survive a reload; choosing 跟随系统 and 松烟护眼绿 restores the defaults",
          "Workspace preparation and an active round show 环境准备中/执行中 in the queue and header, then return to the business status",
          "two HTTP session resets list two read-only historical transcripts on open and resolved Issues, desktop and 390px",
          "gateway identity hides the switcher, shows the gateway user in the account panel, clears the remembered subject and sends no subject header",
        ],
        resources,
      },
      null,
      2,
    ),
  );
} catch (error) {
  if (page) {
    console.error(await page.locator("body").innerText());
    if (process.env.ISSUE_PILOT_BROWSER_ARTIFACTS) {
      await mkdir(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, { recursive: true });
      await page.screenshot({ path: path.join(process.env.ISSUE_PILOT_BROWSER_ARTIFACTS, "failure.png"), fullPage: true });
    }
  }
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await app?.close();
      await gatewayApp?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
      if (gatewayRoot) await rm(gatewayRoot, { recursive: true, force: true });
    }
  }
}
