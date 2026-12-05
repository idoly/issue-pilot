import assert from "node:assert/strict";
import { waitFor } from "../helpers/async.ts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { createPrivateSessionManager } from "../../src/agent/pi-session.ts";

import { applicationParameterBounds } from "../../src/configuration/parameters.ts";
import type { AgentReservation } from "../../src/agent/contracts.ts";
import { AgentEngine } from "../../src/agent/engine.ts";
import { pendingAgentMessages } from "../../src/agent/message-delivery.ts";
import { DomainError } from "../../src/domain/errors.ts";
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
  for (const key of [fixtureIssueKey, "ISSUE-20261103-001", "ISSUE-20261103-002", "ISSUE-20261103-003"]) await claimIssueRoot(unusedStateRoot, key);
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
    for (const id of ["a", "b", "c", "d"]) engine.enqueue(id);
    await waitFor(() => started.length === 1);
    engine.setMaxConcurrentIssues(3);
    await waitFor(() => started.length === 3);
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(engine.getRunState("d"), "queued");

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

    for (const invalid of [0, 1.5, applicationParameterBounds.numbers.maxConcurrentIssues.maximum + 1]) assert.throws(() => engine.setMaxConcurrentIssues(invalid), /invalid_agent_concurrency/);
  } finally {
    for (const release of releases.values()) release();
    await engine.close();
  }
});

test("selects repository preparation modes from environment and issue type", () => {
  assert.equal(repositoryPreparationMode("prod", "smart_analysis"), "shared");
  assert.equal(repositoryPreparationMode("test", "smart_analysis"), "shared");
  assert.equal(repositoryPreparationMode("dev", "defect_fix"), "hotfix");
  assert.equal(repositoryPreparationMode("dev", "feature_development"), "feature");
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

test("persists streaming admissions before serialized dispatch, including uncertain failures", async () => {
  const records: string[] = [];
  const steers: string[] = [];
  const steeredImages: unknown[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const database = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress" }] }) }) }) };
  const reported: Array<{ error: unknown; context: unknown }> = [];
  const engine = new AgentEngine(database as never, unusedStateRoot, undefined, (error, context) => reported.push({ error, context }));
  const internal = engine as unknown as {};
  let call = 0;
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => sharedSessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, value: { message: string }) {
          records.push(value.message);
        },
      },
      getSteeringMessages: () => [],
      async steer(message: string, images?: unknown[]) {
        steers.push(message);
        steeredImages.push(images);
        call += 1;
        if (call === 1) await firstGate;
        if (call === 2) throw new Error("steer_failed");
      },
    },
    async stop() {},
  };

  const first = engine.send("issue-1", "first", undefined, [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }]);
  const second = engine.send("issue-1", "second");
  await waitFor(() => steers.length === 1);
  assert.equal(steers[0]?.includes("first"), true);
  assert.deepEqual(steeredImages[0], [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }]);
  assert.equal(records.length, 1);
  releaseFirst();
  await first;
  // The admission already reads started and Pi input handlers may have acted: unknown, never "unsent".
  await assert.rejects(second, (error: unknown) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, "agent_message_outcome_unknown");
    assert.equal(error.statusCode, 409);
    assert.match(String((error.cause as Error).message), /steer_failed/);
    return true;
  });
  assert.equal(steers[1]?.includes("second"), true);
  assert.deepEqual(records, ["first", "second"]);
  assert.deepEqual(
    reported.map(({ error, context }) => [(error as Error).message, context]),
    [["steer_failed", { issueId: "issue-1", issueKey: fixtureIssueKey }]],
  );
  assert.equal(engine.isRunning("issue-1"), false);
});

test("does not steer a new message past an earlier message still queued for the next round", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-001", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const sessionFile = await fixtureSessionFile(unusedStateRoot, "ISSUE-20261103-001");
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void };
  const steers: string[] = [];
  const records: string[] = [];
  const scheduled: Array<() => Promise<void>> = [];
  internal.schedule = (_issueId, operation) => {
    scheduled.push(operation);
  };
  // A message accepted while the round was preparing waits as a queued entry in the live session.
  const queued = {
    type: "custom",
    customType: "issue-pilot-user",
    id: "queued-first",
    data: { message: "first", delivery: { version: 1, state: "queued", serviceId: "service", environmentId: "environment" } },
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getBranch: () => [queued],
        appendCustomEntry(_type: string, data: { message: string }) {
          records.push(data.message);
          return "queued-second";
        },
      },
      getSteeringMessages: () => [],
      async steer(message: string) {
        steers.push(message);
      },
    },
    async stop() {},
  };
  await engine.send("issue-1", "second");
  assert.deepEqual(steers, []);
  assert.deepEqual(records, ["second"]);
  assert.equal(scheduled.length, 1);
});

