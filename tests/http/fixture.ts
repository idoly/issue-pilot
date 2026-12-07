import assert from "node:assert/strict";
import { openDatabase } from "../../src/db/client.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { FastifyInstance } from "fastify";
import type { ImageContent } from "@earendil-works/pi-ai";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentBusyError } from "../../src/agent/contracts.ts";
import { DomainError } from "../../src/domain/errors.ts";
import type { AgentEventBus } from "../../src/agent/events.ts";
import type { GitCommitIdentity } from "../../src/agent/pi-session.ts";
import { AGENT_THINKING_LEVELS, type AgentRunState, type EnvironmentKind, type IssueWorkMode } from "../../src/domain/contracts.ts";
import type { McpConnector } from "../../src/mcp/client.ts";
import type { AgentModelCatalog } from "../../src/agent/model-runtime.ts";
import { buildApi } from "../../src/http/api.ts";

export const testAgent = { provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "high" as const, codemode: "off" as const, runtime: {} };

export const modelCatalog = {
  async list() {
    return [{ provider: "enterprise-ai", id: "engineering-model", contextWindow: 32_000, thinkingLevels: AGENT_THINKING_LEVELS.filter((level) => level === "medium" || level === "high") }];
  },
};

export class TestAgentController {
  private readonly databaseFile: string | undefined;
  constructor(databaseFile?: string) {
    this.databaseFile = databaseFile;
  }
  readonly enqueued: string[] = [];
  readonly messages: Array<string | undefined> = [];
  readonly gitIdentities: Array<GitCommitIdentity | undefined> = [];
  readonly images: ImageContent[][] = [];
  readonly closedSessions: string[] = [];
  readonly running = new Set<string>();
  readonly queued = new Set<string>();
  readonly reservations = new Set<string>();
  readonly concurrencyUpdates: number[] = [];
  closeSessionHook: undefined | ((issueId: string) => Promise<void>);

  enqueue(issueId: string, message?: string): void {
    this.running.add(issueId);
    this.enqueued.push(issueId);
    this.messages.push(message);
  }

  setMaxConcurrentIssues(maxConcurrentIssues: number): void {
    this.concurrencyUpdates.push(maxConcurrentIssues);
  }

  isRunning(issueId: string): boolean {
    return this.running.has(issueId);
  }

  getRunState(issueId: string): AgentRunState {
    return !this.isRunning(issueId) ? "idle" : this.queued.has(issueId) ? "queued" : "running";
  }

  activityCounts(): { running: number; queued: number } {
    const queued = [...this.running].filter((issueId) => this.queued.has(issueId)).length;
    return { running: this.running.size - queued, queued };
  }

  async runExclusive<T>(issueIds: string[], operation: (reservation: { enqueue(issueId: string, message?: string): void; closeSession(issueId: string): Promise<void> }) => Promise<T>): Promise<T> {
    const reserved = [...new Set(issueIds)];
    if (reserved.some((issueId) => this.running.has(issueId) || this.reservations.has(issueId))) throw new AgentBusyError();
    for (const issueId of reserved) this.reservations.add(issueId);
    try {
      return await operation({
        enqueue: (issueId, message) => this.enqueue(issueId, message),
        closeSession: (issueId) => this.closeSession(issueId),
      });
    } finally {
      for (const issueId of reserved) this.reservations.delete(issueId);
    }
  }

  readonly admissions: Array<{ id: string; subject: string } | undefined> = [];

  async send(
    issueId: string,
    message: string,
    gitIdentity?: GitCommitIdentity,
    images: ImageContent[] = [],
    authorize?: () => Promise<unknown>,
    admission?: { id: string; subject: string },
  ): Promise<void> {
    if (this.reservations.has(issueId)) throw new AgentBusyError();
    await authorize?.();
    if (this.databaseFile) {
      const database = openDatabase(this.databaseFile);
      try {
        const row = database.client.prepare("SELECT status FROM issues WHERE id = ?").get(issueId);
        if (row?.status === "resolved") throw new DomainError("resolved_issue_cannot_run_agent", "conflict");
      } finally {
        await database.close();
      }
    }
    this.messages.push(message);
    this.admissions.push(admission);
    this.gitIdentities.push(gitIdentity);
    this.images.push(images);
    this.enqueued.push(issueId);
  }

  async messageReceipt(): Promise<{ state: string }> {
    throw new Error("test_agent_message_receipt_unsupported");
  }

  async abort(issueId: string, authorize?: () => Promise<unknown>): Promise<void> {
    await authorize?.();
    if (this.reservations.has(issueId)) throw new AgentBusyError();
    this.running.delete(issueId);
    this.queued.delete(issueId);
  }

  async closeSession(issueId: string): Promise<void> {
    this.closedSessions.push(issueId);
    await this.closeSessionHook?.(issueId);
  }
}

