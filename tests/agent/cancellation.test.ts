import assert from "node:assert/strict";
import { waitFor } from "../helpers/async.ts";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionBindingVersion } from "../../src/issues/edit-command.ts";
import { AgentEngine } from "../../src/agent/engine.ts";
import { loadRoundInputs } from "../../src/agent/round-inputs.ts";
import { pendingAgentMessages } from "../../src/agent/message-delivery.ts";
import { openDatabase } from "../../src/db/client.ts";
import { WorktreeRollbackFailure } from "../../src/workspace/git.ts";
import { SandboxCleanupFailure } from "../../src/agent/issue-sandbox.ts";
import { agentSessions, issues, issueWorkspaces } from "../../src/db/schema.ts";
import { createApiFixture, createIssue, createService } from "../http/fixture.ts";
import { agentRecord, peekAgent } from "../helpers/engine.ts";

test("cancels queued rounds without waiting for another Issue's slot, keeps input history and does not replay it", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const engine = new AgentEngine(
    db.db,
    f.root,
    undefined,
    (error) => {
      throw error;
    },
    undefined,
    1,
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const internal = engine as unknown as { run(id: string): Promise<void> };
  internal.run = async (id) => {
    started.push(id);
    await gate;
  };
  try {
    await createService(f.app, "Cancel");
    await createIssue(f.app, "cancel", "test");
    await createIssue(f.app, "cancel", "test");
    const [first, second] = await db.db.select().from(issues);
    engine.enqueue(first!.id);
    await waitFor(() => started.length === 1);
    // The Issue is unbound when cancellation starts, but admission wins during authorization.
    const authorized = Promise.withResolvers<void>();
    const stale = engine.abort(second!.id, () => authorized.promise, "unbound");
    await engine.send(second!.id, "Keep this message in the conversation");
    authorized.resolve();
    assert.equal(engine.getRunState(second!.id), "queued");
    const binding = db.db.select().from(agentSessions).where(eq(agentSessions.issueId, second!.id)).get()!;
    await assert.rejects(stale, /agent_session_changed/);
    assert.equal(engine.getRunState(second!.id), "queued");
    assert.equal(pendingAgentMessages(SessionManager.open(binding.sessionFile)).length, 1);
    const version = sessionBindingVersion(second!.id, binding.sessionFile);
    await Promise.all([
      engine.abort(second!.id, undefined, version),
      assert.rejects(engine.abort(second!.id, undefined, "unbound"), /agent_session_changed/),
      engine.abort(second!.id, undefined, version),
    ]);
    assert.equal(engine.getRunState(second!.id), "idle");
    assert.equal(engine.getRunState(first!.id), "running");
    assert.deepEqual(started, [first!.id]);
    const manager = SessionManager.open(binding.sessionFile);
    assert.deepEqual(pendingAgentMessages(manager), []);
    assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "issue-pilot-user"));
    await engine.abort(second!.id);
    release();
    engine.enqueue(second!.id);
    await waitFor(() => started.includes(second!.id));
  } finally {
    release();
    await engine.close();
    db.close();
    await f.cleanup();
  }
});

for (const failure of [new WorktreeRollbackFailure(new Error("fixture_restore_failure")), new SandboxCleanupFailure([new Error("fixture_cleanup_failure")], "issue_tool_cleanup_failed")])
  test(`cancellation with ${failure.message} is a failed workspace, not a clean stop`, async () => {
    const f = await createApiFixture();
    const db = openDatabase(f.databaseFile),
      errors: unknown[] = [];
    const engine = new AgentEngine(db.db, f.root, undefined, (error) => errors.push(error));
    const internal = engine as unknown as { run(id: string): Promise<void>; roundSignal(id: string): AbortSignal };
    const started = Promise.withResolvers<void>();
    internal.run = async (id) => {
      const signal = internal.roundSignal(id);
      const aborted = new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      started.resolve();
      await aborted;
      throw failure;
    };
    try {
      await createService(f.app, "Rollback");
      await createIssue(f.app, "rollback", "test");
      const id = f.engine.enqueued[0]!;
      engine.enqueue(id);
      await started.promise;
      await assert.rejects(engine.abort(id), (error) => error instanceof AggregateError && error.errors.includes(failure));
      const [workspace] = await db.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, id));
      assert.equal(workspace?.status, "failed");
      assert.equal(workspace.lastError, failure.message);
      assert.deepEqual(errors, [failure]);
      assert.equal(engine.getRunState(id), "idle");
    } finally {
      await engine.close();
      db.close();
      await f.cleanup();
    }
  });

test("cancellation state-write failure is reported to the caller and releases the stopping reservation", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const errors: unknown[] = [];
  const engine = new AgentEngine(db.db, f.root, undefined, (error) => errors.push(error));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const internal = engine as unknown as { run(id: string): Promise<void>; roundSignal(id: string): AbortSignal };
  let started = false;
  internal.run = async (id) => {
    started = true;
    await gate;
    internal.roundSignal(id);
  };
  try {
    await createService(f.app, "Statefailure");
    await createIssue(f.app, "statefailure", "test");
    const [issue] = await db.db.select().from(issues);
    db.client.exec("CREATE TRIGGER refuse_cancel BEFORE UPDATE ON issues BEGIN SELECT RAISE(ABORT, 'injected_failure'); END");
    engine.enqueue(issue!.id);
    await waitFor(() => started);
    const stopping = engine.abort(issue!.id);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.throws(() => engine.enqueue(issue!.id), /issue_already_running/);
    release();
    await assert.rejects(stopping, /agent_abort_failed/);
    assert.equal(engine.getRunState(issue!.id), "idle");
    assert.equal(errors.length, 1);
    db.client.exec("DROP TRIGGER refuse_cancel");
    await engine.runExclusive([issue!.id], async () => undefined);
    await engine.abort(issue!.id);
  } finally {
    release();
    await engine.close();
    db.close();
    await f.cleanup();
  }
});

