import assert from "node:assert/strict";
import { waitFor } from "../helpers/async.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { createPrivateSessionManager } from "../../src/agent/pi-session.ts";

import { applicationParameterBounds } from "../../src/configuration/parameters.ts";
import type { AgentReservation } from "../../src/agent/contracts.ts";
import { AgentEngine } from "../../src/agent/engine.ts";
import { repositoryPreparationMode } from "../../src/workspace/project.ts";
import type { RunEvent } from "../../src/agent/events.ts";
import { agentRecord, peekAgent } from "../helpers/engine.ts";

// The scheduling doubles keep their controlled branches, but admission still syncs an existing file.
let unusedStateRoot: string;
let sharedSessionFile: string;
const fixtureIssueKey = "ISSUE-20261107-001";
async function fixtureSessionFile(root: string, key = fixtureIssueKey) {
  const directory = issueRoot(root, key);
  return (await createPrivateSessionManager(directory, directory)).getSessionFile()!;
}

/** A synchronous Drizzle update double: returning() yields the selected rows; run() writes without rows. */
function updateDouble(rows: () => unknown[] = () => [{ id: "issue-1" }], run: () => void = () => {}) {
  return {
    returning: () => {
      const result = rows();
      return { all: () => result, get: () => result[0] };
    },
    run,
  };
}

/** Sync drivers run the transaction callback inline and return its result. */
const runTransaction =
  <T, Value>(transaction: T) =>
  (operation: (value: T) => Value) =>
    operation(transaction);

before(async () => {
  unusedStateRoot = await mkdtemp(join(tmpdir(), "issue-pilot-engine-unused-"));
  await claimIssueRoot(unusedStateRoot, fixtureIssueKey);
  sharedSessionFile = await fixtureSessionFile(unusedStateRoot);
});
after(async () => {
  await rm(unusedStateRoot, { recursive: true, force: true });
});

test("bounds concurrent Issue rounds while retaining reservations and draining queued work on close", async () => {
  const published: RunEvent[] = [];
  const engine = new AgentEngine({} as never, unusedStateRoot, (event) => published.push(event), undefined, undefined, 1);
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const second = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const started: string[] = [];
  (engine as unknown as { run(id: string): Promise<void> }).run = async (id) => {
    started.push(id);
    await (id === "first" ? first : second);
  };
  try {
    assert.equal(engine.getRunState("second"), "idle");
    engine.enqueue("first");
    engine.enqueue("second");
    await waitFor(() => started.length === 1);
    assert.deepEqual(started, ["first"]);
    assert.equal(engine.getRunState("first"), "running");
    assert.equal(engine.getRunState("second"), "queued");
    assert.equal(engine.isRunning("second"), true);
    await assert.rejects(
      engine.runExclusive(["second"], async () => undefined),
      /issue_already_running/,
    );
    let closed = false;
    const closing = engine.close().then(() => {
      closed = true;
    });
    releaseFirst();
    await waitFor(() => started.length === 2);
    assert.equal(engine.getRunState("first"), "idle");
    assert.equal(engine.getRunState("second"), "running");
    assert.equal(closed, false);
    releaseSecond();
    await closing;
    assert.equal(engine.isRunning("second"), false);
    assert.equal(engine.getRunState("second"), "idle");
    assert.equal(closed, true);
    assert.deepEqual(
      published.filter((event) => event.issueId === "second" && event.event.type === "issue_run_state").map((event) => event.event.type === "issue_run_state" && event.event.state),
      ["queued", "running", "idle"],
    );
  } finally {
    releaseFirst();
    releaseSecond();
    await engine.close();
  }
});

