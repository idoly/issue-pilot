import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/** The summaries the server sends as each application stream connection's snapshot; the client mock fills it. */
const issueFeed = vi.hoisted(() => ({ summaries: vi.fn<() => Promise<import("../data/client").IssueExecutionItem[]>>() }));
vi.mock("../data/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/client")>();
  const { applicationParameterBounds, applicationParameterDefaults } = await import("../../../configuration/parameters");
  const now = new Date().toISOString();
  const service = { key: "srm", name: "SRM" };
  const issue = (id: string, title: string, status: import("../data/client").IssueStatus, retryable = false): import("../data/client").IssueDetail => ({
    versionName: null,
    parentId: null,
    dependsOn: [],
    contentRevision: 0,
    approval: null,
    id,
    revision: `${id}:1`,
    editVersion: "a".repeat(64),
    title,
    description: `${title}描述`,
    priority: "p1",
    type: "defect_fix",
    status,
    workspaceStatus: retryable ? "failed" : status === "in_progress" ? "running" : "ready",
    agentRunning: status === "in_progress",
    resolvedAt: status === "resolved" ? now : null,
    assignee: id === "ISSUE-20260810-038" ? "刘宜展" : "严欣",
    assigneeSubject: (id === "ISSUE-20260810-038" ? "second-user" : "fixture-user") as string | null,
    reporterSubject: id === "ISSUE-20260810-038" ? "second-user" : "fixture-user",
    ccSubjects: id === "ISSUE-20260810-038" ? ["fixture-user"] : [],
    service,
    createdAt: now,
    updatedAt: now,
    repositories: [{ name: "srm", url: "git@example.com:team/srm.git", baseBranch: "prod", workingBranch: "hotfix-issue" as string | null }],
    attachments: [{ id: "attachment-1", fileName: "existing.csv", storedFileName: "attachment-1.csv", mediaType: "text/csv", size: 2048, sha256: "a".repeat(64), createdAt: now }],
    collaboratingServices: [],
    relatedIssues: [],
    scopeTransitions: [],
    ccRecipients: [],
    reporter: { subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer" },
    environmentKey: "test",
    workingDirectory: "/fixture/workspaces/issue",
    workspace: { status: retryable ? "failed" : "ready", sourceAvailable: true, runtimeReady: !retryable, lastError: null, retryable },
  });
  const issues = [
    issue("ISSUE-20260810-042", "结算页提交后订单状态未刷新", "in_progress"),
    issue("ISSUE-20260810-041", "客户导出的 CSV 缺少时区信息", "pending"),
    issue("ISSUE-20260810-038", "批量审批偶发超时", "open", true),
  ];
  issues[1]!.type = "smart_analysis";
  issues[1]!.environmentKey = "prod";
  issues[1]!.service = { key: "orders", name: "Orders" };
  issues[1]!.repositories[0]!.workingBranch = null;
  issueFeed.summaries.mockImplementation(async () => structuredClone(issues));
  const managedUsers: Omit<import("../data/client").ManagedUser, "revision">[] = [
    { subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer", active: true, createdAt: now, updatedAt: now },
    { subject: "second-user", name: "刘宜展", email: "lyz@example.test", role: "developer", active: true, createdAt: now, updatedAt: now },
  ];
  const configuration: import("../data/client").Config = {
    agent: { provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "medium", codemode: "on", runtime: {}, apiKey: "", apiKeyConfigured: false, revision: 0 },
    agentModels: [{ provider: "enterprise-ai", id: "engineering-model", thinkingLevels: ["low", "medium", "high"] }],
    environments: [
      { key: "test", name: "测试" },
      { key: "prod", name: "正式" },
    ],
    services: [
      {
        revision: 0,
        key: "srm",
        name: "SRM",
        description: "供应商关系管理服务。",
        context: "供应商关系管理服务。\n\n### 测试环境\n\n代码基准分支：develop\n\nSLS（sls）：srm-test",
        deployments: [
          {
            environmentKey: "test",
            repositoryBranches: [{ repositoryId: "srm-repository", repositoryAlias: "srm", baseBranch: "develop" }],
            capabilities: ["sls"],
            sls: { region: "cn-test", project: "srm-test", logstores: ["srm"] },
          },
        ],
        repositories: [{ id: "srm-repository", alias: "srm", url: "git@example.com:team/srm.git" }],
      },
      {
        revision: 0,
        key: "orders",
        name: "Orders",
        description: "订单服务。",
        deployments: [
          { environmentKey: "prod", repositoryBranches: [{ repositoryId: "orders-repository", repositoryAlias: "orders", baseBranch: "main" }], capabilities: [] },
          { environmentKey: "dev", repositoryBranches: [{ repositoryId: "orders-repository", repositoryAlias: "orders", baseBranch: "develop" }], capabilities: [] },
        ],
        repositories: [{ id: "orders-repository", alias: "orders", url: "git@example.com:team/orders.git" }],
      },
    ],
  };
  return {
    ...actual,
    loadManagedUsers: vi.fn<typeof import("../data/client").loadManagedUsers>(async () => structuredClone(managedUsers.map((user) => ({ ...user, revision: 0 })))),
    loadUsers: vi.fn<typeof import("../data/client").loadUsers>(async () =>
      structuredClone(managedUsers.filter((user) => user.active).map(({ subject, name, email, role }) => ({ subject, name, email, role }))),
    ),
    loadCurrentUser: vi.fn<typeof import("../data/client").loadCurrentUser>(async () => ({
      subject: "fixture-user",
      name: "严欣",
      email: "owner@example.test",
      role: "developer",
      identityLocked: false,
    })),
    loadSharedDmsCredentials: vi.fn<typeof import("../data/client").loadSharedDmsCredentials>(async () => ({ configured: true, revision: 0, url: "https://dms.example.test/sse", authorization: "" })),
    loadSharedSlsCredentials: vi.fn<typeof import("../data/client").loadSharedSlsCredentials>(async () => ({ configured: true, revision: 0, accessKeyId: "", accessKeySecret: "" })),
    loadPersonalCredentials: vi.fn<typeof import("../data/client").loadPersonalCredentials>(async () => ({
      revision: 0,
      model: null,
      gitSshConfigured: false,
      gitPrivateKey: "",
      productionDmsConfigured: false,
      productionDmsUrl: "",
      productionDmsAuthorization: "",
      productionSlsConfigured: false,
      productionSlsAccessKeyId: "",
      productionSlsAccessKeySecret: "",
    })),
    loadCatalog: vi.fn<typeof import("../data/client").loadCatalog>(async () => ({
      environments: structuredClone(configuration.environments),
      services: configuration.services.map(({ key, name, deployments }) => ({ key, name, deployments: deployments.map(({ environmentKey }) => ({ environmentKey })) })),
    })),
    loadApplicationParameters: vi.fn<typeof import("../data/client").loadApplicationParameters>(async () => ({
      revision: 0,
      overrides: {},
      values: applicationParameterDefaults,
      defaults: applicationParameterDefaults,
      bounds: applicationParameterBounds,
      issueSearch: { enabled: false, accountId: "", apiToken: "", tokenConfigured: false, revision: 0 },
    })),
    updateApplicationParameters: vi.fn<typeof actual.updateApplicationParameters>(),
    searchIssues: vi.fn<typeof actual.searchIssues>(),
    loadDingtalkSource: vi.fn<typeof actual.loadDingtalkSource>(async () => ({
      user: { subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer" },
      url: "",
      connection: { available: true, name: "dingtalk" },
    })),
    importDingtalkRecords: vi.fn<typeof actual.importDingtalkRecords>(),
    loadPersonalMcpConnections: vi.fn<typeof actual.loadPersonalMcpConnections>(async () => []),
    loadServiceMcpConnections: vi.fn<typeof actual.loadServiceMcpConnections>(async () => []),
    loadApplicationEndpoints: vi.fn<typeof import("../data/client").loadApplicationEndpoints>(async () => ({
      endpoints: [
        {
          name: "Issue Pilot MCP",
          path: "/mcp",
          transport: "Streamable HTTP",
          readOnly: true,
          tools: [
            {
              name: "issue_get",
              description: "Read Issue details",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { key: { type: "string", description: "Issue key" } }, required: ["key"] },
            },
          ],
        },
      ],
    })),
    loadRepositories: vi.fn<typeof import("../data/client").loadRepositories>(async () => [
      ...configuration.services.flatMap((service) =>
        service.repositories.map((repository) => ({
          id: repository.id,
          revision: 0,
          name: repository.alias,
          url: repository.url,
          group: "other",
          createdAt: now,
          updatedAt: now,
          services: [{ key: service.key, name: service.name }],
        })),
      ),
      { id: "updated-repository", revision: 0, name: "Updated repository", url: "git@example.test:team/updated.git", group: "other", createdAt: now, updatedAt: now, services: [] },
    ]),
    loadServiceConfigurationDescription: vi.fn<typeof import("../data/client").loadServiceConfigurationDescription>(async (key: string) => ({
      context: configuration.services.find((service) => service.key === key)?.context ?? configuration.services.find((service) => service.key === key)?.description ?? "",
    })),
    loadConfig: vi.fn<typeof import("../data/client").loadConfig>(async () => structuredClone(configuration)),
    createIssue: vi.fn<typeof import("../data/client").createIssue>(
      async (input: {
        title: string;
        description: string;
        priority: import("../data/client").IssuePriority;
        workMode: string;
        serviceKey: string;
        assigneeSubject: string | null;
        ccSubjects: string[];
        relatedIssueKeys?: string[];
      }) => {
        const created = issue("ISSUE-20260810-043", input.title, "open");
        created.description = input.description;
        created.priority = input.priority;
        created.type = "smart_analysis";
        created.environmentKey = "prod";
        created.service = configuration.services.find((candidate) => candidate.key === input.serviceKey) ?? created.service;
        created.assigneeSubject = input.assigneeSubject;
        issues.unshift(created);
        return structuredClone(created);
      },
    ),
    listIssuePins: vi.fn<typeof import("../data/client").listIssuePins>(async (_signal?: AbortSignal) => [] as string[]),
    setIssuePinned: vi.fn<typeof import("../data/client").setIssuePinned>(async (_id: string, _pinned: boolean) => undefined),
    updateIssue: vi.fn<typeof import("../data/client").updateIssue>(async (key: string) => structuredClone(issues.find((issue) => issue.id === key)!)),
    resolveDmsScope: vi.fn<typeof import("../data/client").resolveDmsScope>(async (input: { schemaName: string }) => ({
      instanceId: input.schemaName === "mdm" ? "instance-2" : "instance-1",
      instanceHost: `${input.schemaName}.db.example.test`,
      instancePort: "3306",
      databaseId: input.schemaName === "mdm" ? "456" : "123",
    })),
    loadWorkspaceStats: vi.fn<typeof import("../data/client").loadWorkspaceStats>(async (_signal?: AbortSignal) => ({
      sampling: false,
      error: null,
      snapshot: {
        sampledAt: now,
        totalBytes: 4 * 1024 ** 3 + 2048,
        sharedGitBytes: 1024 ** 3,
        policy: { retentionHours: 168, highWaterBytes: 20 * 1024 ** 3, targetBytes: 16 * 1024 ** 3, maintenanceIntervalMinutes: 15 },
        workspaces: [
          { issueKey: "ISSUE-20260810-041", issueStatus: "pending", workspaceStatus: "ready", resolvedAt: null, bytes: 4 * 1024 ** 3, releasable: true, blockedReason: null },
          { issueKey: "ISSUE-20260810-090", issueStatus: "resolved", workspaceStatus: "failed", resolvedAt: now, bytes: 1024, releasable: false, blockedReason: "workspace_repository_missing" },
          {
            issueKey: "ISSUE-20260810-091",
            issueStatus: "resolved",
            workspaceStatus: "failed",
            resolvedAt: now,
            bytes: 1024,
            releasable: false,
            blockedReason: "development_repository_state_invalid",
          },
          {
            issueKey: "ISSUE-20260810-092",
            issueStatus: "resolved",
            workspaceStatus: "failed",
            resolvedAt: now,
            bytes: 1024,
            releasable: false,
            blockedReason: "workspace_path_does_not_match_repository",
          },
          { issueKey: "ISSUE-20260810-093", issueStatus: "resolved", workspaceStatus: "failed", resolvedAt: now, bytes: 1024, releasable: false, blockedReason: "repository_workspace_name_conflict" },
        ],
      },
    })),
    getIssue: vi.fn<typeof import("../data/client").getIssue>(async (id: string) => structuredClone(issues.find((item) => item.id === id)!)),
    loadSourceRepositories: vi.fn<typeof import("../data/client").loadSourceRepositories>(async () => [
      { name: "srm", url: "git@example.com:team/srm.git", branch: "hotfix-issue", baseCommit: null, access: "write" as const },
      { name: "srm-server", url: "git@example.com:team/srm-server.git", branch: "hotfix-issue", baseCommit: null, access: "write" as const },
    ]),
    loadSourceTree: vi.fn<typeof import("../data/client").loadSourceTree>(async (_id: string, sourceRepository: string, sourcePath = "") =>
      sourcePath
        ? { path: sourcePath, entries: [{ name: "index.ts", path: "src/index.ts", type: "file" as const, size: 32 }], truncated: false }
        : sourceRepository === "srm-server"
          ? { path: "", entries: [{ name: "pom.xml", path: "pom.xml", type: "file" as const, size: 24 }], truncated: false }
          : {
              path: "",
              entries: [
                { name: "src", path: "src", type: "directory" as const, size: null },
                { name: "README.md", path: "README.md", type: "file" as const, size: 24 },
              ],
              truncated: false,
            },
    ),
    loadSourceFile: vi.fn<typeof import("../data/client").loadSourceFile>(async (_id: string, _repository: string, sourcePath: string) => ({
      path: sourcePath,
      content: sourcePath === "README.md" ? "# SRM source\n" : "export const ready = true;\n",
      size: 24,
      sha256: "a".repeat(64),
    })),
    searchSource: vi.fn<typeof import("../data/client").searchSource>(async () => ({
      matches: [{ path: "src/index.ts", line: 1, column: 14, preview: "export const ready = true;" }],
      truncated: false,
    })),
    loadSourceHistory: vi.fn<typeof import("../data/client").loadSourceHistory>(async () => ({
      commits: [{ hash: "b".repeat(40), shortHash: "b".repeat(8), parents: ["a".repeat(40)], author: "Fixture User", date: now, subject: "Fix source browser" }],
      nextCursor: null,
      truncated: false,
    })),
    loadSourceCommit: vi.fn<typeof import("../data/client").loadSourceCommit>(async () => ({ files: [{ status: "modified" as const, path: "README.md", previousPath: null }], truncated: false })),
    loadSourceCommitFile: vi.fn<typeof import("../data/client").loadSourceCommitFile>(async () => ({
      file: { status: "modified" as const, path: "README.md", previousPath: null },
      before: { path: "README.md", revision: "a".repeat(40), content: "# Old SRM source\n" },
      after: { path: "README.md", revision: "b".repeat(40), content: "# SRM source\n" },
    })),
    loadSourceDiff: vi.fn<typeof import("../data/client").loadSourceDiff>(async () => ({ files: [{ status: "modified" as const, path: "README.md", previousPath: null }], truncated: false })),
    loadSourceDiffFile: vi.fn<typeof import("../data/client").loadSourceDiffFile>(async () => ({
      file: { status: "modified" as const, path: "README.md", previousPath: null },
      before: { path: "README.md", version: "head" as const, content: "# Committed SRM source\n" },
      after: { path: "README.md", version: "working-tree" as const, content: "# SRM source\n" },
    })),
    retryIssue: async (id: string) => {
      const selected = issues.find((item) => item.id === id);
      if (selected) selected.workspace.retryable = false;
    },
    updateIssueStatus: vi.fn<typeof import("../data/client").updateIssueStatus>(async (id: string, status: "open" | "resolved") => {
      const selected = issues.find((item) => item.id === id)!;
      selected.status = status;
      selected.resolvedAt = status === "resolved" ? now : null;
      selected.revision = `${id}:${status}`;
      return structuredClone(selected);
    }),
    planIssueScopeTransition: vi.fn<typeof import("../data/client").planIssueScopeTransition>(async (id: string, target: { serviceKey: string; workMode: import("../data/client").IssueWorkMode }) => {
      const selected = issues.find((item) => item.id === id)!;
      return {
        planHash: `sha256:${"a".repeat(64)}`,
        expectedIssueUpdatedAt: selected.updatedAt,
        action: target.workMode === "development_fix" ? ("convert_to_development" as const) : ("rebind_read_only" as const),
        current: { service: selected.service, workMode: selected.environmentKey === "prod" ? ("production_analysis" as const) : ("test_analysis" as const), repositoryAccess: "read" as const },
        target: { service: selected.service, workMode: target.workMode, repositoryAccess: target.workMode === "development_fix" ? ("write" as const) : ("read" as const) },
        repositories: { retained: [{ name: "orders", url: selected.repositories[0]!.url, baseBranch: selected.repositories[0]!.baseBranch }], added: [], removed: [] },
        branch: target.workMode === "development_fix" ? `hotfix-${id.toLowerCase()}` : null,
        session: { closeCurrent: true, preserveConversation: true as const },
        preserved: ["attachments", "conversation"] as ["attachments", "conversation"],
        warnings: [],
      };
    }),
    applyIssueScopeTransition: vi.fn<typeof import("../data/client").applyIssueScopeTransition>(
      async (id: string, target: { serviceKey: string; workMode: import("../data/client").IssueWorkMode }) => {
        const selected = issues.find((item) => item.id === id)!;
        const fromService = structuredClone(selected.service);
        const fromWorkMode = actual.issueWorkMode(selected.environmentKey as "prod" | "test" | "dev", selected.type as Parameters<typeof actual.issueWorkMode>[1])!;
        if (target.workMode === "development_fix") {
          selected.environmentKey = "dev";
          selected.type = "defect_fix";
          selected.repositories[0]!.workingBranch = `hotfix-${id.toLowerCase()}`;
        }
        selected.scopeTransitions.push({
          id: "transition-1",
          action: "convert_to_development",
          from: { service: fromService, workMode: fromWorkMode },
          to: { service: structuredClone(selected.service), workMode: target.workMode },
          repositories: { retained: [selected.repositories[0]!.url], added: [], removed: [] },
          planHash: `sha256:${"a".repeat(64)}`,
          actor: { subject: "fixture-user", name: "严欣" },
          createdAt: now,
        });
        return { issueKey: id };
      },
    ),
    fetchAttachment: vi.fn<typeof import("../data/client").fetchAttachment>(async () => new Blob(["order_id,status\n42,ready\n"], { type: "text/csv" })),
    sendAgentMessage: vi.fn<typeof import("../data/client").sendAgentMessage>(async () => undefined),
    updateService: vi.fn<typeof import("../data/client").updateService>(async () => undefined),
  };
});