test("read-only streaming sessions persist follow-ups for a freshly prepared round without calling Pi steer", async () => {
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
    session: {
      sessionManager: manager,
      async steer() {
        assert.fail("Read-only follow-up entered transient Pi queue");
      },
    },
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

test("queues slash commands sent while streaming for the next round instead of steering them", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-001", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const sessionFile = await fixtureSessionFile(unusedStateRoot, "ISSUE-20261103-001");
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const internal = engine as unknown as { schedule(issueId: string, operation: () => Promise<void>): void };
  const steers: string[] = [];
  const records: Array<{ message: string; state: string }> = [];
  const scheduled: Array<() => Promise<void>> = [];
  internal.schedule = (_issueId, operation) => {
    scheduled.push(operation);
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, data: { message: string; delivery: { state: string } }) {
          records.push({ message: data.message, state: data.delivery.state });
          return "queued-command";
        },
      },
      getSteeringMessages: () => [],
      async steer(message: string) {
        steers.push(message);
      },
    },
    async stop() {},
  };
  await engine.send("issue-1", "/compact");
  assert.deepEqual(steers, []);
  // Never marked started, so a retry cannot report an unsent command as delivered.
  assert.deepEqual(records, [{ message: "/compact", state: "queued" }]);
  assert.equal(scheduled.length, 1);
});

/** A live session whose prompt runs until released; steers land in a Pi-like queue the test inspects. */
function lateSteerFixture(engine: AgentEngine, issueKey: string, sessionManager: unknown, steering: string[] = [], outcome: "complete" | "fail" = "complete") {
  const internal = engine as unknown as {
    schedule(issueId: string, operation: () => Promise<void>): void;
    promptRound(issueId: string, managed: unknown, prompt: string, images: unknown[], command: undefined): Promise<void>;
    finalizeRun(issueId: string): Promise<void>;
    waitForIdle(): Promise<void>;
  };
  internal.finalizeRun = async () => undefined;
  const state = { streaming: false, steering, cleared: 0 };
  let finishPrompt!: () => void;
  const managed = {
    get streaming() {
      return state.streaming;
    },
    session: {
      sessionManager,
      getSteeringMessages: () => state.steering,
      clearQueue() {
        state.cleared += 1;
        state.steering = [];
        return { steering: [], followUp: [] };
      },
      // Pi may expand the text (skills, templates), so the queue holds something other than what was sent.
      async steer(message: string) {
        state.steering = [...state.steering, `expanded: ${message}`];
      },
      async abort() {},
    },
    async prompt() {
      state.streaming = true;
      await new Promise<void>((resolve) => {
        finishPrompt = resolve;
      });
      state.streaming = false;
      // Pi returns on a model error without draining its steering queue.
      if (outcome === "fail") throw new Error("model_response_failed");
    },
    async stop() {},
  };
  const agent = agentRecord(internal, "issue-1");
  agent.session = managed;
  agent.key = issueKey;
  // The round runs through the real scheduler, which holds its activity; later rounds are only recorded.
  // A failing round must reach the scheduler's failure cleanup, so it is not wrapped like a completing one.
  const round = new Promise<void>((resolve, reject) => {
    internal.schedule("issue-1", () =>
      outcome === "fail" ? internal.promptRound("issue-1", managed, "work", [], undefined) : internal.promptRound("issue-1", managed, "work", [], undefined).then(resolve, reject),
    );
  });
  round.catch(() => undefined);
  const scheduled: Array<() => Promise<void>> = [];
  internal.schedule = (_issueId, operation) => void scheduled.push(operation);
  // Pi ends the run without consuming what is still in its steering queue.
  const finish = async () => {
    finishPrompt();
    // A failed round settles in the scheduler's cleanup, after the prompt rejects.
    if (outcome === "fail") await internal.waitForIdle();
    else await round;
  };
  return { state, scheduled, finish, release: () => finishPrompt() };
}

test("steers Pi has not consumed when the round ends are taken back in order and queued for the next round", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-002", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const root = issueRoot(unusedStateRoot, "ISSUE-20261103-002");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manager = await createPrivateSessionManager(root, root);
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const { state, scheduled, finish } = lateSteerFixture(engine, "ISSUE-20261103-002", manager);
  await engine.send("issue-1", "first late input");
  await engine.send("issue-1", "second late input");
  assert.equal(state.steering.length, 2);
  await finish();
  assert.equal(state.cleared, 1);
  assert.deepEqual(
    pendingAgentMessages(manager).map((entry) => entry.message),
    ["first late input", "second late input"],
  );
  assert.equal(scheduled.length, 2);
});