test("applies concurrency changes to queued rounds without interrupting running rounds", async () => {
  const engine = new AgentEngine({} as never, unusedStateRoot, undefined, undefined, undefined, 1);
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  (engine as unknown as { run(id: string): Promise<void> }).run = (id) =>
    new Promise<void>((resolve) => {
      started.push(id);
      releases.set(id, resolve);
    });
  try {
    assert.deepEqual(engine.activityCounts(), { running: 0, queued: 0 });
    for (const id of ["a", "b", "c", "d"]) engine.enqueue(id);
    await waitFor(() => started.length === 1);
    assert.deepEqual(engine.activityCounts(), { running: 1, queued: 3 });
    engine.setMaxConcurrentIssues(3);
    await waitFor(() => started.length === 3);
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(engine.getRunState("d"), "queued");
    assert.deepEqual(engine.activityCounts(), { running: 3, queued: 1 });

    engine.setMaxConcurrentIssues(1);
    assert.deepEqual(
      ["a", "b", "c"].map((id) => engine.getRunState(id)),
      ["running", "running", "running"],
    );
    releases.get("a")!();
    releases.get("b")!();
    await waitFor(() => engine.getRunState("b") === "idle");
    assert.equal(engine.getRunState("d"), "queued");
    releases.get("c")!();
    await waitFor(() => started.length === 4);
    assert.equal(engine.getRunState("d"), "running");
    await waitFor(() => engine.getRunState("c") === "idle");
    assert.deepEqual(engine.activityCounts(), { running: 1, queued: 0 });

    for (const invalid of [0, 1.5, applicationParameterBounds.numbers.maxConcurrentIssues.maximum + 1]) assert.throws(() => engine.setMaxConcurrentIssues(invalid), /invalid_agent_concurrency/);
  } finally {
    for (const release of releases.values()) release();
    await engine.close();
  }
});

test("selects repository preparation modes from environment and issue type", () => {
  assert.equal(repositoryPreparationMode("prod", { type: "smart_analysis" }), "shared");
  assert.equal(repositoryPreparationMode("test", { type: "smart_analysis" }), "shared");
  assert.equal(repositoryPreparationMode("dev", { type: "defect_fix" }), "hotfix");
  assert.equal(repositoryPreparationMode("dev", { type: "feature_development" }), "feature");
});

