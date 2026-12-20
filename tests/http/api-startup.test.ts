import { OperationError } from "../../src/operation-error.ts";
import assert from "node:assert/strict";
import { planServiceChange } from "../../src/workspace/issue-services.ts";
import { git } from "../helpers/git.ts";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Server } from "node:net";
import { test } from "node:test";

import { inspect } from "node:util";
import { eq } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

import { buildApi, installShutdownHandlers, startApi, type AgentController } from "../../src/http/api.ts";
import { errorChain } from "../../src/diagnostics.ts";
import { ApplicationStateLease } from "../../src/state-lease.ts";
import { createApiFixture, createIssue, createService, modelCatalog } from "./fixture.ts";
import { openDatabase } from "../../src/db/client.ts";

import { agentSessions, issues, issueWorkspaces, serviceRepositories } from "../../src/db/schema.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { WorktreeManager } from "../../src/workspace/git.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { registerTestRepositories } from "../helpers/repositories.ts";

class StartupEngine implements AgentController {
  closed = 0;
  closeError: Error | undefined;
  enqueue(): void {}
  async send(): Promise<void> {}
  isRunning(): boolean {
    return false;
  }
  getRunState() {
    return "idle" as const;
  }
  activityCounts() {
    return { running: 0, queued: 0 };
  }
  async runExclusive<T>(_issueIds: string[], operation: (reservation: { enqueue(): void; closeSession(): Promise<void> }) => Promise<T>): Promise<T> {
    return operation({ enqueue() {}, async closeSession() {} });
  }
  async messageReceipt(): Promise<{ state: string }> {
    return { state: "unknown" };
  }
  async abort(): Promise<void> {}
  setMaxConcurrentIssues(): void {}
  async close(): Promise<void> {
    this.closed += 1;
    if (this.closeError) throw this.closeError;
  }
}

test("classifies malformed, unsupported and oversized request bodies as client errors", async () => {
  const fixture = await createApiFixture();
  try {
    const empty = await fixture.app.inject({ method: "POST", url: "/api/issues", headers: { "content-type": "application/json" }, payload: "" });
    assert.equal(empty.statusCode, 400);
    assert.deepEqual(empty.json(), { error: "invalid_json" });
    const malformed = await fixture.app.inject({ method: "POST", url: "/api/issues", headers: { "content-type": "application/json" }, payload: "{" });
    assert.equal(malformed.statusCode, 400);
    assert.deepEqual(malformed.json(), { error: "invalid_json" });
    const oversized = await fixture.app.inject({ method: "POST", url: "/api/issues", headers: { "content-type": "application/json" }, payload: JSON.stringify("x".repeat(1_200_000)) });
    assert.equal(oversized.statusCode, 413);
    assert.deepEqual(oversized.json(), { error: "payload_too_large" });
    const boundary = "issue-pilot-boundary";
    const fields = Array.from({ length: 65 }, (_, index) => `--${boundary}\r\nContent-Disposition: form-data; name="field${index}"\r\n\r\nx\r\n`).join("");
    const tooManyFields = await fixture.app.inject({
      method: "POST",
      url: "/api/issues",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: `${fields}--${boundary}--\r\n`,
    });
    assert.equal(tooManyFields.statusCode, 413);
    assert.deepEqual(tooManyFields.json(), { error: "payload_too_large" });
  } finally {
    await fixture.cleanup();
  }
});