test("a consumed steer stays delivered and only the unconsumed tail returns to the queue", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-004", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const root = issueRoot(unusedStateRoot, "ISSUE-20261103-004");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manager = await createPrivateSessionManager(root, root);
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const { state, scheduled, finish } = lateSteerFixture(engine, "ISSUE-20261103-004", manager);
  await engine.send("issue-1", "consumed input");
  state.steering = [];
  await engine.send("issue-1", "late input");
  await finish();
  assert.equal(state.cleared, 1);
  assert.deepEqual(
    pendingAgentMessages(manager).map((entry) => entry.message),
    ["late input"],
  );
  assert.equal(scheduled.length, 1);
});

test("steers Pi has not consumed when a round fails are queued for the next round instead of being lost", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-005", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
    // The failed state write is not under test; the steer must be recovered before the session is stopped.
    transaction: () => undefined,
  };
  const root = issueRoot(unusedStateRoot, "ISSUE-20261103-005");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manager = await createPrivateSessionManager(root, root);
  const engine = new AgentEngine(database as never, unusedStateRoot, undefined, () => undefined);
  const { state, scheduled, finish } = lateSteerFixture(engine, "ISSUE-20261103-005", manager, [], "fail");
  await engine.send("issue-1", "late input");
  assert.equal(state.steering.length, 1);
  await finish();
  assert.equal(state.cleared, 1);
  assert.deepEqual(
    pendingAgentMessages(manager).map((entry) => entry.message),
    ["late input"],
  );
  assert.equal(scheduled.length, 1);
});

test("steers an abort clears from Pi's queue end with a cancelled receipt instead of staying started", async () => {
  const database = {
    // The abort reopens the Issue's session by id; the live session answers it.
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ id: "issue-1", key: "ISSUE-20261103-006", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }),
    }),
    transaction: () => undefined,
  };
  const root = issueRoot(unusedStateRoot, "ISSUE-20261103-006");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manager = await createPrivateSessionManager(root, root);
  const engine = new AgentEngine(database as never, unusedStateRoot, undefined, () => undefined);
  const { state, scheduled, release } = lateSteerFixture(engine, "ISSUE-20261103-006", manager);
  await engine.send("issue-1", "late input");
  const aborting = engine.abort("issue-1");
  // Let the abort cancel the round before Pi's prompt returns, as a real stop does.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  release();
  await aborting;
  assert.equal(state.cleared, 1);
  assert.equal(scheduled.length, 0);
  assert.deepEqual(pendingAgentMessages(manager), []);
  const delivery = manager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === "issue-pilot-user-delivery")
    .map((entry) => (entry as { data: { entryId: string; state: string; reason?: string } }).data);
  assert.deepEqual(delivery.at(-1), { version: 1, entryId: delivery.at(-1)?.entryId, state: "rejected", reason: "cancelled" });
  // The steer was admitted already started (in its own entry); the abort's rejection is the only transition after it.
  assert.deepEqual(
    delivery.map((transition) => transition.state),
    ["rejected"],
  );
});

test("does not clear steers this round did not admit when taking back undelivered input", async () => {
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: "ISSUE-20261103-003", status: "in_progress", serviceId: "service", environmentId: "environment" }] }) }) }),
  };
  const root = issueRoot(unusedStateRoot, "ISSUE-20261103-003");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manager = await createPrivateSessionManager(root, root);
  const engine = new AgentEngine(database as never, unusedStateRoot);
  const { state, scheduled, finish } = lateSteerFixture(engine, "ISSUE-20261103-003", manager, ["stranded steer from elsewhere"]);
  await engine.send("issue-1", "late");
  await finish();
  assert.equal(state.cleared, 0);
  assert.equal(state.steering[0], "stranded steer from elsewhere");
  assert.equal(scheduled.length, 0);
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

