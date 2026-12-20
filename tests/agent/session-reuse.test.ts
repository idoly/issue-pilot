// A live development session is only a cache of one round's preparation. The engine reuses it while the round
// inputs SQLite holds still produce the key it was prepared from, and otherwise prepares afresh. Writers never
// reserve Issues or close sessions for this.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { eq, sql } from "drizzle-orm";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

import { AgentEngine } from "../../src/agent/engine.ts";
import type { ManagedPiSession, PiSessionRuntime, StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { loadGlobalAgentConfiguration, loadGlobalAgentRevision, saveGlobalAgentConfiguration } from "../../src/configuration/agent.ts";
import { applicationParameters, installApplicationParameters } from "../../src/configuration/parameters.ts";
import { saveSharedCredentialUpdate } from "../../src/configuration/user-credentials.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import {
  capabilitySwitches,
  environments,
  globalAgentConfiguration,
  issueRelations,
  issueRepositories,
  issues,
  mcpServices,
  issueServiceScopes,
  issueWorkspaces,
  repositories,
  serviceDeploymentRepositories,
  serviceDeployments,
  serviceRepositories,
  services,
  subjects,
  userCredentials,
} from "../../src/db/schema.ts";
import { buildApi } from "../../src/http/api.ts";
import type { IssueProjectManager, PreparedIssueProject } from "../../src/workspace/project.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { waitFor } from "../helpers/async.ts";
import { registerTestRepositories } from "../helpers/repositories.ts";
import { modelCatalog } from "../http/fixture.ts";

const sharedModel = { provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "high", codemode: "off" } as const;