test("rejects a second API before recovering the first API's active Issue state", async () => {
  const fixture = await createApiFixture(),
    connection = openDatabase(fixture.databaseFile);
  try {
    await createService(fixture.app, "Startup ownership");
    const issue = await createIssue(fixture.app, "startup-ownership");
    connection.client.prepare("UPDATE issues SET status = 'in_progress' WHERE key = ?").run(String(issue.id));
    connection.client.prepare("UPDATE issue_workspaces SET status = 'running' WHERE issue_id = (SELECT id FROM issues WHERE key = ?)").run(String(issue.id));
    await assert.rejects(buildApi({ stateRoot: fixture.root, databaseFile: fixture.databaseFile, engine: new StartupEngine(), modelCatalog, logger: false }), /application_already_running/);
    const states = connection.client
      .prepare("SELECT issues.status AS issue_status, issue_workspaces.status AS workspace_status FROM issues JOIN issue_workspaces ON issues.id = issue_workspaces.issue_id WHERE issues.key = ?")
      .all(String(issue.id));
    assert.deepEqual(
      states.map((row) => ({ ...row })),
      [{ issue_status: "in_progress", workspace_status: "running" }],
    );
    assert.equal((await fixture.app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  } finally {
    await connection.close();
    await fixture.cleanup();
  }
});

test("serves recorded Issue code after restart without fetching or rebuilding historical workspaces", async () => {
  const fixture = await createApiFixture();
  const database = openDatabase(fixture.databaseFile);
  let app: FastifyInstance | undefined;
  try {
    const remote = path.join(fixture.root, "remote");
    await git(["init", "-b", "main", remote]);
    await writeFile(path.join(remote, "README.md"), "recorded version");
    await git(["-C", remote, "add", "README.md"]);
    const commit = (message: string) => git(["-C", remote, "commit", "-am", message]);
    await commit("initial");
    await createService(fixture.app, "Restart", ["test"]);
    await registerTestRepositories(database.db, [remote]);
    await database.db.update(serviceRepositories).set({ url: remote });
    const saved = await createIssue(fixture.app, "restart", "test", "Recorded code");
    const unrelated = await createIssue(fixture.app, "restart", "test", "Unselected view");
    const [record] = await database.db
      .select()
      .from(issues)
      .where(eq(issues.key, String(saved.id)));
    const [other] = await database.db
      .select()
      .from(issues)
      .where(eq(issues.key, String(unrelated.id)));
    const projects = new IssueProjectManager(database.db, fixture.root);
    for (const issue of [record!, other!]) {
      const { runtimeRoot: workspacePath } = await projects.prepare(issue, "test", {
        change: planServiceChange(database.db, issue, issue.serviceId, { operation: "include", repositories: ["restart-1"] })!,
      });
      await database.db.update(issueWorkspaces).set({ runtimeReady: true }).where(eq(issueWorkspaces.issueId, issue.id));
      await database.db.insert(agentSessions).values({ issueId: issue.id, sessionFile: path.join(workspacePath, ".session-fixture.jsonl") });
    }
    await writeFile(path.join(remote, "README.md"), "advanced remote version");
    await commit("advance");
    const advanced = await new WorktreeManager(fixture.root).prepareShared({ url: remote, baseBranch: "main" });
    const unrelatedEvidence = path.join(advanced.workspacePath, "untracked-evidence.txt");
    await writeFile(unrelatedEvidence, "preserve unrelated snapshot evidence");

    const workspace = issueRoot(fixture.root, record!.key);
    const unrelatedManifest = path.join(issueRoot(fixture.root, other!.key), ".issue-runtime.json");
    await writeFile(unrelatedManifest, "preserve invalid manifest");
    await database.db.update(issueWorkspaces).set({ status: "ready", runtimeReady: false }).where(eq(issueWorkspaces.issueId, other!.id));
    await writeFile(path.join(issueRoot(fixture.root, other!.key), ".session-fixture.jsonl"), "");
    const unmanaged = issueRoot(fixture.root, "ISSUE-20260807-999");
    await mkdir(unmanaged);
    await writeFile(path.join(unmanaged, "unmanaged.txt"), "preserve unmanaged files");
    const [before] = await database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, record!.id));
    await fixture.stop();
    await rename(remote, remote + "-offline");

    app = await buildApi({ stateRoot: fixture.root, databaseFile: fixture.databaseFile, engine: new StartupEngine(), modelCatalog, logger: false });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal((await fetch(address + "/health")).status, 200);
    assert.equal(((await (await fetch(address + "/api/issues")).json()) as unknown[]).length, 2);
    const unprepared = await app.inject(`/api/issues/${other!.key}`);
    assert.equal(unprepared.statusCode, 200, unprepared.body);
    assert.equal(unprepared.json().workspace.sourceAvailable, false);
    assert.equal(unprepared.json().workspace.retryable, true);
    assert.equal(await readFile(path.join(unmanaged, "unmanaged.txt"), "utf8"), "preserve unmanaged files");
    const readCode = () =>
      app!.inject({
        method: "GET",
        url: `/api/issues/${record!.key}/source/file`,
        headers: { "x-issue-pilot-repository": "remote", "x-issue-pilot-path": "README.md" },
      });
    const snapshot = await readCode();
    assert.equal(snapshot.statusCode, 200, snapshot.body);
    assert.equal(snapshot.json().content, "recorded version");
    assert.equal(await readFile(unrelatedManifest, "utf8"), "preserve invalid manifest");
    const [after] = await database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, record!.id));
    assert.deepEqual(after, before);

    assert.equal(await readFile(unrelatedEvidence, "utf8"), "preserve unrelated snapshot evidence");

    const entry = path.join(workspace, "remote");
    const selectedHead = path.join(await realpath(entry), ".git", "HEAD");
    const download = `/api/issues/${record!.key}/files/download?path=remote/README.md`;
    assert.equal((await app.inject(download)).body, "recorded version");
    const recordedHead = await readFile(selectedHead, "utf8");
    await chmod(selectedHead, 0o644);
    await writeFile(selectedHead, `${advanced.baseCommit}\n`);
    for (const response of [await readCode(), await app.inject(download)]) {
      assert.equal(response.statusCode, 409, response.body);
      assert.deepEqual(response.json(), { error: "source_git_binding_invalid" });
    }
    assert.equal(await readFile(selectedHead, "utf8"), `${advanced.baseCommit}\n`);
    await writeFile(selectedHead, recordedHead);
    assert.equal((await readCode()).statusCode, 200);

    await unlink(entry);
    await symlink(advanced.workspacePath, entry);
    const mismatched = await readCode();
    assert.equal(mismatched.statusCode, 409, mismatched.body);
    assert.deepEqual(mismatched.json(), { error: "source_runtime_invalid" });
    await writeFile(path.join(workspace, "evidence.txt"), "ordinary file");
    const files = `/api/issues/${record!.key}/files`;
    assert.equal((await app.inject(files)).statusCode, 200);
    assert.equal((await app.inject(files + "/download?path=evidence.txt")).body, "ordinary file");
    const blockedDownload = await app.inject(files + "/download?path=remote/README.md");
    assert.equal(blockedDownload.statusCode, 409, blockedDownload.body);
    assert.deepEqual(blockedDownload.json(), { error: "source_runtime_invalid" });
  } finally {
    await app?.close();
    await database.close();
    await fixture.cleanup();
  }
});