import { EventSourceMock } from "../test-setup";
import { setCurrentUserSubject, type IssueSearchHit } from "../data/client";
import { App } from "./App";
import { settle } from "../test-settle";
import { accountTrigger, chooseIdentity } from "../test-account";
import { applicationEvents, serveIssueSnapshots } from "../test-stream";

beforeEach(() => serveIssueSnapshots(() => issueFeed.summaries()));
/** Changed summaries pushed by the server after a write, as on the application stream. */
const pushIssues = (changed: import("../data/client").IssueExecutionItem[], removed: string[] = []) => applicationEvents().emit("issues", { changed: structuredClone(changed), removed });

/** A complete snapshot_ready payload for the selected fixture Issue; its revision matches the fixture's. */
const snapshot = (runState: "idle" | "queued" | "running", issueStatus: "open" | "in_progress" | "pending" | "resolved", issueRevision = "ISSUE-20260810-042:1") => ({
  agent: { provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "medium" },
  footer: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costSource: null, latestCacheHitRate: null, contextPercent: null, contextWindow: 0, autoCompact: true },
  runState,
  issueStatus,
  issueRevision,
});

/** The queue scope combobox; the selected label is part of its rendered text. */
const queueScope = () => within(screen.getByLabelText("工单队列")).getByLabelText("按范围筛选");
async function selectQueueScope(label: string) {
  fireEvent.click(queueScope());
  const options = await waitFor(() => {
    const listbox = screen.getAllByRole("listbox").find((candidate) => within(candidate).queryByText(label));
    if (!listbox) throw new Error("queue scope options not open");
    return listbox;
  });
  fireEvent.click(within(options).getByText(label));
}