/** A real engine and database for one development Issue that reads a related one; Git preparation and Pi are faked. */
async function fixture(t: TestContext, hooks: { prepare?: () => Promise<void>; stop?: () => Promise<void> } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-session-reuse-"));
  const file = path.join(root, "issues.db");
  const database = await openApplicationDatabase(file);
  const environmentRows = await database.db.select().from(environments);
  const dev = environmentRows.find((environment) => environment.kind === "dev")!;
  const prod = environmentRows.find((environment) => environment.kind === "prod")!;
  await database.db.insert(subjects).values([
    { subject: "owner", displayName: "Owner", email: "owner@example.test", role: "developer", isAdmin: true },
    { subject: "other", displayName: "Other", email: "other@example.test", role: "developer" },
  ]);
  await database.db.insert(globalAgentConfiguration).values({ id: 1, ...sharedModel, runtime: {}, apiKey: "shared-key-1" });
  const urls = [path.join(root, "orders.git"), path.join(root, "billing.git")];
  await registerTestRepositories(database.db, urls);
  const created = new Map<string, { id: string; prodDeployment: string }>();
  for (const [index, key] of ["orders", "billing"].entries()) {
    const [service] = await database.db.insert(services).values({ key, name: key }).returning();
    const [repository] = await database.db.insert(serviceRepositories).values({ serviceId: service!.id, alias: key, url: urls[index]! }).returning();
    await database.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: dev.id, config: {} });
    const [prodDeployment] = await database.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: prod.id, config: {} }).returning();
    await database.db.insert(serviceDeploymentRepositories).values({ deploymentId: prodDeployment!.id, repositoryId: repository!.id, baseBranch: "main" });
    created.set(key, { id: service!.id, prodDeployment: prodDeployment!.id });
  }
  const orders = created.get("orders")!;
  const [issue, related] = await database.db
    .insert(issues)
    .values([
      { key: "ISSUE-20261207-101", title: "Reader", type: "defect_fix", serviceId: orders.id, environmentId: dev.id, reporterSubject: "owner" },
      {
        key: "ISSUE-20261207-102",
        title: "Evidence",
        type: "defect_fix",
        status: "resolved",
        resolvedAt: new Date(),
        serviceId: orders.id,
        environmentId: dev.id,
        reporterSubject: "owner",
      },
    ])
    .returning();
  for (const row of [issue!, related!]) {
    await claimIssueRoot(root, row.key);
    await database.db.insert(issueWorkspaces).values({ issueId: row.id });
  }
  await database.db.insert(issueRelations).values({ issueId: issue!.id, relatedIssueId: related!.id });
  await database.db.insert(issueRepositories).values({
    issueId: related!.id,
    url: urls[0]!,
    baseBranch: "main",
    workingBranch: `hotfix-${related!.key.toLowerCase()}`,
    localPath: path.join(issueRoot(root, related!.key), "orders"),
    workspaceName: "orders",
    commitBefore: "a".repeat(40),
  });

  const reported: unknown[] = [];
  const engine = new AgentEngine(database.db, root, undefined, (error) => reported.push(error));
  const internal = engine as unknown as { projectManager: IssueProjectManager; piRuntime: PiSessionRuntime };
  const work = issueRoot(root, issue!.key);
  // A writable checkout keeps the session reusable; Git preparation itself is covered elsewhere.
  const project: PreparedIssueProject = {
    runtimeRoot: work,
    repositories: [{ name: "orders", workspacePath: path.join(work, "orders"), baseBranch: "main", workingBranch: `hotfix-${issue!.key.toLowerCase()}`, baseCommit: "b".repeat(40), access: "write" }],
    relatedIssueKeys: [related!.key],
    readRoots: [],
    runtimeReady: true,
  };
  t.mock.method(internal.projectManager, "prepare", async () => {
    await hooks.prepare?.();
    return project;
  });
  const starts: StartPiSessionOptions[] = [];
  const stopped: number[] = [];
  let promptHook: (() => Promise<void>) | undefined;
  t.mock.method(internal.piRuntime, "start", async (options: StartPiSessionOptions) => {
    const index = starts.push(options) - 1;
    const managed: ManagedPiSession = {
      session: { sessionManager: options.manager, abort: async () => {} } as unknown as AgentSession,
      streaming: false,
      async prompt() {
        await promptHook?.();
      },
      async stop() {
        stopped.push(index);
        await hooks.stop?.();
      },
    };
    return managed;
  });
  const idle = () => waitFor(() => !engine.isRunning(issue!.id), { attempts: 4_000 });
  return {
    root,
    file,
    database,
    engine,
    issue: issue!,
    related: related!,
    orders,
    billing: created.get("billing")!,
    urls,
    starts,
    stopped,
    reported,
    setPromptHook(hook: (() => Promise<void>) | undefined) {
      promptHook = hook;
    },
    /** One admitted message and the round it schedules. */
    async round(message: string) {
      await engine.send(issue!.id, message);
      await idle();
      const [workspace] = await database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, issue!.id));
      assert.equal(workspace?.lastError, null, `${message}: ${String(reported.at(-1))}`);
    },
    idle,
    async cleanup() {
      try {
        await engine.close();
      } finally {
        await database.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("only the current owner's delivered message can initiate a push; mixed turns and an older session grant no authority", async (t) => {
  const f = await fixture(t);
  try {
    const send = (id: string, subject: string) => f.engine.send(f.issue.id, id, undefined, [], undefined, { id, subject });
    const push = () => f.starts.at(-1)!.workspaceTool!.execute("push", { operation: "push", repository: "orders" }, undefined, undefined, {} as never);
    // The test Issue has no selected repository: an authorized push reaches the Git owner, never a remote.
    const refusals: string[] = [];
    const inspect = async () => {
      try {
        await push();
      } catch (error) {
        refusals.push((error as Error).message);
      }
    };
    f.setPromptHook(inspect);
    await send("review", "other");
    await f.idle();
    await send("first", "owner");
    await f.idle();
    await inspect();
    f.setPromptHook(async () => {
      await send("follow-up", "other");
      await f.starts.at(-1)!.pullInput!();
      await inspect();
    });
    await send("mixed", "owner");
    await f.idle();
    f.setPromptHook(async () => {
      await f.database.db.update(issues).set({ assigneeSubject: "other" }).where(eq(issues.id, f.issue.id));
      await inspect();
    });
    await send("reassign", "owner");
    await f.idle();
    assert.deepEqual(f.reported, []);
    assert.equal(f.starts.length, 1);
    assert.deepEqual(refusals, ["workspace_git_push_owner_required", "workspace_git_read_only", "workspace_git_push_owner_required", "workspace_git_push_owner_required", "issue_scope_changed"]);
  } finally {
    await f.cleanup();
  }
});

/** Writes a service's deployment the way service configuration does: new config and a new service revision. */
async function writeDeployment(database: Awaited<ReturnType<typeof openApplicationDatabase>>, serviceId: string, deploymentId: string, config: object) {
  await database.db.update(serviceDeployments).set({ config, updatedAt: new Date() }).where(eq(serviceDeployments.id, deploymentId));
  await database.db
    .update(services)
    .set({ revision: sql`${services.revision} + 1`, updatedAt: new Date() })
    .where(eq(services.id, serviceId));
}

test("an idle development session is reused while its round inputs are unchanged and re-prepared when any of them changes", async (t) => {
  const f = await fixture(t);
  const { database } = f;
  try {
    await f.round("first");
    await f.round("unchanged");
    assert.equal(f.starts.length, 1, "nothing changed, so the live session serves the second round");
    assert.deepEqual(f.stopped, []);

    const changes: Array<[string, () => Promise<unknown> | unknown, (options: StartPiSessionOptions) => void]> = [
      [
        "shared model key",
        () => saveGlobalAgentConfiguration(database.db, loadGlobalAgentConfiguration(database.db), loadGlobalAgentRevision(database.db), "shared-key-2"),
        (options) => assert.equal(options.modelApiKey, "shared-key-2"),
      ],
      [
        "owner's personal model group",
        () => database.db.insert(userCredentials).values({ subject: "owner", revision: 1, modelCredentials: { ...sharedModel, codemode: "on", apiKey: "personal-key" } }),
        (options) => {
          assert.equal(options.modelApiKey, "personal-key");
          assert.equal(options.context.codemode, "on");
        },
      ],
      [
        "owner's personal DMS group",
        () => database.db.update(userCredentials).set({ revision: 2, productionDmsUrl: "https://dms.example.test/sse", productionDmsAuthorization: "Bearer personal" }),
        () => {},
      ],
      ["owner's commit identity", () => database.db.update(subjects).set({ displayName: "Owner renamed", revision: 1 }).where(eq(subjects.subject, "owner")), () => {}],
      ["shared SLS group", () => saveSharedCredentialUpdate(database.db, "sls", { sharedSlsCredentials: { accessKeyId: "shared-id", accessKeySecret: "shared-secret" } }), () => {}],
      [
        "deployment capability targets",
        () => writeDeployment(database, f.orders.id, f.orders.prodDeployment, { sls: { region: "cn-test", project: "orders", logstores: ["application"] } }),
        (options) => assert.equal(options.serviceScopes?.find((scope) => scope.serviceKey === "orders")?.config.sls?.accessKeyId, "shared-id"),
      ],
      [
        "deployment database targets",
        () =>
          writeDeployment(database, f.orders.id, f.orders.prodDeployment, {
            sls: { region: "cn-test", project: "orders", logstores: ["application"] },
            dbhub: [{ type: "mysql", host: "db.example.test", port: 3306, username: "reader", password: "fixture-password", database: "orders" }],
          }),
        (options) => {
          assert.equal(options.serviceScopes?.find((scope) => scope.serviceKey === "orders")?.databases?.[0]?.database, "orders");
          assert.ok(options.context.capabilities.includes("database"));
          assert.equal(options.mcpConfigurations?.length, 0);
        },
      ],
      ["capability switch", () => database.db.update(capabilitySwitches).set({ enabled: false, updatedAt: new Date() }).where(eq(capabilitySwitches.key, "sls")), () => {}],
      [
        "owner's personal MCP connection",
        () =>
          database.db.insert(mcpServices).values({
            ownerSubject: "owner",
            name: "dgate",
            url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
            transport: "streamable_http",
            authorization: "Bearer fixture-dgate-token",
            enabled: true,
          }),
        (options) => {
          const dgate = options.mcpConfigurations?.find((configuration) => configuration.id === "dgate");
          assert.equal(dgate?.url, "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate");
          assert.doesNotMatch(options.systemPrompt, /Dgate|exec_sql/);
        },
      ],
      [
        "repository catalog URL",
        async () => {
          await database.db
            .update(repositories)
            .set({ url: `${f.urls[0]!}.moved`, revision: 1 })
            .where(eq(repositories.url, f.urls[0]!));
          await database.db
            .update(services)
            .set({ revision: sql`${services.revision} + 1` })
            .where(eq(services.id, f.orders.id));
        },
        () => {},
      ],
      [
        "included service",
        () => database.db.insert(issueServiceScopes).values({ issueId: f.issue.id, serviceId: f.billing.id }),
        (options) => assert.ok(options.serviceScopes?.some((scope) => scope.serviceKey === "billing")),
      ],
      [
        "related Issue release",
        async () => {
          await database.db.update(issueRepositories).set({ localPath: null }).where(eq(issueRepositories.issueId, f.related.id));
          await database.db.update(issueWorkspaces).set({ releasedAt: new Date(), status: "stopped" }).where(eq(issueWorkspaces.issueId, f.related.id));
        },
        () => {},
      ],
      [
        "related Issue reopen",
        async () => {
          await database.db
            .update(issueRepositories)
            .set({ localPath: path.join(issueRoot(f.root, f.related.key), "orders") })
            .where(eq(issueRepositories.issueId, f.related.id));
          await database.db.update(issueWorkspaces).set({ releasedAt: null, status: "ready" }).where(eq(issueWorkspaces.issueId, f.related.id));
          await database.db.update(issues).set({ status: "open", resolvedAt: null }).where(eq(issues.id, f.related.id));
        },
        () => {},
      ],
      ["credential owner", () => database.db.update(issues).set({ assigneeSubject: "other" }).where(eq(issues.id, f.issue.id)), (options) => assert.equal(options.modelApiKey, "shared-key-2")],
    ];
    for (const [name, change, verify] of changes) {
      const before: number = f.starts.length;
      await change();
      await f.round(name);
      assert.equal(f.starts.length, before + 1, `${name} prepares a fresh session`);
      assert.deepEqual(f.stopped.at(-1), before - 1, `${name} stops the stale session first`);
      verify(f.starts.at(-1)!);
      await f.round(`${name}, unchanged`);
      assert.equal(f.starts.length, before + 1, `${name}: the re-prepared session is reused`);
    }
    assert.deepEqual(f.reported, []);
  } finally {
    await f.cleanup();
  }
});

test("workspace discovery and query scopes use the same snapshot across preparation waits", async (t) => {
  const f = await fixture(t, {
    async prepare() {
      await f.database.db
        .update(services)
        .set({ name: "New billing name", revision: sql`${services.revision} + 1` })
        .where(eq(services.id, f.billing.id));
    },
  });
  try {
    for (const expected of ["billing", "New billing name"]) {
      await f.round("read service notes");
      const { workspaceTool, serviceScopes } = f.starts.at(-1)!;
      const result = await workspaceTool!.execute("notes", { operation: "describe", service: "billing", environment: "prod" }, undefined, undefined, {} as never);
      assert.equal(serviceScopes!.find((row) => row.serviceKey === "billing")!.serviceName, expected);
      assert.equal((result.structuredContent as { name: string }).name, expected);
    }
    assert.equal(f.starts.length, 2);
  } finally {
    await f.cleanup();
  }
});

test("configuration writes during a round succeed without touching it, reach the next round, and parameters never rebuild sessions", async (t) => {
  const f = await fixture(t);
  const original = applicationParameters();
  const app = await buildApi({ stateRoot: f.root, databaseFile: f.file, engine: f.engine, modelCatalog, logger: false });
  const headers = { "x-issue-pilot-subject": "owner" };
  const release = Promise.withResolvers<void>();
  try {
    const entered = Promise.withResolvers<void>();
    f.setPromptHook(async () => {
      entered.resolve();
      await release.promise;
    });
    await f.engine.send(f.issue.id, "long round");
    await entered.promise;
    assert.equal(f.engine.getRunState(f.issue.id), "running");
    const writes = [
      app.inject({
        method: "PUT",
        url: "/api/config/agent",
        headers,
        payload: { ...sharedModel, codemode: "only", runtime: {}, apiKey: { mode: "replace", value: "shared-key-2" }, expectedRevision: 0 },
      }),
      app.inject({ method: "PATCH", url: "/api/capabilities/dms", headers, payload: { enabled: false } }),
      app.inject({
        method: "POST",
        url: "/api/me/mcp-services",
        headers,
        payload: {
          name: "dgate",
          url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
          transport: "streamable_http",
          enabled: true,
          credentialUpdate: { mode: "replace", values: { authorization: "Bearer personal" } },
        },
      }),
      app.inject({
        method: "PUT",
        url: "/api/me/credentials",
        headers,
        payload: { expectedRevision: 0, production: { sls: { mode: "replace", accessKeyId: "personal-id", accessKeySecret: "personal-secret" } } },
      }),
      app.inject({ method: "PATCH", url: "/api/users/owner", headers, payload: { expectedRevision: 0, name: "Owner renamed" } }),
      app.inject({ method: "PUT", url: "/api/config/shared-sls-credentials", headers, payload: { mode: "replace", expectedRevision: 0, accessKeyId: "shared-id", accessKeySecret: "shared-secret" } }),
    ];
    for (const response of await Promise.all(writes)) assert.ok([200, 201].includes(response.statusCode), response.body);
    // The running round keeps the session it started with: nothing waited for it, reserved it or stopped it.
    assert.equal(f.engine.getRunState(f.issue.id), "running");
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0]!.modelApiKey, "shared-key-1");
    assert.equal(f.starts[0]!.context.codemode, "off");
    assert.deepEqual(f.stopped, []);
    f.setPromptHook(undefined);
    release.resolve();
    await f.idle();
    // Its inputs changed meanwhile, so the finished round releases its session instead of keeping it for reuse.
    assert.deepEqual(f.stopped, [0]);

    await f.round("next");
    assert.equal(f.starts.length, 2);
    assert.equal(f.starts[1]!.modelApiKey, "shared-key-2");
    assert.equal(f.starts[1]!.context.codemode, "only");
    // The personal connection saved during the running round reaches the next one.
    assert.equal(
      f.starts[1]!.mcpConfigurations?.some((configuration) => configuration.id === "dgate"),
      true,
    );

    // Parameters are budgets read when an operation starts, not round inputs.
    const parameters = await app.inject({
      method: "PUT",
      url: "/api/config/parameters",
      headers,
      payload: { expectedRevision: 0, overrides: { maxConcurrentIssues: 3, modelResponseIdleMs: 120_000 } },
    });
    assert.equal(parameters.statusCode, 200, parameters.body);
    await f.round("after parameters");
    assert.equal(f.starts.length, 2);
    assert.deepEqual(f.stopped, [0]);
    assert.deepEqual(f.reported, []);
  } finally {
    release.resolve();
    await app.close();
    installApplicationParameters(original);
    await f.cleanup();
  }
});