test("closes Fastify exactly once when the process receives a shutdown signal", async () => {
  const target = new EventEmitter();
  let closes = 0;
  const app = {
    async close() {
      closes += 1;
    },
    log: { error() {} },
  } as unknown as FastifyInstance;
  const removeHandlers = installShutdownHandlers(app, target as never);
  target.emit("SIGTERM");
  target.emit("SIGINT");
  target.emit("SIGTERM");
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(closes, 1);
  // A repeated stop signal during close must still be handled here, not by Node's default handler.
  assert.equal(target.listenerCount("SIGTERM"), 1);
  assert.equal(target.listenerCount("SIGINT"), 1);
  assert.equal((target as EventEmitter & { exitCode?: number }).exitCode, undefined);
  removeHandlers();
  assert.equal(target.listenerCount("SIGTERM"), 0);
  assert.equal(target.listenerCount("SIGINT"), 0);
});

test("redacts nested database failures from shutdown diagnostics while retaining the SQLite code", async () => {
  const target = new EventEmitter();
  const cause = Object.assign(new Error("fixture_io_failure"), { code: "ERR_SQLITE_ERROR", errcode: 266 });
  const query = new DrizzleQueryError("insert into private_configuration values (?)", ["fixture-private-key"], cause);
  const failure = new Error("shutdown_cleanup_failed", { cause: new AggregateError([query], "cleanup_failed") });
  const logged: unknown[] = [];
  const app = {
    async close() {
      throw failure;
    },
    log: {
      error(error: unknown) {
        logged.push(error);
      },
    },
  } as unknown as FastifyInstance;
  const removeHandlers = installShutdownHandlers(app, target);
  try {
    target.emit("SIGTERM");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(logged.length, 1);
    assert.doesNotMatch(inspect(logged), /fixture-private-key|insert into private_configuration/);
    assert.match(inspect(logged), /database_operation_failed:SQLITE_IOERR/);
  } finally {
    removeHandlers();
  }
});