for (const retireAfterRound of [false, true]) {
  // run() marks read-only (prod/test) sessions for retirement; dev sessions stay reusable.
  const outcome = retireAfterRound ? "retires a read-only session" : "preserves a reusable dev session";
  test(`running cancellation calls Pi abort, ${outcome}, drains before accepting new work and reauthorizes`, async () => {
    const f = await createApiFixture();
    const db = openDatabase(f.databaseFile);
    const errors: unknown[] = [];
    const engine = new AgentEngine(db.db, f.root, undefined, (error) => errors.push(error));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let aborted = 0,
      stopped = 0;
    const internal = engine as unknown as { run(id: string): Promise<void>; roundSignal(id: string): AbortSignal };
    let started = false;
    internal.run = async (id) => {
      started = true;
      await gate;
      internal.roundSignal(id);
    };
    try {
      await createService(f.app, "Running");
      await createIssue(f.app, "running", "test");
      const [issue] = await db.db.select().from(issues);
      const managed = {
        session: {
          async abort() {
            aborted++;
            release();
          },
        },
        async stop() {
          stopped++;
        },
        retireAfterRound,
        // Prepared from the Issue's current round inputs, so cancellation may keep it for the next round.
        inputKey: loadRoundInputs(db.db, issue!.id).key,
      };
      agentRecord(internal, issue!.id).session = managed;
      engine.enqueue(issue!.id);
      await waitFor(() => started);
      await assert.rejects(
        engine.abort(issue!.id, async () => {
          throw new Error("inactive");
        }),
        /inactive/,
      );
      assert.equal(aborted, 0);
      await engine.abort(issue!.id);
      assert.equal(aborted, 1);
      assert.equal(stopped, retireAfterRound ? 1 : 0);
      assert.equal(peekAgent(internal, issue!.id)?.session, retireAfterRound ? undefined : managed);
      assert.equal(engine.getRunState(issue!.id), "idle");
      assert.deepEqual(errors, []);
      const [current] = await db.db.select().from(issues).where(eq(issues.id, issue!.id));
      assert.equal(current!.status, "open");
      await engine.runExclusive([issue!.id], async () => undefined);
    } finally {
      release();
      await engine.close();
      db.close();
      await f.cleanup();
    }
  });
}

test("a failed Pi abort is reported to the caller after the running round still ends", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const engine = new AgentEngine(db.db, f.root, undefined, () => undefined);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let aborted = 0;
  const internal = engine as unknown as { run(id: string): Promise<void>; roundSignal(id: string): AbortSignal };
  let started = false;
  internal.run = async (id) => {
    started = true;
    await gate;
    internal.roundSignal(id);
  };
  try {
    await createService(f.app, "Abortfailure");
    await createIssue(f.app, "abortfailure", "test");
    const [issue] = await db.db.select().from(issues);
    agentRecord(internal, issue!.id).session = {
      session: {
        async abort() {
          aborted++;
          release();
          throw new Error("pi_abort_failed");
        },
      },
      async stop() {},
      retireAfterRound: false,
    };
    engine.enqueue(issue!.id);
    await waitFor(() => started);
    await assert.rejects(engine.abort(issue!.id), (error: AggregateError) => error.message === "agent_abort_failed" && /pi_abort_failed/.test(String(error.errors[0])));
    assert.equal(aborted, 1);
    assert.equal(engine.getRunState(issue!.id), "idle");
  } finally {
    release();
    await engine.close();
    db.close();
    await f.cleanup();
  }
});

test("cancelling during preparation releases the personal SSH environment", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const errors: unknown[] = [];
  const engine = new AgentEngine(db.db, f.root, undefined, (error) => errors.push(error));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const closed: string[] = [];
  const internal = engine as unknown as {
    run(id: string): Promise<void>;
    roundSignal(id: string): AbortSignal;
  };
  let started = false;
  internal.run = async (id) => {
    // run() records these before preparation and before any session exists.
    agentRecord(internal, id).personalGit = {
      env: {},
      async close() {
        closed.push("git");
      },
    };
    started = true;
    await gate;
    internal.roundSignal(id);
  };
  try {
    await createService(f.app, "Preparing");
    await createIssue(f.app, "preparing", "test");
    const [issue] = await db.db.select().from(issues);
    engine.enqueue(issue!.id);
    await waitFor(() => started);
    const stopping = engine.abort(issue!.id);
    release();
    await stopping;
    assert.deepEqual(closed, ["git"]);
    assert.equal(Boolean(peekAgent(internal, issue!.id)?.personalGit), false);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await engine.close();
    db.close();
    await f.cleanup();
  }
});