describe("issue pilot workspace", () => {
  afterEach(() => {
    cleanup();
    setCurrentUserSubject(null);
    localStorage.clear();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", window.location.pathname);
  });

  test("configures search and opens an Issue in a queue scope containing it with Alt+K", async () => {
    const client = await import("../data/client");
    const user = await client.loadCurrentUser();
    const catalog = await client.loadCatalog();
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ ...user, isAdmin: true });
    const accountId = "a".repeat(32);
    const savedHosts = ["files.example.test"];
    const originalParameters = await client.loadApplicationParameters();
    vi.mocked(client.updateApplicationParameters).mockResolvedValueOnce({
      ...originalParameters,
      revision: 1,
      values: { ...originalParameters.values, dingtalkAttachmentHosts: savedHosts },
      issueSearch: { enabled: true, accountId, apiToken: "fixture-token", tokenConfigured: true, revision: 1 },
    });
    const issue = { key: "ISSUE-20260810-038", title: "批量审批偶发超时", status: "open" as const, assignee: "刘宜展" };
    vi.mocked(client.searchIssues).mockResolvedValueOnce([issue]);
    render(() => <App initialView="configuration" />);
    const shortcut = { key: "k", code: "KeyK", altKey: true };
    fireEvent.keyDown(window, shortcut);
    expect(screen.queryByRole("dialog", { name: "查找相似工单" })).toBeNull();
    fireEvent.click(await screen.findByRole("tab", { name: "参数" }));
    const parameters = within(await screen.findByRole("region", { name: "参数表单" }));
    expect(parameters.queryByLabelText("Cloudflare Account ID")).toBeNull();
    const mode = await parameters.findByRole("radiogroup", { name: "工单搜索" });
    await fireEvent.click(within(mode).getByRole("radio", { name: "启用" }));
    await fireEvent.input(parameters.getByLabelText("Cloudflare Account ID"), { target: { value: accountId } });
    const secret = parameters.getByLabelText("Cloudflare API Token") as HTMLInputElement;
    expect(secret.type).toBe("password");
    await fireEvent.input(secret, { target: { value: "fixture-token" } });
    await fireEvent.input(parameters.getByRole("textbox", { name: "钉钉附件主机" }), { target: { value: savedHosts.join("\n") } });
    vi.mocked(client.loadCatalog).mockResolvedValueOnce({ ...catalog, issueSearchEnabled: true });
    expect(screen.queryByRole("button", { name: "保存工单搜索配置" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存参数" }));
    await screen.findByText("参数已保存");
    expect(client.updateApplicationParameters).toHaveBeenLastCalledWith({
      expectedRevision: 0,
      overrides: { dingtalkAttachmentHosts: savedHosts },
      issueSearch: { expectedRevision: 0, enabled: true, accountId, apiToken: "fixture-token" },
    });
    expect(secret.value).toBe("");
    await waitFor(async () => {
      await fireEvent.keyDown(window, shortcut);
      expect(screen.getByRole("dialog", { name: "查找相似工单" })).toBeTruthy();
    });
    await fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    await fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
    await fireEvent.keyDown(secret, shortcut);
    expect(screen.queryByRole("dialog", { name: "查找相似工单" })).toBeNull();
    await fireEvent.keyDown(window, { ...shortcut, key: "˚" });
    const query = await screen.findByLabelText("工单搜索词");
    await fireEvent.input(query, { target: { value: "审批一直转圈" } });
    await fireEvent.keyDown(query, { key: "Enter" });
    const link = await screen.findByRole("link", { name: issue.title });
    expect(link.getAttribute("href")).toBe(`/?issue=${issue.key}`);
    expect(within(link.closest("li")!).getByText(/处理人：刘宜展/)).toBeTruthy();
    expect(client.searchIssues).toHaveBeenLastCalledWith("审批一直转圈", expect.any(AbortSignal));
    const requests = vi.mocked(client.searchIssues).mock.calls.length;
    await fireEvent.keyDown(query, { key: "Enter" });
    expect(client.searchIssues).toHaveBeenCalledTimes(requests);
    fireEvent.click(link);
    await screen.findByRole("heading", { name: issue.title });
    expect(screen.queryByRole("dialog", { name: "查找相似工单" })).toBeNull();
    // Opening never changes identity; the queue widens to the CC scope that contains the Issue.
    expect(client.currentUserSubject()).toBe("fixture-user");
    expect(accountTrigger().getAttribute("title")).toContain("owner@example.test");
    await waitFor(() => expect(queueScope().textContent).toContain("抄送我的"));
    const queue = screen.getByLabelText("工单队列");
    const row = (await within(queue).findByText(issue.key)).closest('[role="listitem"]');
    expect(row?.getAttribute("aria-current")).toBe("true");
    expect(within(queue).queryByText("ISSUE-20260810-042")).toBeNull();
  });

  test("resets queue filters that would hide a search result", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCatalog).mockResolvedValueOnce({ ...(await client.loadCatalog()), issueSearchEnabled: true });
    const issue = { key: "ISSUE-20260810-041", title: "客户导出的 CSV 缺少时区信息", status: "pending" as const, assignee: "严欣" };
    vi.mocked(client.searchIssues).mockResolvedValueOnce([issue]);
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    await within(queue).findByText(issue.key);
    const filter = within(queue).getByLabelText("搜索工单");
    await fireEvent.input(filter, { target: { value: "订单状态" } });
    expect(within(queue).queryByText(issue.key)).toBeNull();

    fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true });
    const query = await screen.findByLabelText("工单搜索词");
    await fireEvent.input(query, { target: { value: "导出时间不对" } });
    await fireEvent.keyDown(query, { key: "Enter" });
    fireEvent.click(await screen.findByRole("link", { name: issue.title }));

    await screen.findByRole("heading", { name: issue.title });
    expect(client.currentUserSubject()).toBe("fixture-user");
    expect(filter).toHaveProperty("value", "");
    const row = within(queue).getByText(issue.key).closest('[role="listitem"]');
    expect(row?.getAttribute("aria-current")).toBe("true");
  });

  test.each(["search", "overview", "account selector"] as const)("keeps the current account and its Agent draft when opening from %s", async (origin) => {
    const client = await import("../data/client");
    const issue = { key: "ISSUE-20260810-038", title: "批量审批偶发超时", status: "open" as const, assignee: "刘宜展" };
    if (origin === "search") {
      vi.mocked(client.loadCatalog).mockResolvedValueOnce({ ...(await client.loadCatalog()), issueSearchEnabled: true });
      vi.mocked(client.searchIssues).mockResolvedValueOnce([issue]);
    }
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    const source = await within(queue).findByText("ISSUE-20260810-041");
    fireEvent.click(source);
    const composer = await screen.findByRole("region", { name: "ISSUE-20260810-041 Agent 会话" });
    await fireEvent.input(within(composer).getByLabelText("发送给 Agent"), { target: { value: "保留草稿" } });

    if (origin === "search") {
      fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true });
      const query = await screen.findByLabelText("工单搜索词");
      await fireEvent.input(query, { target: { value: "审批超时" } });
      await fireEvent.keyDown(query, { key: "Enter" });
      fireEvent.click(await screen.findByRole("link", { name: issue.title }));
    } else if (origin === "overview") {
      fireEvent.click(screen.getByRole("radio", { name: "首页" }));
      const attention = await screen.findByRole("region", { name: "未解决工单" });
      // The card is present while the list loads; wait for its rows.
      await within(attention).findByRole("list", { name: "未解决工单列表" });
      fireEvent.click(within(attention).getByText(issue.title).closest("button")!);
    } else {
      await chooseIdentity("刘宜展");
    }
    if (origin !== "account selector") await screen.findByRole("heading", { name: issue.title });
    // Opening another Issue keeps identity, so only the declined account switch asks for confirmation.
    expect(confirm).toHaveBeenCalledTimes(origin === "account selector" ? 1 : 0);
    expect(client.currentUserSubject()).toBe("fixture-user");
    // The opened Issue may have widened the queue scope; return to the assigned scope.
    await selectQueueScope("分配给我");
    fireEvent.click(await within(screen.getByLabelText("工单队列")).findByText("ISSUE-20260810-041"));
    const restored = await screen.findByRole("region", { name: "ISSUE-20260810-041 Agent 会话" });
    expect(within(restored).getByLabelText("发送给 Agent")).toHaveProperty("value", "保留草稿");
  });

  test("rejects a response that arrives after the search popup is dismissed", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCatalog).mockResolvedValueOnce({ ...(await client.loadCatalog()), issueSearchEnabled: true });
    let finish!: (value: IssueSearchHit[]) => void;
    const response = new Promise<IssueSearchHit[]>((resolve) => {
      finish = resolve;
    });
    vi.mocked(client.searchIssues).mockReturnValueOnce(response);
    render(() => <App />);
    await waitFor(() => {
      fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true });
      expect(screen.getByRole("dialog", { name: "查找相似工单" })).toBeTruthy();
    });
    const query = screen.getByLabelText("工单搜索词");
    await fireEvent.input(query, { target: { value: "旧查询" } });
    await fireEvent.keyDown(query, { key: "Enter" });
    const signal = vi.mocked(client.searchIssues).mock.lastCall?.[1];
    await fireEvent(screen.getByRole("dialog", { name: "查找相似工单" }), new Event("cancel", { cancelable: true }));
    expect(signal?.aborted).toBe(true);
    finish([{ key: "ISSUE-20260810-038", title: "不应出现的旧结果", status: "open", assignee: null }]);
    await response;
    fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true });
    expect(await screen.findByRole("dialog", { name: "查找相似工单" })).toBeTruthy();
    expect(screen.queryByText("不应出现的旧结果")).toBeNull();
  });

  test("preserves the search text after a timeout and retries only on Enter", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCatalog).mockResolvedValueOnce({ ...(await client.loadCatalog()), issueSearchEnabled: true });
    const searches = vi
      .mocked(client.searchIssues)
      .mockRejectedValueOnce(new Error("issue_search_cloudflare_timed_out"))
      .mockResolvedValueOnce([{ key: "ISSUE-20260810-041", title: "超时后的结果", status: "open", assignee: null }]);
    const calls = searches.mock.calls.length;
    render(() => <App />);
    await waitFor(() => {
      fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true });
      expect(screen.getByRole("dialog", { name: "查找相似工单" })).toBeTruthy();
    });
    const query = screen.getByLabelText("工单搜索词");
    await fireEvent.input(query, { target: { value: "导出超时" } });
    await fireEvent.keyDown(query, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toContain("已保留搜索词");
    expect(query).toHaveProperty("value", "导出超时");
    expect(searches).toHaveBeenCalledTimes(calls + 1);
    await fireEvent.keyDown(query, { key: "Enter" });
    const result = await screen.findByRole("link", { name: "超时后的结果" });
    expect(within(result).getByText("处理人：未分配")).toBeTruthy();
    expect(searches).toHaveBeenCalledTimes(calls + 2);
  });

  test("opens a linked Issue in the queue scope that contains it", async () => {
    window.history.replaceState(null, "", "/home/idoly/issue-pilot/.issue-pilot/issues/issue-20260901-002/work/customer-state-sync-java8-tests.log?issue=ISSUE-20260810-038");
    render(() => <App />);
    await screen.findByRole("heading", { name: "批量审批偶发超时" });
    expect(screen.getByRole("radio", { name: "工单" }).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(queueScope().textContent).toContain("抄送我的"));
    const row = (await within(screen.getByLabelText("工单队列")).findByText("ISSUE-20260810-038")).closest('[role="listitem"]');
    expect(row?.getAttribute("aria-current")).toBe("true");
    expect(new URLSearchParams(window.location.search).get("issue")).toBe("ISSUE-20260810-038");
    expect(window.location.pathname).toBe("/");
  });

  test("reveals a DingTalk-imported Issue assigned to someone else by widening the queue scope without changing identity", async () => {
    const client = await import("../data/client");
    const base = (await client.getIssue("ISSUE-20260810-038"))!;
    // The importer reports the new Issue; it is assigned to another developer, so the assigned scope cannot show it.
    const imported = { ...base, id: "ISSUE-20261022-001", revision: "ISSUE-20261022-001:1", title: "钉钉导入的审批超时", reporterSubject: "fixture-user", ccSubjects: [] };
    const existing = await issueFeed.summaries();
    const summaries = issueFeed.summaries.getMockImplementation()!,
      getIssue = vi.mocked(client.getIssue).getMockImplementation()!;
    let created = false;
    issueFeed.summaries.mockImplementation(async () => structuredClone(created ? [...existing, imported] : existing));
    vi.mocked(client.getIssue).mockImplementation(async (id: string) => (id === imported.id ? structuredClone(imported) : getIssue(id)));
    vi.mocked(client.importDingtalkRecords).mockImplementationOnce(async () => {
      created = true;
      queueMicrotask(() => pushIssues([imported]));
      return { user: { subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer" }, status: "created", issueKey: imported.id };
    });
    try {
      render(() => <App initialView="issues" />);
      await waitFor(() => expect(queueScope().textContent).toContain("分配给我"));
      await waitFor(() => expect(screen.getByRole("button", { name: "更多新建方式" })).toHaveProperty("disabled", false));
      fireEvent.click(screen.getByRole("button", { name: "更多新建方式" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "从钉钉导入" }));
      const link = await screen.findByRole("textbox", { name: "钉钉记录链接" });
      await waitFor(() => expect(link).toHaveProperty("disabled", false));
      fireEvent.input(link, { target: { value: "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table&rowId=one" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "导入工单" })).toHaveProperty("disabled", false));
      fireEvent.click(screen.getByRole("button", { name: "导入工单" }));
      await screen.findByRole("heading", { name: imported.title });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "导入" })).toBeNull());
      expect(client.importDingtalkRecords).toHaveBeenCalledOnce();
      expect(client.currentUserSubject()).toBe("fixture-user");
      expect(accountTrigger().getAttribute("title")).toContain("owner@example.test");
      await waitFor(() => expect(queueScope().textContent).toContain("我报告的"));
      const row = (await within(screen.getByLabelText("工单队列")).findByText(imported.id)).closest('[role="listitem"]');
      expect(row?.getAttribute("aria-current")).toBe("true");
      expect(new URLSearchParams(window.location.search).get("issue")).toBe(imported.id);
    } finally {
      issueFeed.summaries.mockImplementation(summaries);
      vi.mocked(client.getIssue).mockImplementation(getIssue);
    }
  });

  test("navigates through a related Issue card without changing identity or losing external selection", async () => {
    const client = await import("../data/client");
    const source = (await client.getIssue("ISSUE-20260810-042"))!;
    const target = (await client.getIssue("ISSUE-20260810-038"))!;
    source.relatedIssues = [{ ...target, workspaceStatus: target.workspace.status, agentRunning: false, resolvedAt: null }];
    vi.mocked(client.getIssue).mockResolvedValueOnce(source);
    render(() => <App initialView="issues" />);
    const link = await screen.findByRole("link", { name: `打开关联工单 ${target.id}` });
    expect(link.getAttribute("href")).toBe(`/?issue=${target.id}`);
    fireEvent.click(link);
    await screen.findByRole("heading", { name: target.title });
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(target.id);
    expect(client.currentUserSubject()).toBe("fixture-user");
    await waitFor(() => expect(within(screen.getByLabelText("工单队列")).getByText(target.id).closest('[role="listitem"]')?.getAttribute("aria-current")).toBe("true"));
    expect(queueScope().textContent).toContain("抄送我的");
    expect(screen.getByRole("heading", { name: target.title })).toBeTruthy();
    window.history.back();
    await screen.findByRole("heading", { name: source.title });
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(source.id);
    window.history.forward();
    await screen.findByRole("heading", { name: target.title });
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(target.id);
  });

  test("opens a created follow-up as its own history entry and reveals it in a containing queue scope", async () => {
    const client = await import("../data/client");
    const base = (await client.getIssue("ISSUE-20260810-042"))!;
    const source = { ...base, status: "open" as const, agentRunning: false, workspaceStatus: "ready" as const, environmentKey: "dev", type: "defect_fix" as const };
    // The follow-up is assigned to someone else, so the default assigned scope cannot show it.
    const followUp = {
      ...base,
      id: "ISSUE-20261117-001",
      revision: "ISSUE-20261117-001:1",
      title: "正式跟进的结算问题",
      status: "open" as const,
      agentRunning: false,
      assigneeSubject: "second-user",
      reporterSubject: "fixture-user",
      ccSubjects: [],
    };
    const existing = (await issueFeed.summaries()).map((item) => (item.id === source.id ? source : item));
    const summaries = issueFeed.summaries.getMockImplementation()!,
      getIssue = vi.mocked(client.getIssue).getMockImplementation()!;
    let created = false;
    issueFeed.summaries.mockImplementation(async () => structuredClone(created ? [...existing, followUp] : existing));
    vi.mocked(client.getIssue).mockImplementation(async (id: string) => structuredClone(id === source.id ? source : id === followUp.id ? followUp : await getIssue(id)));
    vi.mocked(client.createIssue).mockImplementationOnce(async () => {
      created = true;
      queueMicrotask(() => pushIssues([followUp]));
      return structuredClone(followUp);
    });
    window.history.replaceState(null, "", `/?issue=${source.id}`);
    try {
      render(() => <App initialView="issues" />);
      await screen.findByRole("heading", { name: source.title });
      await waitFor(() => expect(queueScope().textContent).toContain("分配给我"));
      fireEvent.click(await screen.findByRole("button", { name: "创建正式跟进" }));
      const dialog = await screen.findByRole("dialog", { name: "创建正式跟进工单" });
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "创建并关联" })).toHaveProperty("disabled", false));
      fireEvent.click(within(dialog).getByRole("button", { name: "创建并关联" }));
      await screen.findByRole("heading", { name: followUp.title });
      expect(new URLSearchParams(window.location.search).get("issue")).toBe(followUp.id);
      await waitFor(() => expect(queueScope().textContent).toContain("我报告的"));
      const row = (await within(screen.getByLabelText("工单队列")).findByText(followUp.id)).closest('[role="listitem"]');
      expect(row?.getAttribute("aria-current")).toBe("true");
      window.history.back();
      await screen.findByRole("heading", { name: source.title });
      expect(new URLSearchParams(window.location.search).get("issue")).toBe(source.id);
    } finally {
      issueFeed.summaries.mockImplementation(summaries);
      vi.mocked(client.getIssue).mockImplementation(getIssue);
    }
  });

  test("keeps the current Issue and draft when browser back is declined", async () => {
    const client = await import("../data/client");
    const source = (await client.getIssue("ISSUE-20260810-042"))!;
    const target = (await client.getIssue("ISSUE-20260810-038"))!;
    source.relatedIssues = [{ ...target, workspaceStatus: target.workspace.status, agentRunning: false, resolvedAt: null }];
    vi.mocked(client.getIssue).mockResolvedValueOnce(source);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(() => <App initialView="issues" />);
    fireEvent.click(await screen.findByRole("link", { name: `打开关联工单 ${target.id}` }));
    await screen.findByRole("heading", { name: target.title });
    fireEvent.click(await screen.findByRole("button", { name: "浏览工单代码" }));
    const browser = await screen.findByRole("region", { name: `${target.id} code browser` });
    fireEvent.click(await within(browser).findByRole("button", { name: /README\.md/ }));
    const editor = (await within(browser).findByLabelText("Code content README.md")) as HTMLTextAreaElement;
    await fireEvent.input(editor, { target: { value: "preserve draft on browser back" } });
    await screen.findByText("● Unsaved");
    window.history.back();
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("issue")).toBe(target.id));
    expect(browser.isConnected).toBe(true);
    expect(editor.value).toBe("preserve draft on browser back");
    confirm.mockReturnValue(true);
    // The code browser is its own entry: Back closes it first and keeps the Issue.
    window.history.back();
    await waitFor(() => expect(browser.isConnected).toBe(false));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(target.id);
    expect(screen.getByRole("heading", { name: target.title })).toBeTruthy();
    window.history.back();
    await screen.findByRole("heading", { name: source.title });
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(source.id);
  });

  test("opens the code browser as a history entry that Back closes, Forward reopens and its close button leaves", async () => {
    render(() => <App initialView="issues" />);
    await screen.findByRole("heading", { name: "结算页提交后订单状态未刷新" });
    const browserName = "ISSUE-20260810-042 code browser";
    const entries = window.history.length;
    fireEvent.click(screen.getByRole("button", { name: "浏览工单代码" }));
    await screen.findByRole("region", { name: browserName });
    expect(window.history.length).toBe(entries + 1);
    expect(window.history.state?.issuePilotSource).toBe(true);
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("region", { name: browserName })).toBeNull());
    expect(new URLSearchParams(window.location.search).get("issue")).toBe("ISSUE-20260810-042");
    window.history.forward();
    await screen.findByRole("region", { name: browserName });
    // The browser's own close button also leaves its entry, so the next open pushes it again.
    fireEvent.click(within(screen.getByRole("region", { name: browserName })).getByRole("button", { name: "Close code browser" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: browserName })).toBeNull());
    await waitFor(() => expect(window.history.state?.issuePilotSource).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "浏览工单代码" }));
    await screen.findByRole("region", { name: browserName });
    expect(window.history.length).toBe(entries + 1);
    expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy();
  });

  test("shows operational attention and workload on the home dashboard and opens an Issue", async () => {
    const client = await import("../data/client");
    issueFeed.summaries.mockClear();
    render(() => <App />);

    await waitFor(() => expect(screen.getByRole("heading", { name: "运营总览" })).toBeTruthy());
    const attention = await waitFor(() => screen.getByRole("region", { name: "未解决工单" }));
    // The card is present while the list loads; wait for its rows.
    await within(attention).findByRole("list", { name: "未解决工单列表" });
    expect(within(attention).getByText("执行失败")).toBeTruthy();
    expect(within(attention).getByText("执行中")).toBeTruthy();
    expect(screen.getByLabelText("当前运营状态").textContent).toContain("执行中1");
    expect(screen.getByLabelText("当前运营状态").textContent).toContain("执行失败1");
    expect(within(attention).getByText("刘宜展")).toBeTruthy();

    fireEvent.click(within(attention).getByText("批量审批偶发超时").closest("button")!);
    await waitFor(() => expect(screen.getByRole("heading", { name: "批量审批偶发超时" })).toBeTruthy());
    expect(screen.getByRole("radio", { name: "工单" }).getAttribute("aria-checked")).toBe("true");
    const personalQueue = screen.getByLabelText("工单队列");
    expect(within(personalQueue).getByText("ISSUE-20260810-038")).toBeTruthy();
    expect(personalQueue.querySelector(".queue-item.selected")?.textContent).toContain("ISSUE-20260810-038");
    expect(within(personalQueue).queryByText("ISSUE-20260810-042")).toBeNull();
    expect(client.currentUserSubject()).toBe("fixture-user");
    expect(accountTrigger().getAttribute("title")).toContain("owner@example.test");
  });

  test("opens the 工单 queue filtered from a home page count", async () => {
    render(() => <App />);
    const summary = await screen.findByRole("region", { name: "当前运营状态" });
    const count = (label: string) => within(screen.getByRole("region", { name: "当前运营状态" })).getByRole("button", { name: new RegExp(`^${label}`) });
    await waitFor(() =>
      expect(
        within(summary)
          .getByRole("button", { name: /^执行失败/ })
          .querySelector("strong")?.textContent,
      ).toBe("1"),
    );
    // Developers approve version children too; the fixture has none waiting.
    expect(
      within(summary)
        .getByRole("button", { name: /^待批准/ })
        .querySelector("strong")?.textContent,
    ).toBe("0");
    fireEvent.click(count("执行失败"));
    const statusFilter = () => within(screen.getByLabelText("工单队列")).getByLabelText("按状态筛选");
    await waitFor(() => expect(statusFilter().textContent).toContain("执行失败"));
    expect(queueScope().textContent).toContain("全部");
    const queue = screen.getByLabelText("工单队列");
    await within(queue).findByText("ISSUE-20260810-038");
    expect(within(queue).queryByText("ISSUE-20260810-042")).toBeNull();
    await screen.findByRole("heading", { name: "批量审批偶发超时" });
    // The queue's own selection leaves a narrow screen on the filtered list.
    expect(document.getElementById("app-content")!.dataset.pane).toBe("queue");
    // 我的 counts open the role's own scope; 工单 from the header starts from 未解决 again.
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    const mine = await screen.findByRole("radio", { name: "我的" });
    fireEvent.click(mine);
    await waitFor(() => expect(mine.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(count("待确认"));
    await waitFor(() => expect(statusFilter().textContent).toContain("待确认"));
    expect(queueScope().textContent).toContain("分配给我");
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    fireEvent.click(await screen.findByRole("radio", { name: "工单" }));
    await waitFor(() => expect(statusFilter().textContent).toContain("未解决"));
  });

  test.each([
    { role: "developer" as const, scope: "分配给我", counted: ["ISSUE-20260810-041"] },
    { role: "product" as const, scope: "我报告的", counted: ["ISSUE-20260810-041", "ISSUE-20260810-050"] },
  ])("counts 我的 in the $role's own queue scope and opens the queue and the 版本 tree in it", async ({ role, scope, counted }) => {
    const client = await import("../data/client");
    const rows = await issueFeed.summaries();
    // Reported by the viewer and handled by someone else: a developer's own queue leaves it out, a product user's lists it.
    const reportedOnly = { ...rows[1]!, id: "ISSUE-20260810-050", title: "只由我报告的待确认工单", revision: "reported:1", assigneeSubject: "second-user", assignee: "刘宜展" };
    const summaries = issueFeed.summaries.getMockImplementation()!;
    issueFeed.summaries.mockImplementation(async () => structuredClone([...rows, reportedOnly]));
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ subject: "fixture-user", name: "严欣", email: "owner@example.test", role, identityLocked: false });
    try {
      render(() => <App />);
      const count = (label: string) => within(screen.getByRole("region", { name: "当前运营状态" })).getByRole("button", { name: new RegExp(`^${label}`) });
      await waitFor(() => expect(count("待确认").querySelector("strong")?.textContent).toBe("2"));
      const mine = screen.getByRole("radio", { name: "我的" });
      fireEvent.click(mine);
      await waitFor(() => expect(mine.getAttribute("aria-checked")).toBe("true"));
      expect(count("待确认").querySelector("strong")?.textContent).toBe(String(counted.length));
      fireEvent.click(count("待确认"));
      await waitFor(() => expect(queueScope().textContent).toContain(scope));
      const list = await within(screen.getByLabelText("工单队列")).findByRole("list", { name: "工单" });
      await waitFor(() =>
        expect(
          within(list)
            .getAllByRole("listitem")
            .map((row) => /ISSUE-\d{8}-\d{3}/.exec(row.textContent ?? "")?.[0]),
        ).toEqual(counted),
      );
      // 待批准 opens the 版本 tree in the same scope.
      fireEvent.click(screen.getByRole("radio", { name: "首页" }));
      const home = await screen.findByRole("radio", { name: "我的" });
      if (home.getAttribute("aria-checked") !== "true") fireEvent.click(home);
      await waitFor(() => expect(home.getAttribute("aria-checked")).toBe("true"));
      fireEvent.click(count("待批准"));
      await waitFor(() => expect(screen.getByRole("radio", { name: "版本" }).getAttribute("aria-checked")).toBe("true"));
      expect(queueScope().textContent).toContain(scope);
    } finally {
      issueFeed.summaries.mockImplementation(summaries);
    }
  });

  test("keeps the current identity when an older user-list request finishes after dashboard navigation", async () => {
    const client = await import("../data/client");
    const users = await client.loadUsers();
    let finish!: (value: typeof users) => void;
    vi.mocked(client.loadUsers).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(() => <App />);
    try {
      const attention = await screen.findByRole("region", { name: "未解决工单" });
      // The card is present while the list loads; wait for its rows.
      await within(attention).findByRole("list", { name: "未解决工单列表" });
      fireEvent.click(within(attention).getByText("批量审批偶发超时").closest("button")!);
      await screen.findByRole("heading", { name: "批量审批偶发超时" });
      finish(users);
      await waitFor(() => expect(accountTrigger().getAttribute("title")).toContain("owner@example.test"));
      expect(client.currentUserSubject()).toBe("fixture-user");
      // A reveal published before identity loads is applied once the identity is known.
      await waitFor(() => expect(queueScope().textContent).toContain("抄送我的"));
    } finally {
      finish(users);
    }
  });

  test("hides the account switcher when a trusted gateway locks identity", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer", identityLocked: true });
    localStorage.setItem("issue-pilot.current-user", "second-user");
    try {
      render(() => <App initialView="issues" />);
      await waitFor(() => expect(accountTrigger().getAttribute("title")).toBe("严欣 · owner@example.test"));
      fireEvent.click(accountTrigger());
      await screen.findByText("owner@example.test");
      expect(screen.queryByRole("radiogroup", { name: "当前用户" })).toBeNull();
      // The forgotten page choice cannot reappear on the next load.
      expect(localStorage.getItem("issue-pilot.current-user")).toBeNull();
    } finally {
      client.setIdentityLocked(false);
    }
  });

  test("pins personal queue Issues above the existing queue order", async () => {
    const client = await import("../data/client");
    vi.mocked(client.setIssuePinned).mockClear();
    render(() => <App />);

    fireEvent.click(await screen.findByRole("radio", { name: "工单" }));
    const queue = await screen.findByLabelText("工单队列");
    await waitFor(() => expect(within(queue).getAllByRole("listitem")[0]?.textContent).toContain("ISSUE-20260810-042"));

    const pin = within(queue).getByRole("button", { name: "固定 ISSUE-20260810-041" });
    await waitFor(() => expect(pin).toHaveProperty("disabled", false));
    fireEvent.click(pin);
    await waitFor(() => expect(within(queue).getAllByRole("listitem")[0]?.textContent).toContain("ISSUE-20260810-041"));
    expect(client.setIssuePinned).toHaveBeenCalledWith("ISSUE-20260810-041", true);

    fireEvent.click(within(queue).getByRole("button", { name: "取消固定 ISSUE-20260810-041" }));
    await waitFor(() => expect(within(queue).getAllByRole("listitem")[0]?.textContent).toContain("ISSUE-20260810-042"));
    expect(client.setIssuePinned).toHaveBeenCalledWith("ISSUE-20260810-041", false);
  });

  test("scrolls a dashboard Issue detail into view on a narrow screen", async () => {
    const originalMatchMedia = window.matchMedia;
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scrollIntoView = vi.fn<Element["scrollIntoView"]>();
    const narrow = (query: string) => Object.assign(new EventTarget(), { media: query, matches: query === "(max-width: 600px)" }) as MediaQueryList;
    Object.defineProperty(window, "matchMedia", { configurable: true, value: vi.fn<(query: string) => MediaQueryList>(narrow) });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    try {
      render(() => <App />);

      const attention = await waitFor(() => screen.getByRole("region", { name: "未解决工单" }));
      // The card is present while the list loads; wait for its rows.
      await within(attention).findByRole("list", { name: "未解决工单列表" });
      fireEvent.click(within(attention).getByText("批量审批偶发超时").closest("button")!);

      await waitFor(() => expect(screen.getByRole("heading", { name: "批量审批偶发超时" })).toBeTruthy());
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }));
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
      if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  test("keeps every active Issue in the scrollable team activity list", async () => {
    const [base] = await issueFeed.summaries();
    const manyIssues = Array.from({ length: 12 }, (_, index) => ({
      ...structuredClone(base!),
      id: `ISSUE-20260811-${String(index + 1).padStart(3, "0")}`,
      title: `团队动态 ${index + 1}`,
      status: "open" as const,
      workspaceStatus: "ready" as const,
      agentRunning: false,
    }));
    issueFeed.summaries.mockResolvedValueOnce(manyIssues);
    render(() => <App />);

    const attention = await waitFor(() => screen.getByRole("region", { name: "未解决工单" }));
    // The card is present while the list loads; wait for its rows.
    await within(attention).findByRole("list", { name: "未解决工单列表" });
    expect(within(attention).getAllByRole("listitem")).toHaveLength(12);
  });

  test("hides production-data and development work modes for product and test users", async () => {
    const client = await import("../data/client");
    for (const role of ["product", "test"] as const) {
      vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ subject: "fixture-user", name: "严欣", email: "owner@example.test", role, identityLocked: false });
      const view = render(() => <App initialView="issues" />);
      const queue = await screen.findByLabelText("工单队列");
      const create = within(queue).getByRole("button", { name: "新建工单" });
      await waitFor(() => expect(create).toHaveProperty("disabled", false));
      fireEvent.click(create);
      const dialog = await screen.findByRole("dialog", { name: "新建工单" });
      fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
      const listbox = await screen.findByRole("listbox");
      expect(within(listbox).queryByText("正式数据处理")).toBeNull();
      expect(within(listbox).queryByText("开发 · 缺陷修复")).toBeNull();
      expect(within(listbox).queryByText("开发 · 功能开发")).toBeNull();
      expect(within(listbox).getByText("正式 · 分析")).toBeTruthy();
      expect(within(listbox).getByText("测试 · 分析")).toBeTruthy();
      view.unmount();
    }
  });

  test("clears an assignee who cannot use the newly selected work mode", async () => {
    const client = await import("../data/client");
    const users = await client.loadUsers();
    vi.mocked(client.loadUsers).mockResolvedValueOnce([...users, { subject: "viewer", name: "Viewer", email: "viewer@example.test", role: "product" }]);
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    const create = within(queue).getByRole("button", { name: "新建工单" });
    await waitFor(() => expect(create).toHaveProperty("disabled", false));
    fireEvent.click(create);
    const dialog = await screen.findByRole("dialog", { name: "新建工单" });
    fireEvent.click(within(dialog).getByLabelText("工单处理人"));
    fireEvent.click(await screen.findByRole("option", { name: "Viewer · viewer@example.test" }));
    await waitFor(() => expect(within(dialog).getByLabelText("工单处理人").closest(".ui-select")?.textContent).toContain("Viewer"));
    fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
    fireEvent.click(await screen.findByRole("option", { name: "开发 · 缺陷修复" }));
    // The option list hides the product user; the submitted payload must not carry it either.
    // Reject the call so the shared fixture Issue list stays unchanged for later tests.
    vi.mocked(client.createIssue).mockRejectedValueOnce(new Error("fixture_not_created"));
    await fireEvent.input(within(dialog).getByLabelText("工单标题"), { target: { value: "Mode switch" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(client.createIssue).toHaveBeenCalled());
    expect(JSON.stringify(vi.mocked(client.createIssue).mock.calls.at(-1))).not.toContain("viewer");
  });

  test("shows related Issue candidates in every work mode and preserves selection across mode changes", async () => {
    const client = await import("../data/client");
    const catalog = await client.loadCatalog();
    const loadedIssues = await issueFeed.summaries();
    const developmentIssue = loadedIssues.find((issue) => issue.id === "ISSUE-20260810-038")!;
    developmentIssue.environmentKey = "dev";
    developmentIssue.workspaceStatus = "ready";
    developmentIssue.agentRunning = false;
    vi.mocked(client.loadCatalog).mockResolvedValueOnce({
      environments: [...catalog.environments, { key: "dev", name: "开发" }],
      services: catalog.services.map((service) => (service.key === "orders" ? { ...service, deployments: [...service.deployments, { environmentKey: "dev" }] } : service)),
    });
    issueFeed.summaries.mockResolvedValueOnce(loadedIssues);
    render(() => <App initialView="issues" />);

    const queue = screen.getByLabelText("工单队列");
    const create = within(queue).getByRole("button", { name: "新建工单" });
    await waitFor(() => expect(create).toHaveProperty("disabled", false));
    fireEvent.click(create);
    const dialog = await screen.findByRole("dialog", { name: "新建工单" });
    await waitFor(() => expect(within(dialog).getByLabelText("关联工单")).toBeTruthy());
    fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
    fireEvent.click(within(await screen.findByRole("listbox")).getByText("测试 · 分析"));
    await waitFor(() => expect(within(dialog).getByLabelText("关联工单")).toBeTruthy());

    fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
    fireEvent.click(within(await screen.findByRole("listbox")).getByText("正式 · 分析"));
    const relationSelect = await waitFor(() => within(dialog).getByLabelText("关联工单"));
    fireEvent.click(relationSelect);
    const options = await screen.findByRole("listbox");
    expect(within(options).getByText("ISSUE-20260810-038")).toBeTruthy();
    expect(within(options).getByText("ISSUE-20260810-041")).toBeTruthy();
    expect(within(options).getByText("批量审批偶发超时")).toBeTruthy();
    expect(within(options).getAllByText("SRM").length).toBeGreaterThan(0);
    fireEvent.click(within(options).getByText("ISSUE-20260810-038"));
    await waitFor(() => expect(relationSelect.closest(".ui-select")?.textContent).toContain("ISSUE-20260810-038"));
    fireEvent.keyDown(relationSelect, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    fireEvent.click(within(dialog).getByLabelText("工单处理方式"));
    fireEvent.click(await screen.findByRole("option", { name: "测试 · 分析" }));
    await waitFor(() => expect(within(dialog).getByLabelText("关联工单").closest(".ui-select")?.textContent).toContain("ISSUE-20260810-038"));
  });

  test("updates related Issues from a production investigation", async () => {
    const client = await import("../data/client");
    const loadedIssues = await issueFeed.summaries();
    const developmentIssue = loadedIssues.find((issue) => issue.id === "ISSUE-20260810-038")!;
    developmentIssue.environmentKey = "dev";
    developmentIssue.workspaceStatus = "ready";
    developmentIssue.agentRunning = false;
    issueFeed.summaries.mockResolvedValueOnce(loadedIssues);
    render(() => <App initialView="issues" />);

    const queue = await waitFor(() => screen.getByLabelText("工单队列"));
    fireEvent.click(await waitFor(() => within(queue).getByText("ISSUE-20260810-041")));
    const editButton = await waitFor(() => screen.getByRole("button", { name: "编辑工单" }));
    fireEvent.click(editButton);
    const dialog = await screen.findByRole("dialog", { name: "编辑工单" });
    const selector = await waitFor(() => within(dialog).getByLabelText("编辑关联工单"));
    fireEvent.click(selector);
    const options = await screen.findByRole("listbox");
    fireEvent.click(within(options).getByText(/ISSUE-20260810-038/));
    await waitFor(() => expect(selector.closest(".ui-select")?.textContent).toContain("ISSUE-20260810-038"));
    fireEvent.click(within(dialog).getByRole("heading", { name: "编辑工单" }));
    expect(selector.closest(".ui-select")?.textContent).toContain("ISSUE-20260810-038");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.updateIssue).toHaveBeenCalledWith("ISSUE-20260810-041", expect.objectContaining({ relatedIssueKeys: ["ISSUE-20260810-038"] }), [], [], undefined));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑工单" })).toBeNull());
  });

  test("explains a related Issue save rejected because a selected Issue is running", async () => {
    const client = await import("../data/client");
    const loadedIssues = await issueFeed.summaries();
    const developmentIssue = loadedIssues.find((issue) => issue.id === "ISSUE-20260810-038")!;
    developmentIssue.environmentKey = "dev";
    developmentIssue.workspaceStatus = "ready";
    developmentIssue.agentRunning = false;
    issueFeed.summaries.mockResolvedValueOnce(loadedIssues);
    vi.mocked(client.updateIssue).mockRejectedValueOnce(new Error("issue_already_running"));
    render(() => <App initialView="issues" />);
    const queue = await waitFor(() => screen.getByLabelText("工单队列"));
    fireEvent.click(await waitFor(() => within(queue).getByText("ISSUE-20260810-041")));
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "编辑工单" })));
    const dialog = await screen.findByRole("dialog", { name: "编辑工单" });
    const selector = await waitFor(() => within(dialog).getByLabelText("编辑关联工单"));
    fireEvent.click(selector);
    fireEvent.click(within(await screen.findByRole("listbox")).getByText(/ISSUE-20260810-038/));
    await waitFor(() => expect(selector.closest(".ui-select")?.textContent).toContain("ISSUE-20260810-038"));
    fireEvent.click(within(dialog).getByRole("heading", { name: "编辑工单" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("所选关联工单正在处理");
  });

  test("collapses and expands a long Issue description", async () => {
    const client = await import("../data/client");
    const detail = (await client.getIssue("ISSUE-20260810-042"))!;
    detail.description = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 段详细调查说明，包含足够多的上下文供处理人阅读。`).join("\n\n");
    vi.mocked(client.getIssue).mockResolvedValueOnce(detail);
    render(() => <App initialView="issues" />);

    const toggle = await screen.findByRole("button", { name: "展开完整描述" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole("button", { name: "收起描述" }).getAttribute("aria-expanded")).toBe("true"));
  });

  test("keeps an unsaved code draft when navigation or identity changes are declined", async () => {
    const client = await import("../data/client");
    const source = (await client.getIssue("ISSUE-20260810-042"))!;
    const target = (await client.getIssue("ISSUE-20260810-038"))!;
    source.relatedIssues = [{ ...target, workspaceStatus: target.workspace.status, agentRunning: false, resolvedAt: null }];
    vi.mocked(client.getIssue).mockResolvedValueOnce(source);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(() => <App initialView="issues" />);
    fireEvent.click(await screen.findByRole("button", { name: "浏览工单代码" }));
    const browser = await screen.findByRole("region", { name: "ISSUE-20260810-042 code browser" });
    fireEvent.click(await within(browser).findByRole("button", { name: /README\.md/ }));
    const editor = (await within(browser).findByLabelText("Code content README.md")) as HTMLTextAreaElement;
    await fireEvent.input(editor, { target: { value: "keep unsaved code" } });
    await screen.findByText("● Unsaved");
    fireEvent.click(screen.getByRole("radio", { name: "配置" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("radio", { name: "工单" }).getAttribute("aria-checked")).toBe("true");
    await chooseIdentity("刘宜展");
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(accountTrigger().getAttribute("title")).toContain("owner@example.test");
    fireEvent.click(within(browser).getByRole("button", { name: "Close code browser" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("link", { name: "打开关联工单 ISSUE-20260810-038" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(4));
    expect(new URLSearchParams(window.location.search).get("issue")).toBe("ISSUE-20260810-042");
    expect(editor.value).toBe("keep unsaved code");
    expect(browser.isConnected).toBe(true);
  });

  test("renders issues and data-backed statistics, then opens configuration", async () => {
    const consoleWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(() => <App initialView="issues" />);

    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    const initialClient = await import("../data/client");
    expect(initialClient.loadCatalog).toHaveBeenCalledTimes(1);
    expect(initialClient.loadConfig).not.toHaveBeenCalled();
    expect(screen.getByRole("radiogroup", { name: "工作台视图" })).toBeTruthy();
    expect(accountTrigger().getAttribute("title")).toContain("owner@example.test");
    expect(screen.queryByText("生产")).toBeNull();
    expect(screen.queryByText("ISSUE-20260810-038")).toBeNull();
    const agentRegion = screen.getByRole("region", { name: "ISSUE-20260810-042 Agent 会话" });
    expect(agentRegion.querySelector(".agent-conversation")).toBeTruthy();
    expect(agentRegion.querySelector(".agent-composer")).toBeTruthy();
    // The absolute working directory lives with the details' 工作目录 heading, not under the composer.
    expect(agentRegion.querySelector(".agent-status")?.textContent).not.toContain("/fixture/workspaces/issue");
    expect(screen.getByRole("heading", { name: "工作目录" }).getAttribute("title")).toContain("/fixture/workspaces/issue");
    expect(screen.getByRole("heading", { name: "代码分支" })).toBeTruthy();
    expect(screen.getByText("hotfix-issue")).toBeTruthy();
    const agentInput = within(agentRegion).getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    const pastedMessage = Array.from({ length: 41 }, (_, index) => `line ${index + 1}`).join("\n");
    fireEvent.paste(agentInput, { clipboardData: { getData: () => pastedMessage } });
    await waitFor(() => expect(agentInput.value).toBe("[paste #1 +41 lines]"));
    expect(within(agentRegion).queryByRole("button", { name: "发送" })).toBeNull();
    fireEvent.keyDown(agentInput, { key: "Enter", code: "Enter", shiftKey: false });
    const { fetchAttachment, sendAgentMessage } = await import("../data/client");
    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledWith("ISSUE-20260810-042", pastedMessage, [], expect.any(String)));
    fireEvent.input(agentInput, { target: { value: "还原后保留的 Agent 草稿" } });
    const issueQueue = screen.getByLabelText("工单队列") as HTMLElement;
    const issueWorkspace = document.querySelector(".issue-workspace") as HTMLElement;
    fireEvent.click(screen.getByRole("button", { name: "浏览工单代码" }));
    const sourceBrowser = await waitFor(() => screen.getByRole("region", { name: "ISSUE-20260810-042 code browser" }));
    expect(issueQueue.hidden).toBe(true);
    expect(issueWorkspace.hidden).toBe(false);
    expect(issueWorkspace.classList.contains("source-detail-panel")).toBe(true);
    expect(agentRegion.hidden).toBe(false);
    expect(issueQueue.isConnected && issueWorkspace.isConnected && agentRegion.isConnected).toBe(true);
    expect(sourceBrowser.querySelector("iframe")).toBeNull();
    fireEvent.click(await within(sourceBrowser).findByRole("button", { name: /README.md/ }));
    expect(await within(sourceBrowser).findByLabelText("Code content README.md")).toHaveProperty("value", "# SRM source\n");
    const viewToolbar = within(sourceBrowser).getByRole("toolbar", { name: "Code views" });
    expect(
      within(viewToolbar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Explorer", "Search", "Source Control"]);
    const searchToggle = within(viewToolbar).getByRole("button", { name: "Search" });
    fireEvent.click(searchToggle);
    await waitFor(() => expect(searchToggle.getAttribute("aria-pressed")).toBe("true"));
    expect(within(viewToolbar).getByRole("button", { name: "Explorer" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(within(viewToolbar).getByRole("button", { name: "Explorer" }));
    await waitFor(() => expect(searchToggle.getAttribute("aria-pressed")).toBe("false"));
    fireEvent.click(searchToggle);
    await waitFor(() => expect(searchToggle.getAttribute("aria-pressed")).toBe("true"));
    const agentToggle = within(sourceBrowser).getByRole("button", { name: "Agent panel" });
    expect(agentToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(agentToggle);
    await waitFor(() => expect(agentToggle.getAttribute("aria-pressed")).toBe("false"));
    expect(agentRegion.hidden).toBe(true);
    fireEvent.click(agentToggle);
    await waitFor(() => expect(agentToggle.getAttribute("aria-pressed")).toBe("true"));
    expect(agentRegion.hidden).toBe(false);

    const detailsToggle = within(sourceBrowser).getByRole("button", { name: "Issue details" });
    expect(detailsToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(detailsToggle);
    await waitFor(() => expect(detailsToggle.getAttribute("aria-pressed")).toBe("false"));
    expect(issueWorkspace.classList.contains("details-open")).toBe(false);
    fireEvent.click(detailsToggle);
    await waitFor(() => expect(detailsToggle.getAttribute("aria-pressed")).toBe("true"));
    expect(issueWorkspace.classList.contains("details-open")).toBe(true);
    fireEvent.click(within(sourceBrowser).getByRole("button", { name: "Close code browser" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "ISSUE-20260810-042 code browser" })).toBeNull());
    expect(screen.getByLabelText("工单队列")).toBe(issueQueue);
    expect(document.querySelector(".issue-workspace")).toBe(issueWorkspace);
    expect(issueWorkspace.classList.contains("source-detail-panel")).toBe(false);
    expect(screen.getByRole("region", { name: "ISSUE-20260810-042 Agent 会话" })).toBe(agentRegion);
    expect(agentInput.value).toBe("还原后保留的 Agent 草稿");
    expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "预览 existing.csv" }));
    const previewDialog = await waitFor(() => screen.getByRole("dialog", { name: "existing.csv" }));
    await waitFor(() => expect(within(previewDialog).getByText(/42,ready/)).toBeTruthy());
    expect(fetchAttachment).toHaveBeenCalledTimes(1);
    expect(within(previewDialog).getByRole("button", { name: "复制文字" })).toBeTruthy();
    fireEvent.click(within(previewDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "existing.csv" })).toBeNull());

    // A queued or running Agent round rejects edits, so the button is disabled instead of failing on save.
    expect((screen.getByRole("button", { name: "编辑工单" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(await screen.findByText("ISSUE-20260810-041"));
    await waitFor(() => expect(screen.getByRole("button", { name: "确认解决" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
    const issueDialog = await waitFor(() => screen.getByRole("dialog", { name: "编辑工单" }));
    fireEvent.click(within(issueDialog).getByRole("button", { name: "放大编辑工单描述" }));
    const descriptionDialog = await waitFor(() => screen.getByRole("dialog", { name: "编辑描述" }));
    fireEvent.input(within(descriptionDialog).getByLabelText("放大描述编辑器"), { target: { value: "# 放大后的详细描述" } });
    fireEvent.click(within(descriptionDialog).getByRole("radio", { name: "预览" }));
    await waitFor(() => expect(within(descriptionDialog).getByRole("heading", { name: "放大后的详细描述" })).toBeTruthy());
    fireEvent.click(within(descriptionDialog).getByRole("button", { name: "应用" }));
    await waitFor(() => expect((within(issueDialog).getByLabelText("编辑工单描述") as HTMLTextAreaElement).value).toBe("# 放大后的详细描述"));
    expect(within(issueDialog).getByText("existing.csv")).toBeTruthy();
    expect(within(issueDialog).getByText("1")).toBeTruthy();
    const attachmentInput = within(issueDialog).getByRole("group", { name: "编辑工单选择附件" }).querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(attachmentInput, "files", { configurable: true, value: [new File(["details"], "details.txt", { type: "text/plain" })] });
    fireEvent.change(attachmentInput);
    await waitFor(() => expect(within(issueDialog).getByText("details.txt")).toBeTruthy());
    expect(within(issueDialog).queryByText("已有附件")).toBeNull();
    expect(within(issueDialog).queryByText("待上传")).toBeNull();
    expect(within(issueDialog).queryByText("已上传")).toBeNull();
    fireEvent.click(within(issueDialog).getByRole("button", { name: "移除existing.csv" }));
    await waitFor(() => expect(within(issueDialog).queryByText("existing.csv")).toBeNull());
    expect(within(issueDialog).getByText("1")).toBeTruthy();
    // Cancelling an edited Issue asks before discarding the changes.
    const discardEdits = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(issueDialog).getByRole("button", { name: "取消" }));
    expect(discardEdits).toHaveBeenCalledOnce();
    discardEdits.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
    const reopenedIssueDialog = await waitFor(() => screen.getByRole("dialog", { name: "编辑工单" }));
    expect(within(reopenedIssueDialog).getByText("existing.csv")).toBeTruthy();
    expect(within(reopenedIssueDialog).getByText("1")).toBeTruthy();
    expect(within(reopenedIssueDialog).queryByLabelText("编辑工单环境")).toBeNull();
    expect(within(reopenedIssueDialog).queryByLabelText("编辑工单服务")).toBeNull();
    expect(within(reopenedIssueDialog).queryByLabelText("编辑工单类型")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "切换调查范围" })).toBeNull();
    fireEvent.click(within(reopenedIssueDialog).getByRole("button", { name: "取消" }));

    const issueActions = document.querySelector(".issue-actions");
    expect(issueActions).toBeTruthy();
    // The fixture does not answer the session check; a failed check still offers the history.
    await waitFor(() => expect([...issueActions!.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["确认解决", "变更处理范围", "编辑工单", "历史会话"]));
    fireEvent.click(screen.getByRole("button", { name: "变更处理范围" }));
    const scopeDialog = await waitFor(() => screen.getByRole("dialog", { name: "变更处理范围" }));
    fireEvent.click(within(scopeDialog).getByLabelText("目标处理方式"));
    fireEvent.click(within(await screen.findByRole("listbox")).getByText("开发 · 缺陷修复"));
    await waitFor(() => expect(within(scopeDialog).getByLabelText("目标处理方式").closest(".ui-select")?.textContent).toContain("开发 · 缺陷修复"));
    fireEvent.click(within(scopeDialog).getByRole("button", { name: "预检变更" }));
    const scopePreview = await waitFor(() => within(scopeDialog).getByRole("region", { name: "范围变更预览" }));
    expect(scopePreview.classList.contains("scope-transition-preview")).toBe(true);
    expect(scopePreview.querySelectorAll(".scope-transition-repository").length).toBeGreaterThan(0);
    expect(scopePreview.querySelector(".issue-attachment-row")).toBeNull();
    expect(within(scopeDialog).getByText(/hotfix-issue-20260810-041/)).toBeTruthy();
    fireEvent.click(within(scopeDialog).getByRole("button", { name: "确认变更" }));
    const clientAfterConversion = await import("../data/client");
    await waitFor(() => expect(clientAfterConversion.applyIssueScopeTransition).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "变更处理范围" })).toBeNull());
    expect(screen.getByRole("button", { name: "变更处理范围" })).toBeTruthy();
    expect([...issueActions!.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["确认解决", "创建正式跟进", "变更处理范围", "编辑工单", "历史会话"]);
    fireEvent.click(screen.getByRole("button", { name: "创建正式跟进" }));
    const followUpDialog = await waitFor(() => screen.getByRole("dialog", { name: "创建正式跟进工单" }));
    expect((within(followUpDialog).getByLabelText("正式跟进标题") as HTMLInputElement).value).toBe("【正式跟进】客户导出的 CSV 缺少时区信息");
    expect(within(followUpDialog).getByText(/附件不会复制/)).toBeTruthy();
    fireEvent.click(within(followUpDialog).getByRole("button", { name: "取消" }));
    const scopeHistory = screen.getByRole("heading", { name: "处理历史" }).closest("section")!;
    expect(scopeHistory.textContent).toContain("Orders（正式 · 分析）→ Orders（开发 · 缺陷修复）");
    expect(scopeHistory.textContent).toContain("严欣");
    expect(screen.queryByRole("button", { name: "释放工作区" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑工单" }));
    const developmentEditor = await waitFor(() => screen.getByRole("dialog", { name: "编辑工单" }));
    expect(within(developmentEditor).queryByLabelText("编辑工单环境")).toBeNull();
    expect(within(developmentEditor).queryByLabelText("编辑工单服务")).toBeNull();
    expect(within(developmentEditor).queryByLabelText("编辑工单类型")).toBeNull();
    fireEvent.click(within(developmentEditor).getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "浏览工单代码" }));
    const developmentSource = await waitFor(() => screen.getByRole("region", { name: "ISSUE-20260810-041 code browser" }));
    expect(developmentSource.querySelector("iframe")).toBeNull();
    expect(within(developmentSource).getByRole("button", { name: "Source Control" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(developmentSource).getByRole("button", { name: "Agent panel" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(developmentSource).getByRole("button", { name: "Issue details" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(developmentSource).getByRole("button", { name: "Close code browser" }));
    const switchAccount = vi.spyOn(window, "confirm").mockReturnValueOnce(true);
    await chooseIdentity("刘宜展");
    await waitFor(() => expect(accountTrigger().getAttribute("title")).toContain("lyz@example.test"));
    expect(switchAccount).toHaveBeenCalledOnce();
    switchAccount.mockRestore();
    await waitFor(() => expect(within(screen.getByLabelText("工单队列")).getByText("ISSUE-20260810-038")).toBeTruthy());
    const retryButton = await waitFor(() => screen.getByRole("button", { name: "重试处理" }));
    fireEvent.click(retryButton);
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试处理" })).toBeNull());

    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    // One screen of period statistics without tabs; workspace storage is for administrators only.
    const metrics = within(await screen.findByRole("group", { name: "周期产出指标" }));
    expect(metrics.getByText("新增").parentElement?.textContent).toContain("3");
    expect(metrics.getByText("解决").parentElement?.textContent).toContain("0");
    expect(screen.getByRole("heading", { name: "个人处理情况" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "工作区存储" })).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "配置" }));
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "SRM" })).toBeTruthy());
    const servicePanel = document.querySelector(".service-panel") as HTMLElement;
    expect(screen.queryByRole("button", { name: /拖动排序/ })).toBeNull();
    expect(screen.queryByLabelText("选择服务")).toBeNull();
    expect(document.querySelector(".environment-panel")).toBeNull();
    expect(within(servicePanel).getByText("供应商关系管理服务。")).toBeTruthy();
    expect(servicePanel.textContent).toContain("develop");
    expect(servicePanel.textContent).toContain("sls");

    fireEvent.click(within(servicePanel).getByRole("button", { name: "编辑" }));
    const serviceDialog = await waitFor(() => screen.getByRole("dialog", { name: "编辑服务" }));
    expect(screen.queryByLabelText("服务类型")).toBeNull();
    expect(serviceDialog.textContent).toContain("环境部署");
    expect(within(serviceDialog).getByRole("button", { name: "展开部署2" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("部署 2 仓库 srm 分支")).toBeNull();
    fireEvent.click(within(serviceDialog).getByRole("button", { name: "展开部署2" }));
    await waitFor(() => expect(within(serviceDialog).getByRole("button", { name: "收起部署2" }).getAttribute("aria-expanded")).toBe("true"));
    expect(screen.getByLabelText("部署 2 环境").textContent).toContain("测试");
    expect(screen.getByLabelText("部署 2 能力").textContent).toContain("SLS");
    expect(screen.queryByLabelText("仓库别名 1")).toBeNull();
    const repositoryInput = screen.getByLabelText("关联仓库");
    fireEvent.click(repositoryInput);
    fireEvent.click(await screen.findByRole("option", { name: /git@example.com:team\/srm.git/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Updated repository/ }));
    fireEvent.keyDown(repositoryInput, { key: "Escape" });
    await waitFor(() => expect(repositoryInput.closest(".ui-select")?.textContent).toContain("Updated repository"));
    const branchInput = screen.getByLabelText(/部署 2 仓库 .* 分支/) as HTMLInputElement;
    branchInput.focus();
    for (const value of ["r", "re", "rel", "release/test"]) {
      fireEvent.input(branchInput, { target: { value } });
      expect(document.activeElement).toBe(branchInput);
      expect(branchInput.isConnected).toBe(true);
      expect(screen.getByLabelText("部署 2 仓库 Updated repository 分支")).toBe(branchInput);
      expect(branchInput.value).toBe(value);
    }
    expect(
      within(serviceDialog)
        .getAllByRole("checkbox")
        .map((item) => item.parentElement?.textContent),
    ).toEqual(["数据库", "DMS", "SLS"]);
    expect(within(serviceDialog).getByRole("checkbox", { name: "SLS", checked: true })).toBeTruthy();
    expect(within(serviceDialog).queryByRole("button", { name: "playwright" })).toBeNull();
    expect([...serviceDialog.querySelectorAll(".capability-settings-head code")].map((item) => item.textContent)).toEqual(["代码分支", "SLS"]);
    const projectInput = screen.getByLabelText("sls project 2");
    fireEvent.input(projectInput, { target: { value: "srm-updated" } });
    fireEvent.click(within(serviceDialog).getByRole("button", { name: "收起部署2" }));
    await waitFor(() => expect(screen.queryByLabelText("sls project 2")).toBeNull());
    fireEvent.click(within(serviceDialog).getByRole("button", { name: "展开部署2" }));
    expect(await screen.findByLabelText("sls project 2")).toHaveProperty("value", "srm-updated");
    const client = await import("../data/client");
    fireEvent.click(within(serviceDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const alert = within(serviceDialog).queryByRole("alert");
      if (alert) throw new Error(alert.textContent ?? "service save failed");
      expect(client.updateService).toHaveBeenCalled();
    });
    expect(vi.mocked(client.updateService).mock.calls.at(-1)?.[0]).toBe("srm");
    const savedService = vi.mocked(client.updateService).mock.calls.at(-1)?.[1];
    expect(savedService?.repositories[0]).toEqual({ alias: "repository-updated-repository", url: "git@example.test:team/updated.git" });
    expect(savedService?.deployments.map((row) => row.environmentKey)).toEqual(["test"]);
    expect(savedService?.deployments[0]?.repositoryBranches).toEqual([{ repositoryAlias: "repository-updated-repository", baseBranch: "release/test" }]);
    expect(savedService?.deployments[0]?.sls).toEqual({ region: "cn-test", project: "srm-updated", logstores: ["srm"], targets: [{ region: "cn-test", project: "srm-updated", logstores: ["srm"] }] });
    expect(savedService?.deployments[0]?.dms).toBeUndefined();
    expect(JSON.stringify(savedService)).not.toContain("db-secret");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑服务" })).toBeNull());
    expect(client.loadCatalog).toHaveBeenCalledTimes(2);
    expect(client.loadConfig).toHaveBeenCalledTimes(2);
    expect(client.loadUsers).toHaveBeenCalledTimes(1);
    expect(client.loadCurrentUser).toHaveBeenCalledTimes(1);
    expect(consoleWarning.mock.calls.flat().filter((message) => String(message).includes("STRICT_READ_UNTRACKED"))).toEqual([]);
  });

  test("multi-selects service repositories without aliases and synchronizes environment branches", async () => {
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    const panel = await waitFor(() => document.querySelector(".service-panel") as HTMLElement);
    fireEvent.click(await waitFor(() => within(panel).getByRole("button", { name: "添加" })));
    const dialog = await screen.findByRole("dialog", { name: "添加服务" });
    const selector = within(dialog).getByLabelText("关联仓库");
    await waitFor(() => expect(selector.getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: /git@example.com:team\/srm.git/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Updated repository/ }));
    fireEvent.keyDown(selector, { key: "Escape" });
    expect(within(dialog).queryByText("本服务别名")).toBeNull();
    fireEvent.click(await within(dialog).findByRole("button", { name: "展开部署2" }));
    const retained = await within(dialog).findByLabelText("部署 2 仓库 srm 分支");
    fireEvent.input(retained, { target: { value: "feature/keep" } });
    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: /Updated repository/ }));
    fireEvent.click(await screen.findByRole("option", { name: /git@example.com:team\/orders.git/ }));
    fireEvent.keyDown(selector, { key: "Escape" });
    await waitFor(() => expect(within(dialog).getByLabelText("部署 2 仓库 srm 分支")).toHaveProperty("value", "feature/keep"));
    expect(within(dialog).getByLabelText("部署 2 仓库 orders 分支")).toHaveProperty("value", "main");
    expect(within(dialog).queryByLabelText("部署 2 仓库 Updated repository 分支")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(within(panel).queryByRole("button", { name: "管理仓库" })).toBeNull();
  });

  test("derives the readonly development baseline from production and retains the description editor", async () => {
    render(() => <App initialView="configuration" />);
    expect(screen.queryByRole("tab", { name: "环境" })).toBeNull();
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Orders" }));
    const panel = document.querySelector(".service-panel") as HTMLElement;
    await waitFor(() => expect(within(panel).getByRole("tab", { name: "Orders" }).getAttribute("aria-selected")).toBe("true"));
    expect(panel.querySelector(".service-repositories")).toBeTruthy();
    expect(panel.querySelector(".service-environment-card")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    const description = within(dialog).getByLabelText("项目描述");
    fireEvent.input(description, { target: { value: "开发时查询正式订单，测试时查询测试日志。" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署1" }));
    expect((await within(dialog).findByLabelText("orders 开发基线")).textContent).toBe("main");
    expect(within(dialog).queryByLabelText("部署 1 仓库 orders 分支")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署3" }));
    fireEvent.input(await within(dialog).findByLabelText("部署 3 仓库 orders 分支"), { target: { value: "release/current" } });
    await waitFor(() => expect(within(dialog).getByLabelText("orders 开发基线").textContent).toBe("release/current"));
    expect(within(dialog).queryByLabelText("redis host 2")).toBeNull();
    const developmentRow = within(dialog).getByLabelText("部署 1 能力").closest(".service-deployment-row") as HTMLElement;
    expect(within(developmentRow).queryByRole("button", { name: "dms" })).toBeNull();
    expect(within(dialog).getByLabelText("部署 1 能力").textContent).toContain("查询继承正式/测试");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  });

  test("clears service target drafts when the selected identity changes", async () => {
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    const panel = document.querySelector(".service-panel") as HTMLElement;
    fireEvent.click(await within(panel).findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    await fireEvent.click(await within(dialog).findByRole("checkbox", { name: "DMS" }));
    const target = await within(dialog).findByLabelText("dms database 2-1");
    fireEvent.input(target, { target: { value: "old_identity_schema" } });
    // The edited draft is unsaved, so switching asks first.
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await chooseIdentity("刘宜展");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑服务" })).toBeNull());
    expect(confirm).toHaveBeenCalledOnce();
    expect(target.isConnected).toBe(false);
    fireEvent.click(within(panel).getByRole("button", { name: "编辑" }));
    const currentDialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(currentDialog).getByRole("button", { name: "展开部署2" }));
    await fireEvent.click(await within(currentDialog).findByRole("checkbox", { name: "DMS" }));
    expect(await within(currentDialog).findByLabelText("dms database 2-1")).toHaveProperty("value", "");
  });

  for (const outcome of ["success", "failure"] as const)
    test(`ignores an old identity's service-save ${outcome} after a new editor opens`, async () => {
      const client = await import("../data/client");
      let finish!: () => void;
      vi.mocked(client.updateService).mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = outcome === "success" ? resolve : () => reject(new Error("old_service_save_failed"));
          }),
      );
      render(() => <App initialView="configuration" />);
      try {
        await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
        const panel = document.querySelector(".service-panel") as HTMLElement;
        fireEvent.click(await within(panel).findByRole("button", { name: "编辑" }));
        const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
        const save = within(dialog).getByRole("button", { name: "保存" });
        await waitFor(() => expect(save).toHaveProperty("disabled", false));
        fireEvent.click(save);
        await waitFor(() => expect(finish).toBeTypeOf("function"));
        await chooseIdentity("刘宜展");
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑服务" })).toBeNull());
        fireEvent.click(within(panel).getByRole("button", { name: "编辑" }));
        const current = await screen.findByRole("dialog", { name: "编辑服务" });
        fireEvent.input(within(current).getByLabelText("服务名称"), { target: { value: "new identity draft" } });
        finish();
        await settle();
        expect(screen.getByRole("dialog", { name: "编辑服务" })).toBe(current);
        expect(within(current).getByLabelText("服务名称")).toHaveProperty("value", "new identity draft");
        expect(screen.queryByText("old_service_save_failed")).toBeNull();
      } finally {
        finish?.();
      }
    });

  test("shows developer configuration credentials and removes them when switching to a product user", async () => {
    const client = await import("../data/client");
    const users = await client.loadUsers();
    vi.mocked(client.loadUsers).mockResolvedValueOnce([...users, { subject: "viewer", name: "Viewer", email: "viewer@example.test", role: "product" }]);
    const loadDescription = vi.mocked(client.loadServiceConfigurationDescription).getMockImplementation()!;
    vi.mocked(client.loadServiceConfigurationDescription).mockResolvedValue({
      context: "### 测试环境\n\n#### MySQL\n\n| 配置项 | 值 |\n| --- | --- |\n| 密码 | <code>synthetic-private-password</code> |",
    });
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await screen.findByText("synthetic-private-password");
    expect(document.querySelector(".service-description table")).toBeTruthy();
    await chooseIdentity("Viewer");
    await waitFor(() => expect(screen.queryByText("synthetic-private-password")).toBeNull());
    const panel = document.querySelector(".service-panel") as HTMLElement;
    expect(within(panel).getByRole("button", { name: "编辑" })).toHaveProperty("disabled", true);
    expect(within(panel).getByRole("button", { name: "添加" })).toHaveProperty("disabled", true);
    vi.mocked(client.loadServiceConfigurationDescription).mockImplementation(loadDescription);
  });

  test("copies application MCP configurations for JSON clients, VS Code and Codex", async () => {
    const clipboard = await import("../ui/clipboard");
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue();
    render(() => <App initialView="configuration" />);
    const tabs = screen.getByRole("tablist", { name: "配置分类" });
    expect(within(tabs).getAllByRole("tab").at(-1)?.textContent).toBe("参数");
    fireEvent.click(within(tabs).getByRole("tab", { name: "端点" }));
    const panel = await screen.findByRole("region", { name: "端点说明" });
    const connection = { type: "http", url: `${window.location.origin}/mcp`, headers: { "X-Issue-Pilot-Subject": "fixture-user" } };
    const preview = () => within(panel).getByLabelText("MCP 客户端配置").textContent!;
    await waitFor(() => expect(JSON.parse(preview())).toEqual({ mcpServers: { "issue-pilot": connection } }));
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await waitFor(() => expect(copy).toHaveBeenLastCalledWith(preview()));
    expect(await within(panel).findByRole("button", { name: "已复制配置" })).toBeTruthy();
    const clients = within(panel).getByRole("radiogroup", { name: "接入客户端" });
    fireEvent.click(within(clients).getByRole("radio", { name: "VS Code" }));
    await waitFor(() => expect(JSON.parse(preview())).toEqual({ servers: { "issue-pilot": connection } }));
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await waitFor(() => expect(copy).toHaveBeenLastCalledWith(preview()));
    fireEvent.click(within(clients).getByRole("radio", { name: "Codex" }));
    await waitFor(() => expect(preview()).toBe(`[mcp_servers.issue-pilot]\nurl = "${window.location.origin}/mcp"\nhttp_headers = { "X-Issue-Pilot-Subject" = "fixture-user" }`));
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await waitFor(() => expect(copy).toHaveBeenLastCalledWith(preview()));
    expect(within(panel).queryByRole("button", { name: "复制地址" })).toBeNull();
    expect(await within(panel).findByText("issue_get")).toBeTruthy();
    expect(within(panel).getByText("Read Issue details")).toBeTruthy();
    expect(within(panel).queryByLabelText("搜索端点工具")).toBeNull();
    expect(within(panel).queryByText("完整输入格式")).toBeNull();
  });

  test("updates copied MCP identity when the selected user changes", async () => {
    const clipboard = await import("../ui/clipboard");
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue();
    render(() => <App initialView="configuration" />);
    fireEvent.click(screen.getByRole("tab", { name: "端点" }));
    const panel = await screen.findByRole("region", { name: "端点说明" });
    await within(panel).findByLabelText("MCP 客户端配置");
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await within(panel).findByRole("button", { name: "已复制配置" });
    await chooseIdentity("刘宜展");
    await waitFor(() => expect(within(panel).getByLabelText("MCP 客户端配置").textContent).toContain('"X-Issue-Pilot-Subject": "second-user"'));
    expect(within(panel).queryByRole("button", { name: "已复制配置" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await waitFor(() => expect(JSON.parse(copy.mock.calls.at(-1)![0]).mcpServers["issue-pilot"].headers).toEqual({ "X-Issue-Pilot-Subject": "second-user" }));
  });

  test("keeps the MCP configuration available after copy failure and allows retry", async () => {
    const client = await import("../data/client");
    const clipboard = await import("../ui/clipboard");
    const copy = vi.spyOn(clipboard, "copyText").mockRejectedValueOnce(new Error("clipboard_write_failed")).mockResolvedValue();
    render(() => <App initialView="configuration" />);
    fireEvent.click(screen.getByRole("tab", { name: "端点" }));
    const panel = await screen.findByRole("region", { name: "端点说明" });
    const preview = await within(panel).findByLabelText("MCP 客户端配置");
    const requests = vi.mocked(client.loadApplicationEndpoints).mock.calls.length;
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("手动复制");
    expect(within(panel).getByLabelText("MCP 客户端配置").textContent).toBe(preview.textContent);
    fireEvent.click(within(panel).getByRole("button", { name: "复制配置" }));
    await within(panel).findByRole("button", { name: "已复制配置" });
    expect(within(panel).queryByRole("alert")).toBeNull();
    expect(copy).toHaveBeenCalledTimes(2);
    expect(vi.mocked(client.loadApplicationEndpoints).mock.calls.length).toBe(requests);
  });

  test("edits wildcard logstores and saves only actual SLS scope fields", async () => {
    const client = await import("../data/client");
    const configuration = structuredClone(await client.loadConfig());
    const deployment = configuration.services[0]!.deployments[0]!;
    const primary = { region: "cn-test", project: "srm-test", logstores: ["srm"] };
    const secondary = { region: "cn-other", project: "gateway-prod", logstores: ["requests"] };
    deployment.sls = { ...deployment.sls!, targets: [primary, secondary] };
    vi.mocked(client.loadConfig).mockResolvedValueOnce(configuration);
    vi.mocked(client.updateService).mockClear();
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await screen.findByRole("tablist", { name: "服务列表" });
    fireEvent.click(document.querySelector(".service-title button")!);
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    const project = await within(dialog).findByLabelText("sls project 2");
    expect(within(dialog).queryByText("目标名称")).toBeNull();
    expect(within(dialog).queryByLabelText("sls name 2-1")).toBeNull();
    await fireEvent.input(project, { target: { value: "srm-updated" } });
    await fireEvent.input(within(dialog).getByLabelText("sls logstore 2"), { target: { value: "*" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "收起部署2" }));
    await waitFor(() => expect(within(dialog).queryByLabelText("sls project 2")).toBeNull());
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    expect(await within(dialog).findByLabelText("sls project 2")).toHaveProperty("value", "srm-updated");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.updateService).toHaveBeenCalled());
    const saved = vi.mocked(client.updateService).mock.calls.at(-1)![1];
    const sls = saved.deployments.find((row) => row.environmentKey === "test")?.sls;
    expect(sls?.targets).toEqual([{ ...primary, project: "srm-updated", logstores: ["*"] }, secondary]);
    expect(sls).not.toHaveProperty("credentialUpdate");
  });

  test("edits DMS and SLS targets consistently while preserving credentials and resolved bindings", async () => {
    const client = await import("../data/client");
    const configuration = structuredClone(await client.loadConfig());
    const deployment = configuration.services[0]!.deployments[0]!;
    const database = { instanceAlias: "SRM", schemaName: "srm", instanceId: "i1", instanceHost: "db.example.test", instancePort: "3306", databaseId: "42" };
    const target = { region: "cn-test", project: "srm-test", logstores: ["srm"] };
    deployment.capabilities.push("dms");
    deployment.dms = { databases: [database, { ...database, instanceAlias: "OTHER", schemaName: "other", databaseId: "43" }] };
    deployment.sls = { ...deployment.sls!, targets: [target, { ...target, project: "gateway-test" }] };
    vi.mocked(client.loadConfig).mockResolvedValueOnce(configuration);
    vi.mocked(client.updateService).mockClear();
    vi.mocked(client.resolveDmsScope).mockClear();
    render(() => <App initialView="configuration" />);
    fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await screen.findByRole("tablist", { name: "服务列表" });
    fireEvent.click(document.querySelector(".service-title button")!);
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    for (const capability of ["DMS", "SLS"]) {
      const group = await within(dialog).findByRole("group", { name: `${capability} 配置` });
      expect(within(group).queryByRole("region", { name: `${capability} 连接凭证` })).toBeNull();
      const targets = within(group).getByRole("region", { name: `${capability} 查询目标` });
      expect(within(targets).getByRole("button", { name: `添加 ${capability} 目标` }).textContent).toBe("添加目标");
      fireEvent.click(within(targets).getByRole("button", { name: `移除 ${capability} 2 2` }));
      await waitFor(() => expect(within(targets).getByRole("button", { name: `移除 ${capability} 2 1` })).toHaveProperty("disabled", true));
    }
    expect(within(dialog).queryByLabelText("sls AccessKey Secret 2")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "收起部署2" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "展开部署2" }));
    expect(await within(dialog).findByLabelText("dms database 2-1")).toHaveProperty("value", "srm");
    expect(within(dialog).queryByLabelText("dms database 2-2")).toBeNull();
    expect(within(dialog).queryByLabelText("sls name 2-2")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.updateService).toHaveBeenCalledOnce());
    const saved = vi.mocked(client.updateService).mock.calls[0]![1].deployments.find((row) => row.environmentKey === "test")!;
    expect(saved.dms?.databases).toEqual([database]);
    expect(saved.dms).not.toHaveProperty("credentialUpdate");
    expect(saved.sls?.targets).toEqual([target]);
    expect(saved.sls).not.toHaveProperty("credentialUpdate");
    expect(client.resolveDmsScope).not.toHaveBeenCalled();
  });

  test("validates every SLS target before saving instead of only the first", async () => {
    const client = await import("../data/client");
    const configuration = structuredClone(await client.loadConfig());
    const deployment = configuration.services[0]!.deployments[0]!;
    deployment.sls = { ...deployment.sls!, targets: [{ region: "cn-test", project: "srm-test", logstores: ["srm"] }] };
    vi.mocked(client.loadConfig).mockResolvedValueOnce(configuration);
    vi.mocked(client.updateService).mockClear();
    render(() => <App initialView="configuration" />);
    fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await screen.findByRole("tablist", { name: "服务列表" });
    fireEvent.click(document.querySelector(".service-title button")!);
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    const group = await within(dialog).findByRole("group", { name: "SLS 配置" });
    fireEvent.click(within(group).getByRole("button", { name: "添加 SLS 目标" }));
    await waitFor(() => expect(within(group).getByRole("button", { name: "移除 SLS 2 2" })).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("请填写全部 SLS 日志目标");
    expect(client.updateService).not.toHaveBeenCalled();
    for (const [field, value] of [
      ["region", "cn-other"],
      ["project", "gateway-test"],
      ["logstores", "gateway"],
    ]) {
      await fireEvent.input(within(group).getByLabelText(`sls ${field} 2-2`), { target: { value } });
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.updateService).toHaveBeenCalledOnce());
    const targets = vi.mocked(client.updateService).mock.calls[0]![1].deployments.find((row) => row.environmentKey === "test")?.sls?.targets;
    expect(targets).toEqual([
      { region: "cn-test", project: "srm-test", logstores: ["srm"] },
      { region: "cn-other", project: "gateway-test", logstores: ["gateway"] },
    ]);
    expect(targets?.every((scope) => !("name" in scope))).toBe(true);
  });

  test("shows the upstream DMS rate limit while resolving a database", async () => {
    const client = await import("../data/client");
    const configuration = structuredClone(await client.loadConfig());
    const deployment = configuration.services[0]!.deployments[0]!;
    deployment.capabilities.push("dms");
    deployment.dms = { databases: [{ instanceAlias: "SRM", schemaName: "srm", instanceId: "i1", instanceHost: "db.example.test", instancePort: "3306", databaseId: "42" }] };
    vi.mocked(client.loadConfig).mockResolvedValueOnce(configuration);
    vi.mocked(client.resolveDmsScope).mockRejectedValueOnce(new Error("dms_mcp_http_429"));
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await screen.findByRole("tablist", { name: "服务列表" });
    fireEvent.click(document.querySelector(".service-title button")!);
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    fireEvent.input(await within(dialog).findByLabelText("dms database 2-1"), { target: { value: "changed_schema" } });
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("请求被限流（HTTP 429）"));
  });

  test("keeps resolved DMS bindings and edits only service targets", async () => {
    const client = await import("../data/client");
    const configuration = structuredClone(await client.loadConfig());
    const service = configuration.services[0]!;
    const deployment = service.deployments[0]!;
    deployment.capabilities.push("dms");
    deployment.dms = { databases: [{ instanceAlias: "SRM", schemaName: "srm", instanceId: "i1", instanceHost: "db.example.test", instancePort: "3306", databaseId: "42" }] };
    vi.mocked(client.loadConfig).mockResolvedValueOnce(configuration);
    vi.mocked(client.updateService).mockClear();
    vi.mocked(client.resolveDmsScope).mockClear();
    render(() => <App initialView="configuration" />);
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    const panel = await screen.findByRole("tablist", { name: "服务列表" });
    await waitFor(() => expect(within(panel).getByRole("tab", { name: "SRM" })).toBeTruthy());
    fireEvent.click(document.querySelector(".service-title button")!);
    const dialog = await screen.findByRole("dialog", { name: "编辑服务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
    expect(within(dialog).queryByLabelText("dms Token 2")).toBeNull();
    expect(within(dialog).queryByLabelText("dms 地址 2")).toBeNull();
    await waitFor(() => expect(within(dialog).getByText("数据库范围已确认")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.updateService).toHaveBeenCalled());
    const saved = vi.mocked(client.updateService).mock.calls.at(-1)![1];
    const dms = saved.deployments.find((row) => row.environmentKey === "test")?.dms;
    expect(dms?.databases[0]?.databaseId).toBe("42");
    expect(dms).not.toHaveProperty("credentialUpdate");
    expect(client.resolveDmsScope).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑服务" })).toBeNull());
  });

  test("能力 lists MCP connections apart from the 端点 page, not the retired capability switches", async () => {
    render(() => <App initialView="configuration" />);
    fireEvent.click(await screen.findByRole("tab", { name: "能力" }));
    expect(await screen.findByRole("region", { name: "MCP" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "端点说明" })).toBeNull();
    expect(screen.queryByRole("region", { name: "能力管理" })).toBeNull();
  });

  test("sorts repositories by their address directories without rendering group headings", async () => {
    const client = await import("../data/client");
    const now = new Date().toISOString();
    const urls = ["git@example.test:team/sub/z.git", "git@example.test:team/z.git", "git@example.test:team/sub/a.git", "git@example.test:team/a.git"];
    const loadRepositories = vi.mocked(client.loadRepositories),
      original = loadRepositories.getMockImplementation()!;
    loadRepositories.mockResolvedValue(
      urls.map((url, index) => ({ id: `repo-${index}`, revision: 0, name: `Repository ${3 - index}`, url, group: "other", createdAt: now, updatedAt: now, services: [] })),
    );
    try {
      render(() => <App initialView="configuration" />);
      fireEvent.click(await screen.findByRole("tab", { name: "仓库" }));
      const panel = await screen.findByRole("region", { name: "仓库管理" });
      // None of these repositories is used by a service, so show them all.
      fireEvent.click(await within(panel).findByRole("radio", { name: /^全部/ }));
      await within(panel).findByText("git@example.test:team/sub/z.git");
      expect(panel.querySelector(".repository-catalog-group")).toBeNull();
      expect([...panel.querySelectorAll(".settings-table tbody tr td:nth-child(2) code")].map((row) => row.textContent)).toEqual([
        "git@example.test:team/a.git",
        "git@example.test:team/z.git",
        "git@example.test:team/sub/a.git",
        "git@example.test:team/sub/z.git",
      ]);
    } finally {
      loadRepositories.mockImplementation(original);
    }
  });

  test("shows repository names, addresses, usage and developer maintenance controls", async () => {
    render(() => <App initialView="configuration" />);
    fireEvent.click(await screen.findByRole("tab", { name: "仓库" }));
    const panel = await screen.findByRole("region", { name: "仓库管理" });
    await within(panel).findByText("git@example.com:team/srm.git");
    expect(within(panel).getByRole("button", { name: "登记仓库" })).toBeTruthy();
    expect(within(panel).getAllByRole("button", { name: "编辑" }).length).toBeGreaterThan(0);
    expect(within(panel).queryByText("引用服务")).toBeNull();
    expect(within(panel).queryByText("操作")).toBeNull();
    expect(within(panel).queryByText(/修改后重启生效/)).toBeNull();
  });

  test("repository usage can select the same service again after a manual service Tab change", async () => {
    render(() => <App initialView="configuration" />);
    const categories = await screen.findByRole("tablist", { name: "配置分类" });
    fireEvent.click(within(categories).getByRole("tab", { name: "仓库" }));
    const repositories = await screen.findByRole("region", { name: "仓库管理" });
    fireEvent.click(await within(repositories).findByRole("button", { name: "SRM" }));
    const services = await screen.findByRole("tablist", { name: "服务列表" });
    await waitFor(() => expect(within(services).getByRole("tab", { name: "SRM" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.click(within(services).getByRole("tab", { name: "Orders" }));
    await waitFor(() => expect(within(services).getByRole("tab", { name: "Orders" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.click(within(categories).getByRole("tab", { name: "仓库" }));
    fireEvent.click(await screen.findByRole("button", { name: "SRM" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "SRM" }).getAttribute("aria-selected")).toBe("true"));
  });

  test("skip navigation focuses the workspace without changing the current URL", async () => {
    render(() => <App initialView="configuration" />);
    const link = await screen.findByRole("link", { name: "跳到主要内容" });
    const content = document.getElementById("app-content");
    const location = window.location.href;
    fireEvent.click(link);
    await waitFor(() => expect(document.activeElement).toBe(content));
    expect(window.location.href).toBe(location);
    expect(screen.getByRole("tablist", { name: "配置分类" })).toBeTruthy();
  });

  test("loads only visited settings categories and retains personnel filters across navigation", async () => {
    const client = await import("../data/client");
    for (const mock of [client.loadConfig, client.loadRepositories, client.loadApplicationEndpoints, client.loadServiceConfigurationDescription, client.loadManagedUsers]) vi.mocked(mock).mockClear();
    render(() => <App initialView="configuration" />);
    const credentials = await screen.findByRole("region", { name: "我的凭证" });
    await within(credentials).findByText("模型 API Key");
    const members = await screen.findByRole("region", { name: "人员管理" });
    await within(members).findByText("严欣");
    // The users panel shows the shared model group, so it reads the configuration once.
    await waitFor(() => expect(client.loadConfig).toHaveBeenCalledTimes(1));
    expect(client.loadRepositories).not.toHaveBeenCalled();
    expect(client.loadApplicationEndpoints).not.toHaveBeenCalled();
    expect(client.loadServiceConfigurationDescription).not.toHaveBeenCalled();
    const search = within(members).getByLabelText("搜索人员");
    await fireEvent.input(search, { target: { value: "严欣" } });
    const list = within(screen.getByRole("tablist", { name: "配置分类" }));
    const users = list.getByRole("tab", { name: "用户" });
    const repositories = list.getByRole("tab", { name: "仓库" });
    expect(list.getAllByRole("tab").filter((tab) => tab.tabIndex === 0)).toEqual([users]);
    users.focus();
    // The sections are a vertical list on the left.
    fireEvent.keyDown(users, { key: "ArrowDown" });
    expect(document.activeElement).toBe(repositories);
    await screen.findByRole("button", { name: "登记仓库" });
    await waitFor(() => expect(client.loadRepositories).toHaveBeenCalledTimes(1));
    expect(client.loadConfig).toHaveBeenCalledTimes(1);
    expect(client.loadApplicationEndpoints).not.toHaveBeenCalled();
    expect(list.getAllByRole("tab").filter((tab) => tab.tabIndex === 0)).toEqual([repositories]);
    fireEvent.keyDown(repositories, { key: "Home" });
    await waitFor(() => expect(users.getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(users);
    expect(screen.getByLabelText("搜索人员")).toBe(search);
    expect(search).toHaveProperty("value", "严欣");
    expect(client.loadManagedUsers).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("tab", { name: "端点" }));
    await screen.findByLabelText("MCP 客户端配置");
    expect(client.loadApplicationEndpoints).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("tab", { name: "服务" }));
    await screen.findByRole("tab", { name: "SRM" });
    expect(client.loadConfig).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(client.loadRepositories).toHaveBeenCalledTimes(2));
  });

  test("shows four personal credentials followed by personnel management", async () => {
    render(() => <App initialView="configuration" />);
    const tabs = await screen.findByRole("tablist", { name: "配置分类" });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["用户", "仓库", "服务", "能力", "端点", "参数"]);
    const credentials = await screen.findByRole("region", { name: "我的凭证" });
    await within(credentials).findByText("模型 API Key");
    expect(within(credentials).getByText("SSH Key")).toBeTruthy();
    expect(within(credentials).getByText("SLS")).toBeTruthy();
    expect(within(credentials).getByText("DMS")).toBeTruthy();
    expect(within(credentials).queryByText("钉钉")).toBeNull();
    expect(screen.getByRole("region", { name: "人员管理" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "添加用户" })).toBeNull();
  });

  test("asks before leaving 配置 with unsaved parameters", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ ...(await client.loadCurrentUser()), isAdmin: true });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(() => <App initialView="configuration" />);
    fireEvent.click(await screen.findByRole("tab", { name: "参数" }));
    const field = await screen.findByLabelText("同时运行的工单");
    const stored = await client.loadApplicationParameters();
    await waitFor(() => expect(field).toHaveProperty("value", String(stored.values.maxConcurrentIssues)));
    await fireEvent.input(field, { target: { value: "3" } });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    expect(confirm).toHaveBeenCalledOnce();
    await settle();
    expect(screen.getByRole("radio", { name: "配置" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByLabelText("同时运行的工单")).toHaveProperty("value", "3");
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    await waitFor(() => expect(screen.queryByLabelText("同时运行的工单")).toBeNull());
    // The discarded draft no longer guards navigation.
    fireEvent.click(screen.getByRole("radio", { name: "工单" }));
    await waitFor(() => expect(screen.getByLabelText("工单队列")).toBeTruthy());
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  test("retries the initial configuration request in place", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadConfig).mockClear();
    vi.mocked(client.loadConfig).mockRejectedValueOnce(new Error("configuration_unavailable"));
    const view = render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());

    fireEvent.click(screen.getByRole("radio", { name: "配置" }));
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    const alert = await waitFor(() => screen.getByRole("alert"));
    expect(alert.textContent).toContain("configuration_unavailable");
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(client.loadConfig).toHaveBeenCalledTimes(2));
    await fireEvent.click(await screen.findByRole("tab", { name: "服务" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "SRM" })).toBeTruthy());
    view.unmount();
  });

  test("shows workspace storage on the home page to administrators", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ ...(await client.loadCurrentUser()), isAdmin: true });
    render(() => <App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "工作区存储" })).toBeTruthy());
    expect(await screen.findByText("每 15 分钟自动检查 · 已解决保留 7 天")).toBeTruthy();
    expect(screen.getByText("20.0 GB")).toBeTruthy();
    expect(screen.getByText("解决后纳入")).toBeTruthy();
    expect(screen.getByText("仓库目录缺失")).toBeTruthy();
    expect(screen.getByText("仓库记录不完整或混合")).toBeTruthy();
    expect(screen.getByText("仓库路径不一致")).toBeTruthy();
    expect(screen.getByText("仓库目录名冲突")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新采样" })).toBeTruthy();
  });

  test("renders Issue statistics while Workspace inspection is pending and aborts it on navigation", async () => {
    const { loadWorkspaceStats, loadCurrentUser } = await import("../data/client");
    vi.mocked(loadCurrentUser).mockResolvedValueOnce({ ...(await loadCurrentUser()), isAdmin: true });
    let workspaceSignal: AbortSignal | undefined;
    vi.mocked(loadWorkspaceStats).mockImplementationOnce(
      (signal) =>
        new Promise((_resolve, reject) => {
          workspaceSignal = signal;
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        }),
    );
    const view = render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());

    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    await screen.findByRole("group", { name: "周期产出指标" });
    const workspaceSection = await waitFor(() => screen.getByRole("heading", { name: "工作区存储" }).closest("section"));
    expect(workspaceSection?.getAttribute("aria-busy")).toBe("true");

    fireEvent.click(screen.getByRole("radio", { name: "工单" }));
    await waitFor(() => expect(workspaceSignal?.aborted).toBe(true));
    view.unmount();
  });

  test("keeps the queue scope when the Issue view remounts", async () => {
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(queueScope()).toBeTruthy());
    await selectQueueScope("全部");
    await waitFor(() => expect(queueScope().textContent).toContain("全部"));
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    await waitFor(() => expect(screen.queryByLabelText("工单队列")).toBeNull());
    fireEvent.click(screen.getByRole("radio", { name: "工单" }));
    await waitFor(() => expect(queueScope().textContent).toContain("全部"));
  });

  test("opens the details pane again when the selected Issue is tapped in the narrow-screen list", async () => {
    render(() => <App initialView="issues" />);
    await screen.findByRole("heading", { name: "结算页提交后订单状态未刷新" });
    const content = document.getElementById("app-content")!;
    expect(content.dataset.pane).toBe("details");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "工单视图" })).getByRole("radio", { name: "列表" }));
    await waitFor(() => expect(content.dataset.pane).toBe("queue"));
    fireEvent.click(within(screen.getByLabelText("工单队列")).getByText("ISSUE-20260810-042"));
    await waitFor(() => expect(content.dataset.pane).toBe("details"));
  });

  test("starts product users on the Issues they reported and keeps each queue's own scope", async () => {
    const client = await import("../data/client");
    vi.mocked(client.loadCurrentUser).mockResolvedValueOnce({ subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "product", identityLocked: false });
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(queueScope().textContent).toContain("我报告的"));
    const queue = screen.getByLabelText("工单队列");
    await within(queue).findByText("ISSUE-20260810-041");
    // Another person reported this one; product users see it under 全部.
    expect(within(queue).queryByText("ISSUE-20260810-038")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "版本" }));
    await waitFor(() => expect(queueScope().textContent).toContain("全部"));
    fireEvent.click(screen.getByRole("radio", { name: "工单" }));
    await waitFor(() => expect(queueScope().textContent).toContain("我报告的"));
  });

  test("switches the queue between the Issue list and the version tree from the 版本 navigation", async () => {
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    await within(queue).findByRole("list", { name: "工单" });
    fireEvent.click(screen.getByRole("radio", { name: "版本" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "版本" }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByRole("radio", { name: "工单" }).getAttribute("aria-checked")).toBe("false");
    // The fixtures have no versions; the tree replaces the flat list and offers a new version to the developer.
    expect(await within(queue).findByText("没有匹配的版本")).toBeTruthy();
    expect(within(queue).queryByRole("list", { name: "工单" })).toBeNull();
    // The tree starts from every version, and the empty detail pane says where to choose one.
    expect(queueScope().textContent).toContain("全部");
    expect(await screen.findByText("从左侧选择版本")).toBeTruthy();
    expect(within(queue).getByRole("button", { name: "新建版本" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "工单" }));
    await within(queue).findByRole("list", { name: "工单" });
    expect(within(queue).getByRole("button", { name: "新建工单" })).toBeTruthy();
    expect(screen.getByLabelText("工单队列")).toBe(queue);
  });

  test("opens a linked version child in the 版本 tree and a linked ordinary Issue back in the 工单 list", async () => {
    const client = await import("../data/client");
    const ordinary = (await client.getIssue("ISSUE-20260810-038"))!;
    const main = { ...ordinary, id: "ISSUE-20261201-001", title: "v8.6.0", versionName: "v8.6.0", type: "feature_development" as const, environmentKey: "dev", revision: "main:1" };
    const child = { ...ordinary, id: "ISSUE-20261201-002", title: "入库单批量审核", parentId: main.id, type: "feature_development" as const, environmentKey: "dev", revision: "child:1" };
    child.relatedIssues = [{ ...ordinary, workspaceStatus: ordinary.workspace.status, agentRunning: false, resolvedAt: null }];
    const existing = [...(await issueFeed.summaries()), main, child];
    const summaries = issueFeed.summaries.getMockImplementation()!,
      getIssue = vi.mocked(client.getIssue).getMockImplementation()!;
    issueFeed.summaries.mockImplementation(async () => structuredClone(existing));
    vi.mocked(client.getIssue).mockImplementation(async (id: string) => structuredClone(id === main.id ? main : id === child.id ? child : await getIssue(id)));
    window.history.replaceState(null, "", `/?issue=${child.id}`);
    try {
      render(() => <App initialView="issues" />);
      await screen.findByRole("heading", { name: child.title });
      await waitFor(() => expect(screen.getByRole("radio", { name: "版本" }).getAttribute("aria-checked")).toBe("true"));
      const tree = await within(screen.getByLabelText("工单队列")).findByRole("list", { name: "版本" });
      await waitFor(() => expect(within(tree).getByText(child.title).closest('[role="listitem"]')?.getAttribute("aria-current")).toBe("true"));
      fireEvent.click(await screen.findByRole("link", { name: `打开关联工单 ${ordinary.id}` }));
      await screen.findByRole("heading", { name: ordinary.title });
      await waitFor(() => expect(screen.getByRole("radio", { name: "工单" }).getAttribute("aria-checked")).toBe("true"));
      const list = await within(screen.getByLabelText("工单队列")).findByRole("list", { name: "工单" });
      expect(within(list).queryByText(child.title)).toBeNull();
      expect(within(list).queryByText(main.title)).toBeNull();
    } finally {
      issueFeed.summaries.mockImplementation(summaries);
      vi.mocked(client.getIssue).mockImplementation(getIssue);
    }
  });

  test("opens the 版本 tree when a home count holds only version Issues", async () => {
    const client = await import("../data/client");
    const ordinary = (await client.getIssue("ISSUE-20260810-038"))!;
    const main = { ...ordinary, id: "ISSUE-20261201-001", title: "v8.6.0", versionName: "v8.6.0", workspaceStatus: "ready" as const, revision: "main:1" };
    const child = { ...ordinary, id: "ISSUE-20261201-002", title: "入库单批量审核", parentId: main.id, status: "pending" as const, workspaceStatus: "ready" as const, revision: "child:1" };
    const existing = [...(await issueFeed.summaries()).filter((issue) => issue.status !== "pending"), main, child];
    const summaries = issueFeed.summaries.getMockImplementation()!,
      getIssue = vi.mocked(client.getIssue).getMockImplementation()!;
    issueFeed.summaries.mockImplementation(async () => structuredClone(existing));
    vi.mocked(client.getIssue).mockImplementation(async (id: string) => structuredClone(id === main.id ? main : id === child.id ? child : await getIssue(id)));
    try {
      render(() => <App />);
      const pending = await waitFor(() => {
        const button = within(screen.getByRole("region", { name: "当前运营状态" })).getByRole("button", { name: /^待确认/ });
        expect(button.querySelector("strong")?.textContent).toBe("1");
        return button;
      });
      fireEvent.click(pending);
      await waitFor(() => expect(screen.getByRole("radio", { name: "版本" }).getAttribute("aria-checked")).toBe("true"));
      const tree = await within(screen.getByLabelText("工单队列")).findByRole("list", { name: "版本" });
      await within(tree).findByText(child.title);
      expect(within(screen.getByLabelText("工单队列")).getByLabelText("按状态筛选").textContent).toContain("待确认");
    } finally {
      issueFeed.summaries.mockImplementation(summaries);
      vi.mocked(client.getIssue).mockImplementation(getIssue);
    }
  });

  test("waits for the current user before selecting an Issue", async () => {
    const client = await import("../data/client");
    const getIssue = vi.mocked(client.getIssue);
    getIssue.mockClear();
    let resolveCurrentUser!: (user: Awaited<ReturnType<typeof client.loadCurrentUser>>) => void;
    const currentUser = new Promise<Awaited<ReturnType<typeof client.loadCurrentUser>>>((resolve) => {
      resolveCurrentUser = resolve;
    });
    vi.mocked(client.loadCurrentUser).mockImplementationOnce(() => currentUser);

    render(() => <App initialView="issues" />);

    await waitFor(() => expect(screen.getByText("没有匹配的工单")).toBeTruthy());
    expect(getIssue).not.toHaveBeenCalled();
    resolveCurrentUser({ subject: "fixture-user", name: "严欣", email: "owner@example.test", role: "developer", identityLocked: false });
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(getIssue).toHaveBeenCalledWith("ISSUE-20260810-042", expect.any(AbortSignal));
  });

  test("allows switching Issues while the selected Agent is working", async () => {
    EventSourceMock.instances.length = 0;
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    const source = EventSourceMock.instances.at(-1)!;
    source.emit("open");
    source.emit("snapshot_ready", snapshot("running", "in_progress"));
    await waitFor(() => expect(screen.getByText("处理中…")).toBeTruthy());
    const client = await import("../data/client");
    vi.mocked(client.sendAgentMessage).mockClear();
    const composer = screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement;
    expect(composer.disabled).toBe(false);
    fireEvent.input(composer, { target: { value: "working期间补充信息" } });
    await waitFor(() => expect(composer.value).toBe("working期间补充信息"));
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(client.sendAgentMessage).toHaveBeenCalledWith("ISSUE-20260810-042", "working期间补充信息", [], expect.any(String)));
    expect((screen.getByRole("button", { name: "编辑工单" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(await screen.findByText("ISSUE-20260810-041"));

    await waitFor(() => expect(screen.getByRole("heading", { name: "客户导出的 CSV 缺少时区信息" })).toBeTruthy());
    expect(source.closed).toBe(true);
    expect(screen.getByLabelText("工单队列").querySelector(".queue-item.selected")?.textContent).toContain("ISSUE-20260810-041");
  });

  test("shows relative queue update time with a creation-time tooltip and compact detail facts", async () => {
    const client = await import("../data/client");
    const rows = await issueFeed.summaries();
    const detail = (await client.getIssue(rows[0]!.id))!;
    rows[0]!.createdAt = "2026-10-01T01:02:00.000Z";
    rows[0]!.updatedAt = "2026-10-22T08:00:00.000Z";
    issueFeed.summaries.mockResolvedValueOnce(rows);
    vi.mocked(client.getIssue).mockResolvedValueOnce({ ...detail, createdAt: rows[0]!.createdAt, updatedAt: rows[0]!.updatedAt });
    render(() => <App initialView="issues" />);
    await screen.findByRole("heading", { name: "结算页提交后订单状态未刷新" });
    const row = screen.getAllByRole("listitem").find((row) => row.textContent?.includes(rows[0]!.id))!;
    const time = row.querySelector(".queue-time")!;
    expect(time.textContent).not.toBe("2026/10/01");
    expect(time.getAttribute("title")).toBe("2026/10/01 09:02");
    expect(time.getAttribute("title")).not.toContain("创建时间");
    // One compact list of facts, not a card grid: scope, handler, reporter with the creation time as tooltip.
    const facts = document.querySelector(".issue-facts")!;
    expect([...facts.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["范围", "处理人", "报告人"]);
    expect(facts.querySelector("dd[title]")?.getAttribute("title")).toBe("2026/10/01 09:02");
    expect(screen.getByRole("button", { name: "编辑工单" })).toBeTruthy();
  });

  test("switches the narrow-screen Issue pane and opens another Issue on its details", async () => {
    render(() => <App initialView="issues" />);
    await screen.findByRole("heading", { name: "结算页提交后订单状态未刷新" });
    const content = document.getElementById("app-content")!;
    expect(content.dataset.pane).toBe("details");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "工单视图" })).getByRole("radio", { name: "对话" }));
    await waitFor(() => expect(content.dataset.pane).toBe("conversation"));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "工单视图" })).getByRole("radio", { name: "列表" }));
    await waitFor(() => expect(content.dataset.pane).toBe("queue"));
    fireEvent.click(await within(screen.getByLabelText("工单队列")).findByText("ISSUE-20260810-041"));
    await waitFor(() => expect(content.dataset.pane).toBe("details"));
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    await waitFor(() => expect(content.dataset.pane).toBeUndefined());
  });

  test("enters 工单 and 版本 from the navigation on the narrow-screen list and opens a linked Issue on its details", async () => {
    render(() => <App />);
    const content = document.getElementById("app-content")!;
    fireEvent.click(await screen.findByRole("radio", { name: "工单" }));
    // The queue picks an Issue, but the narrow screen stays on the list it entered.
    await screen.findByRole("heading", { name: "结算页提交后订单状态未刷新" });
    expect(content.dataset.pane).toBe("queue");
    fireEvent.click(within(screen.getByLabelText("工单队列")).getByText("ISSUE-20260810-041"));
    await waitFor(() => expect(content.dataset.pane).toBe("details"));
    fireEvent.click(screen.getByRole("radio", { name: "版本" }));
    await waitFor(() => expect(content.dataset.pane).toBe("queue"));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "工单视图" })).getByRole("radio", { name: "详情" }));
    await waitFor(() => expect(content.dataset.pane).toBe("details"));
    fireEvent.click(screen.getByRole("radio", { name: "首页" }));
    const attention = await screen.findByRole("region", { name: "未解决工单" });
    fireEvent.click((await within(attention).findByText("批量审批偶发超时")).closest("button")!);
    await screen.findByRole("heading", { name: "批量审批偶发超时" });
    expect(content.dataset.pane).toBe("details");
  });

  test("combines environment and service Issue queue filters", async () => {
    const client = await import("../data/client");
    const stableIssues = await issueFeed.summaries();
    const productionIssue = stableIssues.find((item) => item.id === "ISSUE-20260810-041")!;
    const service = { key: "orders", name: "Orders" };
    productionIssue.environmentKey = "prod";
    productionIssue.service = service;
    issueFeed.summaries.mockResolvedValueOnce(stableIssues);
    const getIssue = vi.mocked(client.getIssue);
    const original = getIssue.getMockImplementation()!;
    getIssue.mockImplementation(async (key) => {
      const detail = await original(key);
      return key === productionIssue.id ? { ...detail!, service, environmentKey: "prod" } : detail;
    });
    render(() => <App initialView="issues" />);
    const queue = screen.getByLabelText("工单队列");
    await waitFor(() => expect(within(queue).getAllByRole("listitem")).toHaveLength(2));
    fireEvent.click(within(queue).getByLabelText("按状态筛选"));
    const statusOptions = await screen.findByRole("listbox");
    expect(
      within(statusOptions)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["未解决", "待确认", "执行中", "执行失败", "未分配", "已解决", "全部工单"]);
    fireEvent.click(within(statusOptions).getByText("全部工单"));

    fireEvent.click(within(queue).getByLabelText("按环境筛选"));
    const environmentOptions = await waitFor(() => {
      const listbox = screen.getAllByRole("listbox").find((candidate) => within(candidate).queryByText("正式"));
      if (!listbox) throw new Error("environment options not open");
      return listbox;
    });
    fireEvent.click(within(environmentOptions).getByText("正式"));
    await waitFor(() => expect(within(queue).getByText("ISSUE-20260810-041")).toBeTruthy());
    expect(within(queue).queryByText("ISSUE-20260810-042")).toBeNull();

    fireEvent.click(within(queue).getByLabelText("按服务筛选"));
    const serviceOptions = await waitFor(() => {
      const listbox = screen.getAllByRole("listbox").find((candidate) => within(candidate).queryByText("Orders"));
      if (!listbox) throw new Error("service options not open");
      return listbox;
    });
    fireEvent.click(within(serviceOptions).getByText("Orders"));
    await waitFor(() => expect(within(queue).getAllByRole("listitem")).toHaveLength(1));

    fireEvent.click(within(queue).getByLabelText("按服务筛选"));
    const changedServiceOptions = await waitFor(() => {
      const listbox = screen.getAllByRole("listbox").find((candidate) => within(candidate).queryByText("SRM"));
      if (!listbox) throw new Error("changed service options not open");
      return listbox;
    });
    fireEvent.click(within(changedServiceOptions).getByText("SRM"));
    await waitFor(() => expect(within(queue).queryAllByRole("listitem")).toHaveLength(0));
    expect(within(queue).getByText("没有匹配的工单")).toBeTruthy();
    getIssue.mockImplementation(original);
  });

  test("updates the queue and selected detail from the pushed summary, not from conversation events", async () => {
    EventSourceMock.instances.length = 0;
    const client = await import("../data/client");
    const getIssue = vi.mocked(client.getIssue);
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    const current = await getIssue.mock.results[0]!.value;
    const pending = {
      ...current,
      revision: `${current.id}:pending`,
      agentRunning: false,
      workspaceStatus: "ready" as const,
      type: "smart_analysis" as const,
      status: "pending" as const,
      workspace: { ...current.workspace, status: "ready" as const },
    };
    getIssue.mockClear();
    getIssue.mockResolvedValueOnce(pending);

    const source = EventSourceMock.instances.at(-1)!;
    expect(source.url).toContain("/agent-stream");
    // Run events and a snapshot whose revision differs no longer read the list or the detail themselves.
    source.emit("snapshot_ready", snapshot("running", "in_progress", "changed-revision"));
    source.emit("message", { id: "start", issueId: current.id, createdAt: new Date().toISOString(), event: { type: "agent_start" } });
    source.emit("message", {
      id: "workspace",
      issueId: current.id,
      createdAt: new Date().toISOString(),
      event: { type: "tool_execution_end", toolCallId: "workspace", toolName: "workspace", result: { content: [] }, isError: false },
    });
    source.emit("message", { id: "status-complete", issueId: current.id, createdAt: new Date().toISOString(), event: { type: "issue_status", status: "complete" } });
    source.emit("message", { id: "idle", issueId: current.id, createdAt: new Date().toISOString(), event: { type: "issue_run_state", state: "idle" } });
    await settle();
    expect(getIssue).not.toHaveBeenCalled();

    pushIssues([pending]);
    await waitFor(() => expect(screen.getByRole("button", { name: "确认解决" })).toBeTruthy());
    expect(getIssue).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "变更处理范围" })).toBeTruthy();
    const queueItem = screen.getAllByRole("listitem").find((item) => item.textContent?.includes("ISSUE-20260810-042"));
    expect(queueItem?.textContent).toContain("待确认");
  });

  test.each([false, true])("shows a reopened Issue from its detail read and its pushed summary (already reopened: %s)", async (alreadyReopened) => {
    const client = await import("../data/client");
    const updateIssueStatus = vi.mocked(client.updateIssueStatus);
    const getIssue = vi.mocked(client.getIssue);
    await updateIssueStatus("ISSUE-20260810-038", "resolved");
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    await chooseIdentity("刘宜展");
    fireEvent.click(screen.getByLabelText("按状态筛选"));
    fireEvent.click(await screen.findByText("全部工单"));
    fireEvent.click(await within(screen.getByLabelText("工单队列")).findByText("ISSUE-20260810-038"));
    await waitFor(() => expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy());
    const resolvedIssue = await getIssue("ISSUE-20260810-038");
    let resolveDetail!: (issue: typeof resolvedIssue) => void;
    const detailRefresh = new Promise<typeof resolvedIssue>((resolve) => {
      resolveDetail = resolve;
    });
    if (alreadyReopened) {
      await updateIssueStatus("ISSUE-20260810-038", "open");
      updateIssueStatus.mockRejectedValueOnce(new client.RequestError("invalid_issue_status_transition"));
    }
    getIssue.mockClear();
    updateIssueStatus.mockClear();
    getIssue.mockImplementationOnce(async () => detailRefresh);

    fireEvent.click(screen.getByRole("button", { name: "重新打开" }));

    await waitFor(() => expect(updateIssueStatus).toHaveBeenCalledWith("ISSUE-20260810-038", "open"));
    // The server pushes the reopened summary after its write.
    pushIssues((await issueFeed.summaries()).filter((item) => item.id === "ISSUE-20260810-038"));
    resolveDetail({ ...resolvedIssue, status: "open", resolvedAt: null, revision: `${resolvedIssue.id}:open` });
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑工单" })).toBeTruthy());
    await waitFor(() => expect((screen.getByLabelText("发送给 Agent") as HTMLTextAreaElement).disabled).toBe(false));
    expect(updateIssueStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("invalid_issue_status_transition")).toBeNull();
    expect(screen.queryByText("工单状态已变化，请按最新状态操作。")).toBeNull();
    const queueItem = screen.getAllByRole("listitem").find((item) => item.textContent?.includes("ISSUE-20260810-038"));
    // The reopened Issue keeps its failed Workspace, which the queue shows ahead of the business status.
    expect(queueItem?.textContent).toContain("执行失败");
    expect(queueItem?.textContent).not.toContain("已解决");
  });

  test("keeps the newest Issue detail when a list push arrives during a slower detail read", async () => {
    EventSourceMock.instances.length = 0;
    const client = await import("../data/client");
    const getIssue = vi.mocked(client.getIssue);
    render(() => <App initialView="issues" />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "结算页提交后订单状态未刷新" })).toBeTruthy());
    const current = await getIssue("ISSUE-20260810-042");
    const summary = (await issueFeed.summaries()).find((item) => item.id === current.id)!;
    let resolveOld!: (issue: typeof current) => void;
    let resolveNew!: (issue: typeof current) => void;
    const oldRefresh = new Promise<typeof current>((resolve) => {
      resolveOld = resolve;
    });
    const newRefresh = new Promise<typeof current>((resolve) => {
      resolveNew = resolve;
    });
    getIssue.mockImplementationOnce(async () => oldRefresh).mockImplementationOnce(async () => newRefresh);
    const requests = getIssue.mock.calls.length;

    pushIssues([{ ...summary, revision: `${current.id}:old` }]);
    await waitFor(() => expect(getIssue).toHaveBeenCalledTimes(requests + 1));
    // A newer push during that read is compared with its result instead of starting a second read.
    pushIssues([{ ...summary, status: "resolved", agentRunning: false, workspaceStatus: "ready", revision: `${current.id}:new` }]);
    await settle();
    expect(getIssue).toHaveBeenCalledTimes(requests + 1);
    resolveOld({ ...current, status: "in_progress", revision: `${current.id}:old`, workspace: { ...current.workspace, status: "running" } });
    await waitFor(() => expect(getIssue).toHaveBeenCalledTimes(requests + 2));
    resolveNew({ ...current, agentRunning: false, status: "resolved", revision: `${current.id}:new`, workspace: { ...current.workspace, status: "ready" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "编辑工单" })).toBeNull();

    // The conversation's snapshot neither reconnects nor reads the detail again.
    const conversation = EventSourceMock.instances.at(-1)!;
    const connectionCount = EventSourceMock.instances.length;
    conversation.emit("snapshot_ready", snapshot("idle", "resolved"));
    await settle();
    expect(EventSourceMock.instances).toHaveLength(connectionCount);
    expect(getIssue).toHaveBeenCalledTimes(requests + 2);
    expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy();
    expect(screen.queryByText("处理中…")).toBeNull();
  });
  test("queue navigation becomes its own history entry so Back restores the previous Issue", async () => {
    const client = await import("../data/client");
    const first = (await client.getIssue("ISSUE-20260810-041"))!;
    const second = (await client.getIssue("ISSUE-20260810-042"))!;
    vi.mocked(client.getIssue).mockImplementation(async (key: string) => (key === first.id ? first : second));
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    fireEvent.click(await waitFor(() => within(queue).getByText(first.id)));
    await screen.findByRole("heading", { name: first.title });
    fireEvent.click(within(queue).getByText(second.id));
    await screen.findByRole("heading", { name: second.title });
    window.history.back();
    await screen.findByRole("heading", { name: first.title });
    expect(new URLSearchParams(window.location.search).get("issue")).toBe(first.id);
  });

  test("offers the list instead of a retry for a missing Issue", async () => {
    const client = await import("../data/client");
    const original = vi.mocked(client.getIssue).getMockImplementation()!;
    const missing = "ISSUE-20260810-999";
    vi.mocked(client.getIssue).mockImplementation(async (key: string) => {
      if (key === missing) throw new client.RequestError("issue_not_found", undefined, 404);
      return original(key);
    });
    window.history.replaceState(null, "", `/?issue=${missing}`);
    try {
      render(() => <App />);
      await screen.findByText("工单不存在或已被删除。");
      // The list snapshot can arrive after the failed read; act on the settled page.
      await settle();
      const alert = screen.getByRole("alert");
      expect(within(alert).queryByRole("button", { name: "重试" })).toBeNull();
      fireEvent.click(within(alert).getByRole("button", { name: "返回列表" }));
      expect(await screen.findByText("从左侧选择工单")).toBeTruthy();
      expect(new URLSearchParams(window.location.search).get("issue")).toBeNull();
      // Leaving the missing Issue selects nothing; the queue stays as it was.
      await settle();
      expect(screen.getByLabelText("工单队列").querySelector('[aria-current="true"]')).toBeNull();
      expect(screen.getByText("从左侧选择工单")).toBeTruthy();
    } finally {
      vi.mocked(client.getIssue).mockImplementation(original);
    }
  });

  test("re-selecting an Issue whose detail failed to load retries the request", async () => {
    const client = await import("../data/client");
    const issue = (await client.getIssue("ISSUE-20260810-041"))!;
    const original = vi.mocked(client.getIssue).getMockImplementation()!;
    let failed = false;
    vi.mocked(client.getIssue).mockImplementation(async (key: string) => {
      if (key === issue.id && !failed) {
        failed = true;
        throw new Error("fixture_load_failed");
      }
      return original(key);
    });
    render(() => <App initialView="issues" />);
    const queue = await screen.findByLabelText("工单队列");
    fireEvent.click(await waitFor(() => within(queue).getByText(issue.id)));
    const retry = await screen.findByRole("button", { name: "重试" });
    const calls = vi.mocked(client.getIssue).mock.calls.length;
    // Both the inline retry and re-selecting the row must issue a new request.
    fireEvent.click(retry);
    await screen.findByRole("heading", { name: issue.title });
    expect(vi.mocked(client.getIssue).mock.calls.length).toBe(calls + 1);
  });
});