test("an idle session is released after the idle time, never while work uses it, and the next round prepares afresh", async (t) => {
  const f = await fixture(t);
  const original = applicationParameters();
  installApplicationParameters({ ...original, sessionIdleMs: 40 });
  try {
    await f.round("first");
    await f.round("second");
    assert.equal(f.starts.length, 1, "a round within the idle time reuses the live session");

    // The timer armed by the previous round fires while this round runs; the running round keeps its session.
    f.setPromptHook(async () => {
      await delay(150);
      assert.deepEqual(f.stopped, []);
    });
    await f.round("long");
    f.setPromptHook(undefined);
    assert.equal(f.starts.length, 1);

    // Idle again: the session and its processes are released, and the next round starts a new one from the same file.
    await waitFor(() => f.stopped.length === 1, { attempts: 400 });
    assert.deepEqual(f.stopped, [0]);
    await f.round("after idle");
    assert.equal(f.starts.length, 2);
    assert.equal(f.starts[1]!.manager.getSessionFile(), f.starts[0]!.manager.getSessionFile());
    assert.deepEqual(f.reported, []);
  } finally {
    installApplicationParameters(original);
    await f.cleanup();
  }
});

test("a queued message reopens the same history only after the failed session finishes stopping", { timeout: 15_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const failure = new Error("first_round_failed");
  const f = await fixture(t, {
    stop: async () => {
      stopping.resolve();
      await release.promise;
    },
  });
  try {
    const delivered: number[] = [];
    f.setPromptHook(async () => {
      delivered.push(f.starts.length);
      if (delivered.length !== 1) return;
      started.resolve();
      await fail.promise;
      throw failure;
    });
    await f.engine.send(f.issue.id, "first");
    await started.promise;
    await f.engine.send(f.issue.id, "second");
    fail.resolve();
    await stopping.promise;
    await delay(0);
    assert.deepEqual(delivered, [1]);
    assert.equal(f.starts.length, 1);
    release.resolve();
    await f.idle();
    assert.deepEqual(f.reported, [failure]);
    assert.deepEqual(f.stopped, [0]);
    assert.deepEqual(delivered, [1, 2]);
    const manager = f.starts[1]!.manager;
    assert.equal(manager.getSessionFile(), f.starts[0]!.manager.getSessionFile());
    const inputs = manager.getBranch().flatMap((e) => (e.type === "custom" && e.customType === "issue-pilot-user" ? [(e.data as { message: string }).message] : []));
    assert.deepEqual(inputs, ["first", "second"]);
  } finally {
    fail.resolve();
    release.resolve();
    await f.cleanup();
  }
});