export interface ApiFixture {
  root: string;
  databaseFile: string;
  app: FastifyInstance;
  engine: TestAgentController;
  stop(): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createApiFixture(
  options: { events?: AgentEventBus; dingtalkConnector?: McpConnector; modelCatalog?: AgentModelCatalog; issueSearchFetch?: typeof fetch; identity?: "selectable" | "gateway"; now?: () => Date } = {},
): Promise<ApiFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-api-"));
  const databaseFile = path.join(root, "issues.db");
  const engine = new TestAgentController(databaseFile);
  const app = await buildApi({
    databaseFile,
    stateRoot: root,
    engine,
    ...(options.dingtalkConnector ? { dingtalkConnector: options.dingtalkConnector } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.issueSearchFetch ? { issueSearchFetch: options.issueSearchFetch } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
    ...(options.now ? { now: options.now } : {}),
    modelCatalog: options.modelCatalog ?? modelCatalog,
    logger: false,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.close();
  };
  return {
    root,
    databaseFile,
    app,
    engine,
    stop,
    async cleanup() {
      await stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function json(response: { body: string }): Promise<Record<string, unknown>> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

export function servicePayload(
  name: string,
  environments: EnvironmentKind[] = ["test"],
  repositoryUrls = [environments.includes("dev") ? `git@example.test:${name.toLowerCase().replace(/\s+/g, "-")}.git` : `https://example.test/${name.toLowerCase().replace(/\s+/g, "-")}.git`],
) {
  const key = name.toLowerCase();
  const repositories = repositoryUrls.map((url, index) => ({ alias: `${key}-${index + 1}`, url }));
  return {
    name,
    description: `${name} service`,
    repositories,
    deployments: [...new Set([...environments, ...(environments.includes("dev") ? ["prod" as const] : [])])].map((environmentKey) => ({
      environmentKey,
      repositoryBranches: environmentKey === "dev" ? [] : repositories.map(({ alias }, index) => ({ repositoryAlias: alias, baseBranch: index === 0 ? "main" : "shared-main" })),
      capabilities: [],
    })),
  };
}

export async function createService(app: FastifyInstance, name: string, environments: EnvironmentKind[] = ["test"], repositoryUrls?: string[]) {
  const definition = servicePayload(name, environments, repositoryUrls);
  for (const repository of definition.repositories) {
    const registered = await app.inject({
      method: "POST",
      url: "/api/repositories",
      headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
      payload: { name: repository.alias, url: repository.url, group: "other" },
    });
    assert.ok([201, 409].includes(registered.statusCode), registered.body);
  }
  const response = await app.inject({ method: "POST", url: "/api/services", headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject }, payload: definition });
  assert.equal(response.statusCode, 201, response.body);
  return json(response);
}

export function issueMetadataPayload(title = "Test issue") {
  return {
    title,
    description: "Investigate the issue",
    priority: "p1",
    assigneeSubject: null,
    ccSubjects: [],
  };
}

export async function issueEditVersion(app: FastifyInstance, key: unknown): Promise<string> {
  const response = await app.inject({ url: `/api/issues/${key}` });
  assert.equal(response.statusCode, 200, response.body);
  const { editVersion } = response.json<{ editVersion: string }>();
  assert.match(editVersion, /^[0-9a-f]{64}$/);
  return editVersion;
}

/** A complete-form PATCH from the Issue's current detail, with the given fields changed. */
export async function editIssue(app: FastifyInstance, key: unknown, changes: Record<string, unknown>, headers: Record<string, string> = {}) {
  const current = await app.inject({ url: `/api/issues/${key}`, headers });
  assert.equal(current.statusCode, 200, current.body);
  const detail = current.json<{ title: string; description: string; priority: string; assigneeSubject: string | null; ccSubjects: string[]; editVersion: string }>();
  return app.inject({
    method: "PATCH",
    url: `/api/issues/${key}`,
    headers,
    payload: {
      title: detail.title,
      description: detail.description,
      priority: detail.priority,
      assigneeSubject: detail.assigneeSubject,
      ccSubjects: detail.ccSubjects,
      expectedEditVersion: detail.editVersion,
      ...changes,
    },
  });
}

export function issuePayload(serviceKey: string, environmentKey: EnvironmentKind = "test", title = "Test issue") {
  const workMode: IssueWorkMode = environmentKey === "dev" ? "development_fix" : environmentKey === "prod" ? "production_analysis" : "test_analysis";
  return { ...issueMetadataPayload(title), workMode, serviceKey };
}

export async function createIssue(app: FastifyInstance, serviceKey: string, environmentKey: EnvironmentKind = "test", title = "Test issue") {
  const response = await app.inject({
    method: "POST",
    url: "/api/issues",
    headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject },
    payload: issuePayload(serviceKey, environmentKey, title),
  });
  assert.equal(response.statusCode, 201, response.body);
  return json(response);
}

/** Wait only in tests: the public statistics read deliberately returns before sampling completes. */
export async function workspaceStatistics(app: FastifyInstance, refresh = false) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const response = await app.inject(refresh && attempt === 0 ? { method: "POST", url: "/api/workspaces/stats/refresh" } : { url: "/api/workspaces/stats" });
    assert.equal(response.statusCode, 200, response.body);
    const state = response.json();
    assert.equal(state.error, null);
    if (!state.sampling && state.snapshot) return state.snapshot;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  assert.fail("workspace statistics did not complete");
}