test("queues a waiting steering message when the preceding turn becomes idle", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-steer-idle-"));
  await claimIssueRoot(root, fixtureIssueKey);
  const database = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress" }] }) }) }) };
  const sessionFile = await fixtureSessionFile(root);
  const engine = new AgentEngine(database as never, root);
  const internal = engine as unknown as {
    promptExisting(issueId: string, managed: unknown, message: string, images: unknown[]): Promise<void>;
  };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const steering = new Promise<void>((resolve) => {
    started = resolve;
  });
  let streaming = true;
  const records: string[] = [];
  const prompts: Array<{ message: string; images: unknown[] }> = [];
  const images = [{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" }];
  agentRecord(internal, "issue-1").session = {
    get streaming() {
      return streaming;
    },
    session: {
      sessionManager: {
        getSessionFile: () => sessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, data: { message: string }) {
          records.push(data.message);
        },
      },
      getSteeringMessages: () => [],
      async steer() {
        started();
        await gate;
        streaming = false;
      },
    },
    async stop() {},
  };
  internal.promptExisting = async (_issueId, _managed, message, acceptedImages) => {
    prompts.push({ message, images: acceptedImages });
  };
  const first = engine.send("issue-1", "first");
  await steering;
  const second = engine.send("issue-1", "second", undefined, images);
  const accepted = Promise.all([first, second]);
  let closed = false;
  const closing = engine.close().then(() => {
    closed = true;
  });
  try {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(closed, false);
    release();
    await accepted;
    await closing;
    assert.equal(closed, true);
    assert.deepEqual(records, ["first", "second"]);
    assert.deepEqual(prompts, [{ message: "second", images }]);
  } finally {
    release();
    await accepted.catch(() => undefined);
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("retains the uncertain admission without replaying it after failed-round cleanup replaces its session", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "issue-pilot-steer-replaced-"));
  await claimIssueRoot(root, fixtureIssueKey);
  const transaction = { update: () => ({ set: () => ({ where: () => updateDouble() }) }) };
  const database = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ key: fixtureIssueKey, status: "in_progress" }] }) }) }),
    transaction: runTransaction(transaction),
  };
  const replacementSessionFile = await fixtureSessionFile(root);
  const previousSessionFile = await fixtureSessionFile(root);
  const engine = new AgentEngine(database as never, root);
  const internal = engine as unknown as {
    schedule(issueId: string, operation: () => Promise<void>): void;
    run(issueId: string, message?: string): Promise<void>;
    promptExisting(issueId: string, managed: unknown, message?: string): Promise<void>;
  };
  let fail!: () => void;
  let releaseSteer!: () => void;
  let started!: () => void;
  let replaced!: () => void;
  const failure = new Promise<void>((resolve) => {
    fail = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseSteer = resolve;
  });
  const steering = new Promise<void>((resolve) => {
    started = resolve;
  });
  const replacementReady = new Promise<void>((resolve) => {
    replaced = resolve;
  });
  const records: string[] = [];
  let oldStops = 0;
  let newStops = 0;
  const dispatched: Array<string | undefined> = [];
  const newRecords: string[] = [];
  const replacement = {
    streaming: false,
    session: {
      sessionManager: {
        getSessionFile: () => replacementSessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, data: { message: string }) {
          newRecords.push(data.message);
        },
      },
    },
    async stop() {
      newStops += 1;
    },
  };
  internal.run = async (_issueId, message) => {
    dispatched.push(message);
  };
  internal.promptExisting = async (_issueId, _managed, message) => {
    dispatched.push(message);
  };
  agentRecord(internal, "issue-1").session = {
    streaming: true,
    session: {
      sessionManager: {
        getSessionFile: () => previousSessionFile,
        getBranch: () => [],
        appendCustomEntry(_type: string, data: { message: string }) {
          records.push(data.message);
        },
      },
      getSteeringMessages: () => [],
      async steer() {
        started();
        await gate;
      },
    },
    async stop() {
      oldStops += 1;
    },
  };
  internal.schedule("issue-1", async () => {
    await failure;
    throw new Error("preceding_round_failed");
  });
  internal.schedule("issue-1", async () => {
    agentRecord(internal, "issue-1").session = replacement;
    replaced();
  });
  const sending = engine.send("issue-1", "uncertain");
  const rejected = assert.rejects(sending, /agent_message_outcome_unknown/);
  let next: Promise<void> | undefined;
  try {
    await steering;
    next = engine.send("issue-1", "not dispatched yet");
    fail();
    await replacementReady;
    releaseSteer();
    await rejected;
    await next;
    await waitFor(() => !engine.isRunning("issue-1"));
    assert.deepEqual(records, ["uncertain"]);
    assert.equal(oldStops, 1);
    assert.equal(newStops, 0);
    assert.deepEqual(dispatched, ["not dispatched yet"]);
    assert.deepEqual(newRecords, ["not dispatched yet"]);
    assert.equal(peekAgent(internal, "issue-1")?.session, replacement);
  } finally {
    fail();
    releaseSteer();
    await rejected.catch(() => undefined);
    await next?.catch(() => undefined);
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("isolates publisher failures after recording a streaming message", async () => {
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
  const internal = engine as unknown as {};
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
      getSteeringMessages: () => [],
      async steer() {},
    },
    async stop() {},
  };

  await engine.send("issue-1", "record despite observer failure");
  assert.equal(recorded, 1);
  assert.match(String(reported[0]), /publisher_failed/);
  assert.equal(Boolean(peekAgent(internal, "issue-1")?.session), true);
});

test("refuses steering and closes the session when admission cannot be persisted", async () => {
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
      getSteeringMessages: () => [],
      async steer() {},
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
  const internal = engine as unknown as { run(issueId: string, message?: string): Promise<void> };
  internal.run = async (_issueId, message) => {
    reopened.push(message);
  };
  agentRecord(internal, "issue-1").session = {
    streaming: false,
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