test("a failed admission during preparation cannot clear the future session's developer identity", async (t) => {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(t, {
    prepare: async () => {
      preparing.resolve();
      await release.promise;
    },
  });
  try {
    await f.engine.send(f.issue.id, "first");
    await preparing.promise;
    await f.engine.send(f.issue.id, "/queued", { name: "Other", email: "other@example.test" });
    const append = fs.appendFileSync;
    const failure = t.mock.method(fs, "appendFileSync", (file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      if (String(file).startsWith(f.root) && String(data).includes('"issue-pilot-user"')) throw new Error("fixture_admission_failed");
      return append(file, data, options);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.engine.send(f.issue.id, "failed"), /fixture_admission_failed/);
    } finally {
      failure.mock.restore();
      syncBuiltinESMExports();
    }
    release.resolve();
    await f.idle();
    assert.deepEqual(f.reported, []);
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0]!.gitIdentity?.name, "Owner");
    assert.equal(f.starts[0]!.manager.getBranch().filter((e) => e.type === "custom" && e.customType === "issue-pilot-user-delivery").length, 2);
  } finally {
    release.resolve();
    await f.cleanup();
  }
});

test("queued commands reuse the session prepared ahead of them and replace it once after a model change", async (t) => {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(t, {
    prepare: async () => {
      preparing.resolve();
      await release.promise;
    },
  });
  try {
    const starts: number[] = [];
    f.setPromptHook(async () => {
      starts.push(f.starts.length);
      if (starts.length === 3) await f.database.db.update(globalAgentConfiguration).set({ apiKey: "rotated", revision: 1 });
    });
    await f.engine.send(f.issue.id, "first");
    await preparing.promise;
    for (const command of ["/one", "/two", "/three", "/four"]) await f.engine.send(f.issue.id, command);
    release.resolve();
    await f.idle();
    assert.deepEqual(f.reported, []);
    assert.deepEqual(starts, [1, 1, 1, 2, 2]);
    assert.deepEqual(f.stopped, [0]);
    assert.equal(f.starts[1]!.modelApiKey, "rotated");
  } finally {
    release.resolve();
    await f.cleanup();
  }
});