test("reserves issues against concurrent Agent activity and always releases reservations", async () => {
  const engine = new AgentEngine({} as never, unusedStateRoot);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const exclusive = engine.runExclusive(["issue-1"], async () => {
    assert.equal(engine.isRunning("issue-1"), false);
    assert.throws(() => engine.enqueue("issue-1"), /issue_already_running/);
    await assert.rejects(engine.send("issue-1", "message"), /issue_already_running/);
    await blocked;
    throw new Error("operation_failed");
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  await assert.rejects(
    engine.runExclusive(["issue-1"], async () => undefined),
    /issue_already_running/,
  );
  release();
  await assert.rejects(exclusive, /operation_failed/);
  let expiredReservation: AgentReservation | undefined;
  await engine.runExclusive(["issue-1"], async (reservation) => {
    expiredReservation = reservation;
  });
  assert.throws(() => expiredReservation!.enqueue("issue-1"), /issue_not_reserved/);
  await assert.rejects(expiredReservation!.closeSession("issue-1"), /issue_not_reserved/);
});

test("drains active reservations before closing and rejects new activity", async () => {
  const engine = new AgentEngine({} as never, unusedStateRoot);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reservation = engine.runExclusive(["issue-1"], async () => {
    await gate;
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  let closed = false;
  const closing = engine.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(closed, false);
  assert.throws(() => engine.enqueue("issue-2"), /agent_engine_closing/);
  await assert.rejects(engine.send("issue-2", "message"), /agent_engine_closing/);
  await assert.rejects(
    engine.runExclusive(["issue-2"], async () => undefined),
    /agent_engine_closing/,
  );
  release();
  await reservation;
  await closing;
  assert.equal(closed, true);
});

test("attempts to stop every session when closing", async () => {
  const engine = new AgentEngine({} as never, unusedStateRoot);
  const stopped: string[] = [];
  const internal = engine as unknown as {};
  agentRecord(internal, "issue-1").session = {
    async stop() {
      stopped.push("issue-1");
      throw new Error("stop_failed");
    },
  };
  agentRecord(internal, "issue-2").session = {
    async stop() {
      stopped.push("issue-2");
    },
  };
  await assert.rejects(engine.close(), /agent_close_failed/);
  assert.deepEqual(stopped, ["issue-1", "issue-2"]);
});

for (const [sessionFails, gitFails] of [
  [true, true],
  [true, false],
  [false, true],
])
  test(`retains session and Git cleanup failures and always closes the checkout lease (${sessionFails}, ${gitFails})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-engine-cleanup-"));
    const engine = new AgentEngine({} as never, root);
    const internal = engine as unknown as {};
    const sessionError = new Error("fixture_session_stop_failed"),
      gitError = new Error("fixture_git_cleanup_failed");
    const calls: string[] = [];
    agentRecord(internal, "issue-1").session = {
      async stop() {
        calls.push("session");
        if (sessionFails) throw sessionError;
      },
    };
    agentRecord(internal, "issue-1").checkoutLease = {
      close() {
        calls.push("lease");
      },
    };
    agentRecord(internal, "issue-1").personalGit = {
      env: {},
      async close() {
        calls.push("git");
        if (gitFails) throw gitError;
      },
    };
    try {
      await assert.rejects(
        engine.runExclusive(["issue-1"], (reservation) => reservation.closeSession("issue-1")),
        (error) => {
          if (sessionFails && gitFails) {
            assert(error instanceof AggregateError);
            assert.equal(error.message, "agent_session_close_failed");
            assert.deepEqual(error.errors, [sessionError, gitError]);
          } else assert.equal(error, sessionFails ? sessionError : gitError);
          return true;
        },
      );
      assert.deepEqual(calls, ["session", "lease", "git"]);
      assert.equal(Boolean(peekAgent(internal, "issue-1")?.session), false);
      assert.equal(Boolean(peekAgent(internal, "issue-1")?.personalGit), false);
      assert.equal(Boolean(peekAgent(internal, "issue-1")?.checkoutLease), false);
      await engine.runExclusive(["issue-1"], (reservation) => reservation.closeSession("issue-1"));
      assert.deepEqual(calls, ["session", "lease", "git"]);
    } finally {
      await engine.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("retains an accepted message without dispatching it after the Issue becomes resolved", async () => {
  let status = "pending";
  let recorded = 0;
  let prompted = 0;
  let workspaceUpdates = 0;
  const published: RunEvent[] = [];
  const issueSelect = { from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status }] }) }) };
  const transaction = {
    update: (_table: unknown) => ({
      set: () => ({
        where: () =>
          updateDouble(
            () => (status === "open" || status === "pending" ? [{ id: "issue-1" }] : []),
            () => {
              workspaceUpdates += 1;
            },
          ),
      }),
    }),
  };
  const database = {
    select: () => issueSelect,
    transaction: runTransaction(transaction),
  };
  const engine = new AgentEngine(database as never, unusedStateRoot, (event) => published.push(event));
  const internal = engine as unknown as { issueQueue: { run<T>(key: string, operation: () => Promise<T>): Promise<T> } };
  agentRecord(internal, "issue-1").session = {
    streaming: false,
    session: {
      sessionManager: {
        getSessionFile: () => sharedSessionFile,
        getBranch: () => [],
        appendCustomEntry() {
          recorded += 1;
        },
      },
      async prompt() {
        prompted += 1;
      },
    },
    async prompt() {
      prompted += 1;
    },
    async stop() {},
  };
  await internal.issueQueue.run("issue-1", async () => {
    await engine.send("issue-1", "queued message");
    status = "resolved";
  });
  await waitFor(() => !engine.isRunning("issue-1"));
  assert.equal(recorded, 1);
  assert.equal(prompted, 0);
  assert.equal(workspaceUpdates, 0);
  assert.deepEqual(
    published.filter((event) => event.event.type !== "issue_run_state").map((event) => event.event.type),
    ["issue_user"],
  );
});

test("input admitted during a retiring read-only round stays queued and its round prepares a fresh session", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void; run(issueId: string, message: string): Promise<void> };
  const manager = await createPrivateSessionManager(issueRoot(unusedStateRoot, fixtureIssueKey), issueRoot(unusedStateRoot, fixtureIssueKey));
  const scheduled: Array<() => Promise<void>> = [];
  const dispatched: string[] = [];
  internal.schedule = (_id, operation) => {
    scheduled.push(operation);
  };
  internal.run = async (_id, message) => {
    dispatched.push(message);
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    retireAfterRound: true,
    session: { sessionManager: manager },
    async stop() {},
  };
  await engine.send("issue-1", "follow-up", undefined, [], undefined, { id: "read-only-follow-up", subject: "user" });
  const admission = manager.getEntries().find((entry) => entry.type === "custom" && entry.customType === "issue-pilot-user");
  assert.ok(admission && admission.type === "custom");
  assert.equal((admission.data as { delivery: { state: string } }).delivery.state, "queued");
  assert.equal(scheduled.length, 1);
  // The preceding round retires its session; dispatch must prepare a new one using the durable input.
  agentRecord(internal, "issue-1").session = undefined;
  await scheduled[0]!();
  assert.deepEqual(dispatched, ["follow-up"]);
});

test("a round whose session was stopped by another failure path is not finalized as complete", async () => {
  const statusWrites: string[] = [];
  const transaction = {
    update: () => ({
      set: (values: { status?: string }) => ({
        where: () =>
          updateDouble(() => {
            if (values.status) statusWrites.push(values.status);
            return [{ id: "issue-1", issueId: "issue-1" }];
          }),
      }),
    }),
  };
  const database = { transaction: runTransaction(transaction) };
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const internal = engine as unknown as {
    promptExisting(issueId: string, managed: unknown, message: string): Promise<void>;
  };
  const managed = {
    streaming: true,
    session: { sessionManager: { getBranch: () => [] } },
    async prompt() {
      // A failed admission elsewhere stops the live session; Pi then resolves the aborted prompt normally.
      agentRecord(internal, "issue-1").session = undefined;
    },
    async stop() {},
  };
  agentRecord(internal, "issue-1").session = managed;
  await assert.rejects(internal.promptExisting("issue-1", managed, "work"), /agent_session_changed/);
  // markRunning wrote in_progress/running; finalizeRun (ready/pending) never ran.
  assert.deepEqual(statusWrites, ["in_progress", "running"]);
});

test("isolates publisher failures after recording a message for a live session", async () => {
  const reported: unknown[] = [];
  let recorded = 0;
  const database = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress" }] }) }) }) };
  const engine = new AgentEngine(
    database as never,
    unusedStateRoot,
    () => {
      throw new Error("publisher_failed");
    },
    (error) => reported.push(error),
  );
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void };
  let scheduled = 0;
  internal.schedule = () => {
    scheduled += 1;
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => sharedSessionFile,
        getBranch: () => [],
        appendCustomEntry() {
          recorded += 1;
        },
      },
    },
    async stop() {},
  };

  await engine.send("issue-1", "record despite observer failure");
  assert.equal(recorded, 1);
  assert.equal(scheduled, 1);
  assert.match(String(reported[0]), /publisher_failed/);
  assert.equal(Boolean(peekAgent(internal, "issue-1")?.session), true);
});

test("closes the live session when admission cannot be persisted", async () => {
  let stopped = false;
  const database = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress" }] }) }) }) };
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const internal = engine as unknown as {};
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => sharedSessionFile,
        getBranch: () => [],
        appendCustomEntry() {
          throw new Error("record_failed");
        },
      },
    },
    async stop() {
      stopped = true;
    },
  };

  await assert.rejects(engine.send("issue-1", "accepted but not recorded"), /record_failed/);
  assert.equal(stopped, true);
  assert.equal(Boolean(peekAgent(internal, "issue-1")?.session), false);
  assert.equal(engine.isRunning("issue-1"), false);
});

test("finishes failed run cleanup before starting queued work", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-engine-order-"));
  const events: string[] = [],
    states: string[] = [];
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const transaction = { update: () => ({ set: () => ({ where: () => updateDouble() }) }) };
  const database = { transaction: runTransaction(transaction) };
  const engine = new AgentEngine(database as never, root, (event) => {
    if (event.event.type === "issue_run_state") states.push(event.event.state);
  });
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void };
  agentRecord(internal, "issue-1").session = {
    async stop() {
      events.push("cleanup-start");
      entered();
      await gate;
      events.push("cleanup-end");
    },
  };
  try {
    internal.schedule("issue-1", async () => {
      events.push("first");
      throw new Error("first_run_failed");
    });
    internal.schedule("issue-1", async () => {
      events.push("second");
    });
    await ready;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(events, ["first", "cleanup-start"]);
    assert.equal(engine.getRunState("issue-1"), "running", "cleanup still owns the execution slot");
    assert.deepEqual(states, ["queued", "running"]);
    release();
    await waitFor(() => !engine.isRunning("issue-1"));
    assert.deepEqual(events, ["first", "cleanup-start", "cleanup-end", "second"]);
    assert.deepEqual(states, ["queued", "running", "queued", "running", "idle"]);
  } finally {
    release();
    await waitFor(() => !engine.isRunning("issue-1"));
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reopens a session for a queued message after the preceding round failed", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-engine-queued-"));
  await claimIssueRoot(root, fixtureIssueKey);
  let started!: () => void, fail!: () => void, stopping!: () => void, release!: () => void;
  const prompting = new Promise<void>((resolve) => {
      started = resolve;
    }),
    failure = new Promise<void>((resolve) => {
      fail = resolve;
    });
  const stopped = new Promise<void>((resolve) => {
      stopping = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const transaction = { update: () => ({ set: () => ({ where: () => updateDouble() }) }) };
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "pending" }] }) }) }),
    transaction: runTransaction(transaction),
  };
  const sessionFile = await fixtureSessionFile(root);
  const engine = new AgentEngine(database as never, root),
    recorded: string[] = [],
    reopened: Array<string | undefined> = [];
  const internal = engine as unknown as { run(issueId: string, message?: string): Promise<void>; roundInputKey(issueId: string): string };
  internal.run = async (_issueId, message) => {
    reopened.push(message);
  };
  // The live session was prepared from the round inputs the database double still yields.
  internal.roundInputKey = () => "fixture-inputs";
  agentRecord(internal, "issue-1").session = {
    streaming: false,
    inputKey: "fixture-inputs",
    session: {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, data: { message: string }) {
          recorded.push(data.message);
        },
      },
    },
    async prompt() {
      started();
      await failure;
      throw new Error("first_round_failed");
    },
    async stop() {
      stopping();
      await gate;
    },
  };
  try {
    await engine.send("issue-1", "first");
    await prompting;
    await engine.send("issue-1", "second");
    fail();
    await stopped;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(reopened, []);
    release();
    await waitFor(() => !engine.isRunning("issue-1"));
    assert.deepEqual(recorded, ["first", "second"]);
    assert.deepEqual(reopened, ["second"]);
  } finally {
    fail();
    release();
    await waitFor(() => !engine.isRunning("issue-1"));
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports background execution failures even when cleanup and failure persistence succeed", async () => {
  const reported: unknown[] = [],
    updates: Array<{ status?: string; lastError?: string }> = [];
  const transaction = {
    update: () => ({
      set: (values: (typeof updates)[number]) => {
        updates.push(values);
        return { where: () => updateDouble() };
      },
    }),
  };
  const database = { transaction: runTransaction(transaction) };
  const failure = new Error("provider failed at /private/fixture-path");
  const contexts: unknown[] = [];
  const engine = new AgentEngine(database as never, unusedStateRoot, undefined, (error, context) => {
    reported.push(error);
    contexts.push(context);
    throw new Error("logger_failed");
  });
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void };
  let nextRound = false;
  try {
    internal.schedule("issue-1", async () => {
      throw failure;
    });
    internal.schedule("issue-1", async () => {
      nextRound = true;
    });
    await waitFor(() => !engine.isRunning("issue-1"));
    assert.deepEqual(reported, [failure]);
    assert.deepEqual(contexts, [{ issueId: "issue-1" }]);
    assert.equal(updates.find((update) => update.status === "failed")?.lastError, "agent_run_failed");
    assert.equal(nextRound, true);
  } finally {
    await engine.close();
  }
});

test("reports background cleanup failures without leaking logger errors", async () => {
  const reported: unknown[] = [];
  const database = {
    transaction() {
      throw new Error("reporting_failed");
    },
  };
  const engine = new AgentEngine(database as never, unusedStateRoot, undefined, (error) => {
    reported.push(error);
    throw new Error("logger_failed");
  });
  const internal = engine as unknown as {
    schedule(issueId: string, operation: () => Promise<void>): void;
  };
  agentRecord(internal, "issue-1").session = {
    async stop() {
      throw new Error("stop_failed");
    },
  };
  internal.schedule("issue-1", async () => {
    throw new Error("agent_failed");
  });
  await waitFor(() => reported.length === 1 && !engine.isRunning("issue-1"));
  const failure = reported[0];
  assert.ok(failure instanceof AggregateError);
  assert.equal(failure.message, "agent_failure_cleanup_failed");
  assert.deepEqual(failure.errors.map(String), ["Error: agent_failed", "Error: stop_failed", "Error: reporting_failed"]);
});

test("a failed Agent operation disposes and revokes its SDK session", async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-engine-"));
  let stopped = false;
  const published: RunEvent[] = [];
  const transaction = { update: () => ({ set: () => ({ where: () => updateDouble() }) }) };
  const database = { transaction: runTransaction(transaction) };
  const engine = new AgentEngine(database as never, root, (event) => published.push(event));
  const internal = engine as unknown as {
    schedule(issueId: string, operation: () => Promise<void>): void;
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    async stop() {
      stopped = true;
    },
  };

  try {
    internal.schedule("issue-1", async () => {
      throw new Error("agent_failed");
    });
    await waitFor(() => published.some((event) => event.event.type === "issue_status" && event.event.status === "error"));
    assert.equal(Boolean(peekAgent(internal, "issue-1")?.session), false);
    assert.equal(stopped, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