test("isolates shutdown reporting failures", async () => {
  const target = new EventEmitter();
  const app = {
    async close() {
      throw new Error("close_failed");
    },
    log: {
      error() {
        throw new Error("logger_failed");
      },
    },
  } as unknown as FastifyInstance;
  const removeHandlers = installShutdownHandlers(app, target as never);
  target.emit("SIGTERM");
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal((target as EventEmitter & { exitCode?: number }).exitCode, 1);
  removeHandlers();
  assert.equal(target.listenerCount("SIGTERM"), 0);
  assert.equal(target.listenerCount("SIGINT"), 0);
});

test("closes the database when Agent shutdown fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-api-close-"));
  const databaseFile = path.join(root, "issues.db");
  const engine = new StartupEngine();
  engine.closeError = new Error("agent_close_failed");
  try {
    const app = await buildApi({ stateRoot: root, databaseFile, engine, modelCatalog, logger: false });
    await assert.rejects(app.close(), /agent_close_failed/);
    const database = openDatabase(databaseFile);
    assert.deepEqual(
      database.client
        .prepare("pragma integrity_check")
        .all()
        .map((row) => ({ ...row })),
      [{ integrity_check: "ok" }],
    );
    await database.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("closes initialized resources when API assembly fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-api-startup-"));
  const databaseFile = path.join(root, "issues.db");
  const engine = new StartupEngine();
  try {
    await assert.rejects(
      buildApi({
        stateRoot: root,
        databaseFile,
        engine,
        modelCatalog,
        logger: false,
        workspacePolicy: { retentionMs: 0, highWaterBytes: 1, targetBytes: 1, maintenanceIntervalMs: 0, taskConcurrency: 1 },
      }),
      /workspace_target_must_be_below_high_water/,
    );
    assert.equal(engine.closed, 1);
    const database = openDatabase(databaseFile);
    assert.deepEqual(
      database.client
        .prepare("pragma integrity_check")
        .all()
        .map((row) => ({ ...row })),
      [{ integrity_check: "ok" }],
    );
    await database.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves assembly and cleanup failures while closing every initialized owner once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-startup-cleanup-"));
  const databaseFile = path.join(root, "issues.db");
  const engine = new StartupEngine();
  const engineFailure = new Error("fixture_engine_close_failed");
  const leaseFailure = new Error("fixture_lease_close_failed");
  engine.closeError = engineFailure;
  const lease = new ApplicationStateLease(root);
  let leaseCloses = 0;
  try {
    await assert.rejects(
      buildApi({
        stateRoot: root,
        databaseFile,
        engine,
        modelCatalog,
        logger: false,
        workspacePolicy: { retentionMs: 0, highWaterBytes: 1, targetBytes: 1, maintenanceIntervalMs: 0, taskConcurrency: 1 },
        stateLease: {
          start: () => lease.start(),
          async close() {
            leaseCloses++;
            assert.equal(engine.closed, 1);
            await lease.close();
            throw leaseFailure;
          },
        },
      }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        const failures = errorChain(error);
        assert.ok(failures.some((failure) => failure instanceof Error && failure.message === "workspace_target_must_be_below_high_water"));
        assert.ok(failures.includes(engineFailure));
        assert.ok(failures.includes(leaseFailure));
        return true;
      },
    );
    assert.equal(engine.closed, 1);
    assert.equal(leaseCloses, 1);
    const retry = await buildApi({ stateRoot: root, databaseFile, engine: new StartupEngine(), modelCatalog, logger: false });
    assert.equal((await retry.inject({ method: "GET", url: "/health" })).statusCode, 200);
    await retry.close();
  } finally {
    await lease.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("retains lease acquisition and release failures before the database opens", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-lease-cleanup-"));
  const acquisition = new Error("fixture_lease_start_failed");
  const release = new Error("fixture_lease_release_failed");
  let closes = 0;
  try {
    await assert.rejects(
      buildApi({
        stateRoot: root,
        databaseFile: path.join(root, "issues.db"),
        logger: false,
        stateLease: {
          async start() {
            throw acquisition;
          },
          async close() {
            closes++;
            throw release;
          },
        },
      }),
      (error) => {
        assert.equal(errorChain(error).filter((failure) => failure === acquisition || failure === release).length, 2);
        return true;
      },
    );
    assert.equal(closes, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retains listen and cleanup failures and removes signal handlers", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-listen-cleanup-"));
  const engine = new StartupEngine();
  const listenFailure = new Error("fixture_listen_failed");
  const cleanupFailure = new Error("fixture_listen_cleanup_failed");
  engine.closeError = cleanupFailure;
  const listen = Server.prototype.listen;
  const handlers = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  context.mock.method(Server.prototype, "listen", function (this: Server, ...args: Parameters<Server["listen"]>) {
    // The state lease uses a Unix socket; fail only the API TCP listener.
    if (typeof args[0] === "object" && args[0] && "port" in args[0]) throw listenFailure;
    return Reflect.apply(listen, this, args);
  });
  try {
    await assert.rejects(startApi({ stateRoot: root, databaseFile: path.join(root, "issues.db"), engine, modelCatalog, logger: false }), (error) => {
      const failures = errorChain(error);
      assert.ok(failures.includes(listenFailure));
      assert.ok(failures.includes(cleanupFailure));
      return true;
    });
    assert.equal(engine.closed, 1);
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], handlers);
  } finally {
    context.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("normal startup and close release process handlers and reuse saved model selection without discovery", async (context) => {
  const fixture = await createApiFixture();
  await fixture.stop();
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const listen = Server.prototype.listen;
  context.mock.method(Server.prototype, "listen", function (this: Server, ...args: Parameters<Server["listen"]>) {
    if (typeof args[0] === "object" && args[0] && "port" in args[0]) args[0] = { ...args[0], port: 0 };
    return Reflect.apply(listen, this, args);
  });
  let app: FastifyInstance | undefined;
  try {
    app = await startApi({
      stateRoot: fixture.root,
      databaseFile: fixture.databaseFile,
      engine: new StartupEngine(),
      logger: false,
      modelCatalog: {
        list: async () => {
          throw new Error("startup_must_not_discover_models");
        },
      },
    });
    assert.deepEqual((await app.inject("/health")).json(), { ok: true });
    await app.close();
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
  } finally {
    await app?.close();
    context.mock.restoreAll();
    await fixture.cleanup();
  }
});

test("HTTP preserves explicit mutation outcomes over nested conflicts without disclosing diagnostics", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Outcomes");
    const issue = await createIssue(f.app, "outcomes", "test");
    for (const outcome of ["committed", "not_committed", "unknown"] as const) {
      const sqlFailure = new DrizzleQueryError(
        "insert into private_configuration values (?)",
        ["fixture-private-key"],
        Object.assign(new Error("UNIQUE constraint failed: fixture-private-key"), { code: "ERR_SQLITE_ERROR", errcode: 2067 }),
      );
      f.engine.send = async () => {
        throw new OperationError("attachment_finalize_failed", outcome, { cause: new AggregateError([sqlFailure, new Error("fixture cleanup secret")]) });
      };
      const response = await f.app.inject({ method: "POST", url: `/api/issues/${issue.id}/agent-messages`, payload: { message: "fixture" } });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json(), { error: "attachment_finalize_failed", outcome });
      assert.doesNotMatch(response.body, /private-key|private_configuration|cleanup secret/);
    }
  } finally {
    await f.cleanup();
  }
});

test("opens the database under the effective state root when only the root is given", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-default-database-"));
  let app: FastifyInstance | undefined;
  try {
    app = await buildApi({ stateRoot: root, engine: new StartupEngine(), modelCatalog, logger: false });
    assert.equal((await app.inject("/health")).statusCode, 200);
    // A caller-chosen root must never fall back to the production database while holding a lease on root.
    assert.ok((await readFile(path.join(root, "issues.db"))).length >= 0);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