for (const fail of [false, true]) {
  test(`shutdown drains detached idle cleanup (failure: ${fail})`, async (t) => {
    const release = Promise.withResolvers<void>();
    const failure = new Error("idle_stop_failed");
    const f = await fixture(t, {
      stop: async () => {
        await release.promise;
        if (fail) throw failure;
      },
    });
    const original = applicationParameters();
    installApplicationParameters({ ...original, sessionIdleMs: 20 });
    try {
      await f.round("first");
      await waitFor(() => f.stopped.length === 1);
      let settled = false;
      const closing = f.engine.close().finally(() => {
        settled = true;
      });
      await delay(0);
      const premature = settled;
      release.resolve();
      if (fail) await assert.rejects(closing, (error) => error instanceof AggregateError && error.message === "agent_close_failed" && error.errors[0] === failure);
      else await closing;
      assert.equal(premature, false);
      assert.deepEqual(f.stopped, [0]);
    } finally {
      release.resolve();
      installApplicationParameters(original);
      if (fail) await assert.rejects(f.cleanup(), /agent_close_failed/);
      else await f.cleanup();
    }
  });
}

test("closing the engine cancels idle timers and stops kept sessions once", async (t) => {
  const f = await fixture(t);
  const original = applicationParameters();
  installApplicationParameters({ ...original, sessionIdleMs: 60_000 });
  try {
    await f.round("first");
    await f.engine.close();
    assert.deepEqual(f.stopped, [0]);
    await delay(20);
    assert.deepEqual(f.stopped, [0]);
    assert.deepEqual(f.reported, []);
  } finally {
    installApplicationParameters(original);
    await f.cleanup();
  }
});
