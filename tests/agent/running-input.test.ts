import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";

import { AgentEngine } from "../../src/agent/engine.ts";
import type { AgentSessionContext } from "../../src/agent/context.ts";
import { sessionTranscript, type RunEvent } from "../../src/agent/events.ts";
import { agentMessageReceipt, pendingAgentMessages } from "../../src/agent/message-delivery.ts";
import { createPrivateSessionManager, PiSessionRuntime, type ManagedPiSession, type PulledInput, type StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { agentSessions, environments, globalAgentConfiguration, issues, issueWorkspaces, serviceDeployments, services, subjects } from "../../src/db/schema.ts";
import type { IssueProjectManager, PreparedIssueProject } from "../../src/workspace/project.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { waitFor } from "../helpers/async.ts";

const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };

/** What one fake Pi prompt does; `boundary` is a completed turn boundary that pulls admitted input. */
/** `boundary(true)` reaches the engine even after the prompt stopped taking input, as a late pull would. */
type Script = (round: number, boundary: (bypassPromptCheck?: boolean) => Promise<PulledInput[]>, signal: AbortSignal | undefined) => Promise<void>;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A real engine and database with a fake Pi: prompts run the test's script and record what the model would see. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-running-input-"));
  const database = await openApplicationDatabase(path.join(root, "issues.db"));
  const [environment] = await database.db.select().from(environments).where(eq(environments.kind, "test"));
  const [service] = await database.db.insert(services).values({ key: "pull", name: "Pull" }).returning();
  assert.ok(environment && service);
  await database.db.insert(subjects).values({ subject: "pull-owner", role: "product" });
  await database.db.insert(serviceDeployments).values({ serviceId: service.id, environmentId: environment.id, config: {} });
  const [issue] = await database.db
    .insert(issues)
    .values({ key: "ISSUE-20261207-001", title: "Running input", type: "smart_analysis", serviceId: service.id, environmentId: environment.id, reporterSubject: "pull-owner" })
    .returning();
  assert.ok(issue);
  await database.db.insert(issueWorkspaces).values({ issueId: issue.id });
  await database.db.insert(globalAgentConfiguration).values({ id: 1, provider: "fixture", model: "fixture", thinkingLevel: "off", codemode: "off", runtime: {}, apiKey: "fixture-key" });
  await claimIssueRoot(root, issue.key);
  const work = issueRoot(root, issue.key);
  const sessionFile = (await createPrivateSessionManager(work, work)).getSessionFile()!;
  await database.db.insert(agentSessions).values({ issueId: issue.id, sessionFile });
  const published: RunEvent[] = [];
  const reported: unknown[] = [];
  const engine = new AgentEngine(
    database.db,
    root,
    (event) => published.push(event),
    (error) => reported.push(error),
  );
  const internal = engine as unknown as { projectManager: IssueProjectManager; piRuntime: PiSessionRuntime };
  const project: PreparedIssueProject = { runtimeRoot: work, repositories: [], relatedIssueKeys: [], readRoots: [], runtimeReady: true };
  t.mock.method(internal.projectManager, "prepare", async () => project);
  /** Model-visible input in order: prompts and pulled inputs. */
  const deliveries: Array<{ via: "prompt" | "pull"; text: string; images: number }> = [];
  let script: Script = async (_round, boundary) => void (await boundary());
  const stopping = gate();
  let rounds = 0;
  t.mock.method(internal.piRuntime, "start", async (options: StartPiSessionOptions) => {
    // Like pi-session, a prompt that ended, aborted or whose session is stopping takes no input.
    let accepting = false;
    let running: Promise<void> | undefined;
    const managed: ManagedPiSession = {
      session: { sessionManager: options.manager, abort: async () => {} } as unknown as AgentSession,
      streaming: false,
      // Like Pi, stopping takes no further input and waits for the running prompt to settle.
      async stop() {
        accepting = false;
        stopping.open();
        await running?.catch(() => undefined);
      },
      prompt(message, images = [], command, signal) {
        accepting = true;
        const close = () => {
          accepting = false;
        };
        signal?.addEventListener("abort", close, { once: true });
        deliveries.push({ via: "prompt", text: command ?? message, images: images.length });
        const boundary = async (bypassPromptCheck = false) => {
          if (!accepting && !bypassPromptCheck) return [];
          const pulled = await options.pullInput!();
          for (const input of pulled) deliveries.push({ via: "pull", text: input.text, images: 0 });
          return pulled;
        };
        running = script(++rounds, boundary, signal).finally(() => {
          accepting = false;
          signal?.removeEventListener("abort", close);
        });
        return running;
      },
    };
    return managed;
  });
  const reopen = () => SessionManager.open(sessionFile);
  return {
    root,
    database,
    issue,
    engine,
    sessionFile,
    published,
    stopping: stopping.opened,
    reported,
    deliveries,
    reopen,
    setScript(next: Script) {
      script = next;
    },
    /** Delivery transitions recorded on disk for an admission, oldest first. */
    transitions(entryId: string) {
      return reopen()
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === "issue-pilot-user-delivery")
        .map((entry) => (entry as { data: { entryId: string; state: string; reason?: string } }).data)
        .filter((data) => data.entryId === entryId);
    },
    admissions() {
      return reopen()
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === "issue-pilot-user")
        .map((entry) => ({ id: entry.id, message: (entry as { data: { message: string } }).data.message }));
    },
    async cleanup() {
      await engine.close();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("empty turn boundaries avoid configuration scans; a text batch rechecks one snapshot before delivery", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  const entered = gate();
  const resume = gate();
  const scans: number[] = [];
  try {
    f.setScript(async (round, boundary) => {
      if (round !== 1) return assert.fail("pulled input must not start another prompt");
      const tx = t.mock.method(f.database.db, "transaction");
      for (let i = 0; i < 20; i++) await boundary();
      scans.push(tx.mock.callCount());
      entered.open();
      await resume.opened;
      tx.mock.resetCalls();
      await boundary();
      scans.push(tx.mock.callCount());
      tx.mock.restore();
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "ready 1");
    await f.engine.send(f.issue.id, "ready 2");
    resume.open();
    await f.engine.close();
    assert.deepEqual(f.reported, []);
    assert.deepEqual(
      f.deliveries.map((input) => input.via),
      ["prompt", "pull", "pull"],
    );
    assert.deepEqual(scans, [0, 1]);
  } finally {
    resume.open();
    await f.cleanup();
  }
});

test("a running round pulls admitted input at its next completed boundary, synced as started first, and its own round does nothing", async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    let syncs = 0;
    const openFile = fs.promises.open;
    t.mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await openFile(...args);
      if (args[0] !== f.sessionFile) return handle;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncs += 1;
        return sync();
      };
      return handle;
    });
    syncBuiltinESMExports();
    let syncedBeforeModel = false;
    let durable: Array<{ entryId: string; state: string }> = [];
    f.setScript(async (round, boundary) => {
      if (round !== 1) return assert.fail("the pulled input must not get another prompt");
      entered.open();
      await streaming.opened;
      const before = syncs;
      const pulled = await boundary();
      // What Pi would send next is already started on disk and synced.
      syncedBeforeModel = syncs > before;
      durable = pulled.flatMap((input) => f.transitions(input.entryId));
      await boundary();
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "second", undefined, [], undefined, { id: "second-request", subject: "pull-owner" });
    const [, second] = f.admissions();
    assert.ok(second);
    assert.deepEqual(f.transitions(second.id), [], "admitted queued while the round runs");
    streaming.open();
    await f.engine.close();
    assert.deepEqual(
      f.deliveries.map(({ via, text }) => [via, text.includes("second") ? "second" : text.includes("first") ? "first" : text]),
      [
        ["prompt", "first"],
        ["pull", "second"],
      ],
    );
    assert.match(f.deliveries[1]!.text, /User request:\nsecond$/);
    assert.equal(syncedBeforeModel, true);
    assert.deepEqual(durable, [{ version: 1, entryId: second.id, state: "started" }]);
    // Open conversations see each input leave the queue: the first when its round starts, the second when pulled.
    const [first] = f.admissions();
    assert.deepEqual(
      f.published.flatMap(({ event }) => (event.type === "issue_user" ? [[event.message, event.delivery]] : event.type === "issue_user_delivery" ? [[event.entryId, event.state]] : [])),
      [
        ["first", "queued"],
        [first!.id, "started"],
        ["second", "queued"],
        [second.id, "started"],
      ],
    );
    assert.deepEqual(pendingAgentMessages(f.reopen()), []);
    assert.equal(agentMessageReceipt(f.reopen().getEntries(), { id: "second-request", subject: "pull-owner" })?.state, "started");
    // The round scheduled at admission found its input started before taking a slot: it never ran.
    assert.deepEqual(
      f.published.filter(({ event }) => event.type === "issue_run_state").map(({ event }) => event.type === "issue_run_state" && event.state),
      ["queued", "running", "queued", "idle"],
    );
    // The round scheduled at admission found its input started: no prompt, status or Workspace change.
    assert.deepEqual(
      f.published.filter(({ event }) => event.type === "issue_status").map(({ event }) => event.type === "issue_status" && event.status),
      ["complete"],
    );
    const [issue] = await f.database.db.select().from(issues).where(eq(issues.id, f.issue.id));
    const [workspace] = await f.database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, f.issue.id));
    assert.equal(issue?.status, "pending");
    assert.equal(workspace?.status, "ready");
    assert.deepEqual(f.reported, []);
  } finally {
    await f.cleanup();
  }
});

test("images, slash commands and input queued behind them wait for following rounds in admission order", async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    f.setScript(async (round, boundary) => {
      if (round === 1) {
        entered.open();
        await streaming.opened;
        assert.deepEqual(await boundary(), [], "the image at the head blocks everything behind it");
        return;
      }
      await boundary();
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "with image", undefined, [image]);
    await f.engine.send(f.issue.id, "after image");
    await f.engine.send(f.issue.id, "/compact");
    await f.engine.send(f.issue.id, "after command");
    streaming.open();
    await f.engine.close();
    const label = (text: string) => ["after command", "after image", "with image", "/compact", "first"].find((candidate) => text.includes(candidate));
    assert.deepEqual(
      f.deliveries.map(({ via, text, images }) => [via, label(text), images]),
      [
        ["prompt", "first", 0],
        ["prompt", "with image", 1],
        ["pull", "after image", 0],
        ["prompt", "/compact", 0],
        ["pull", "after command", 0],
      ],
    );
    assert.equal(f.deliveries[3]!.text, "/compact", "the command reaches Pi through prompt dispatch");
    assert.deepEqual(pendingAgentMessages(f.reopen()), []);
    assert.equal(f.admissions().length, 5);
  } finally {
    await f.cleanup();
  }
});

test("input admitted after the last boundary runs in its own follow-up round exactly once", async (t) => {
  const f = await fixture(t);
  try {
    const lastBoundary = gate();
    const finish = gate();
    f.setScript(async (round, boundary) => {
      await boundary();
      if (round === 1) {
        lastBoundary.open();
        await finish.opened;
      }
    });
    await f.engine.send(f.issue.id, "first");
    await lastBoundary.opened;
    await f.engine.send(f.issue.id, "late");
    finish.open();
    await f.engine.close();
    assert.deepEqual(
      f.deliveries.map(({ via, text }) => [via, text.includes("late") ? "late" : "first"]),
      [
        ["prompt", "first"],
        ["prompt", "late"],
      ],
    );
    assert.deepEqual(pendingAgentMessages(f.reopen()), []);
    assert.equal(sessionTranscript(f.reopen(), f.issue.id).filter(({ event }) => event.type === "issue_user").length, 2);
  } finally {
    await f.cleanup();
  }
});

test("a round whose inputs changed takes no further input; that input runs in a round prepared from the new inputs", async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    const pulls: PulledInput[][] = [];
    f.setScript(async (round, boundary) => {
      if (round === 1) {
        entered.open();
        await streaming.opened;
      }
      pulls.push(await boundary());
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "second");
    // A shared model write commits while the round runs: the round keeps its model but must not take more input.
    await f.database.db.update(globalAgentConfiguration).set({ apiKey: "rotated-key", revision: 1 });
    streaming.open();
    await f.engine.close();
    assert.deepEqual(pulls, [[], []]);
    assert.deepEqual(
      f.deliveries.map(({ via, text }) => [via, text.includes("second") ? "second" : text.includes("first") ? "first" : text]),
      [
        ["prompt", "first"],
        ["prompt", "second"],
      ],
    );
    assert.deepEqual(pendingAgentMessages(f.reopen()), []);
    assert.deepEqual(f.reported, []);
  } finally {
    await f.cleanup();
  }
});

test("an aborted round pulls nothing and abort still cancels pending input", async (t) => {
  const f = await fixture(t);
  try {
    const entered = gate();
    let pulled: PulledInput[] | undefined;
    f.setScript(async (_round, boundary, signal) => {
      entered.open();
      await aborted(signal);
      // Pi would report an aborted outcome; the engine refuses even a pull that still reaches it.
      pulled = await boundary(true);
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "pending");
    const [, pending] = f.admissions();
    assert.ok(pending);
    await f.engine.abort(f.issue.id);
    assert.deepEqual(pulled, []);
    assert.deepEqual(f.transitions(pending.id), [{ version: 1, entryId: pending.id, state: "rejected", reason: "cancelled" }]);
    assert.ok(f.published.some(({ event }) => event.type === "issue_user_delivery" && event.entryId === pending.id && event.state === "rejected"));
    // A reconnect replays the same state from the transcript.
    assert.deepEqual(
      sessionTranscript(f.reopen(), f.issue.id).flatMap(({ event }) => (event.type === "issue_user" ? [[event.message, event.delivery]] : [])),
      [
        ["first", undefined],
        ["pending", "rejected"],
      ],
    );
    await f.engine.close();
    assert.equal(f.deliveries.length, 1);
    const [issue] = await f.database.db.select().from(issues).where(eq(issues.id, f.issue.id));
    assert.equal(issue?.status, "open");
  } finally {
    await f.cleanup();
  }
});

test("a failing pull fails the round through the failure path and never replays the started input", async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    let failFlush = false;
    const openFile = fs.promises.open;
    t.mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
      if (failFlush && args[0] === f.sessionFile) throw new Error("fixture_flush_failed");
      return openFile(...args);
    });
    syncBuiltinESMExports();
    f.setScript(async (round, boundary) => {
      if (round !== 1) return assert.fail("a started input must not be replayed");
      entered.open();
      await streaming.opened;
      failFlush = true;
      try {
        await boundary();
      } finally {
        failFlush = false;
      }
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "second", undefined, [], undefined, { id: "second-request", subject: "pull-owner" });
    streaming.open();
    await f.engine.close();
    assert.equal(f.deliveries.length, 1);
    assert.equal(agentMessageReceipt(f.reopen().getEntries(), { id: "second-request", subject: "pull-owner" })?.state, "started");
    assert.deepEqual(pendingAgentMessages(f.reopen()), []);
    const [workspace] = await f.database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, f.issue.id));
    assert.equal(workspace?.status, "failed");
    assert.equal(workspace?.lastError, "fixture_flush_failed");
    assert.match(String(f.reported[0]), /fixture_flush_failed/);
    assert.deepEqual(
      f.published.filter(({ event }) => event.type === "issue_status").map(({ event }) => event.type === "issue_status" && event.status),
      ["error"],
    );
  } finally {
    await f.cleanup();
  }
});

test("request IDs deduplicate input admitted during a round before and after it is pulled", async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    f.setScript(async (round, boundary) => {
      if (round !== 1) return assert.fail("the deduplicated input must run once");
      entered.open();
      await streaming.opened;
      await boundary();
    });
    const request = { id: "during-round", subject: "pull-owner" };
    const authorize = async () => undefined;
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await Promise.all([f.engine.send(f.issue.id, "once", undefined, [], undefined, request), f.engine.send(f.issue.id, "once", undefined, [], undefined, request)]);
    assert.deepEqual(await f.engine.messageReceipt(f.issue, request, authorize), { state: "queued" });
    streaming.open();
    await waitFor(() => f.deliveries.length === 2);
    await waitFor(() => !f.engine.isRunning(f.issue.id));
    assert.deepEqual(await f.engine.messageReceipt(f.issue, request, authorize), { state: "started" });
    await f.engine.send(f.issue.id, "once", undefined, [], undefined, request);
    await assert.rejects(f.engine.send(f.issue.id, "changed", undefined, [], undefined, request), { message: "agent_message_id_conflict" });
    await f.engine.close();
    assert.deepEqual(
      f.admissions().map(({ message }) => message),
      ["first", "once"],
    );
    assert.equal(f.deliveries.filter(({ text }) => text.includes("once")).length, 1);
  } finally {
    await f.cleanup();
  }
});

for (const fail of [false, true]) {
  test(`a boundary pulls only the synced prefix during admission (failure: ${fail})`, { timeout: 10_000 }, async (t) => {
    const f = await fixture(t);
    const entered = gate();
    const syncing = gate();
    const resume = gate();
    const finish = gate();
    try {
      let pull!: () => Promise<PulledInput[]>;
      f.setScript(async (round, boundary) => {
        if (round !== 1) return assert.fail("no follow-up prompt expected");
        pull = boundary;
        entered.open();
        await finish.opened;
      });
      await f.engine.send(f.issue.id, "first");
      await entered.opened;
      await f.engine.send(f.issue.id, "ready");
      const openFile = fs.promises.open;
      let pause = true;
      t.mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await openFile(...args);
        if (pause && args[0] === f.sessionFile) {
          pause = false;
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            syncing.open();
            await resume.opened;
            if (fail) throw new Error("fixture_admission_sync_failed");
            await sync();
          };
        }
        return handle;
      });
      syncBuiltinESMExports();
      const admission = f.engine.send(f.issue.id, "pending");
      await syncing.opened;
      const id = f.admissions().at(-1)!.id;
      const during = await pull();
      resume.open();
      if (fail) {
        finish.open();
        await assert.rejects(admission, /fixture_admission_sync_failed/);
      } else {
        await admission;
        await pull();
        finish.open();
      }
      await f.engine.close();
      assert.equal(during.length, 1);
      assert.ok(during[0]!.text.endsWith("ready"));
      assert.deepEqual(
        f.published.filter(({ event, id: eventId }) => eventId === id || (event.type === "issue_user_delivery" && event.entryId === id)).map(({ event }) => event.type),
        fail ? [] : ["issue_user", "issue_user_delivery"],
      );
      assert.deepEqual(
        f.transitions(id).map(({ state }) => state),
        fail ? [] : ["started"],
      );
      assert.equal(f.deliveries.length, fail ? 2 : 3);
    } finally {
      resume.open();
      finish.open();
      await f.cleanup();
    }
  });
}

test("a pull never waits for the session queue, so a session stop during the round cannot deadlock with it", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  try {
    const streaming = gate();
    const entered = gate();
    let pulled: PulledInput[] | undefined;
    f.setScript(async (round, boundary) => {
      if (round !== 1) return void (await boundary());
      entered.open();
      await streaming.opened;
      pulled = await boundary();
      await f.stopping; // Simulate a prompt resolving normally only after the failed admission stops Pi.
    });
    await f.engine.send(f.issue.id, "first");
    await entered.opened;
    await f.engine.send(f.issue.id, "queued before stop");
    // The next admission holds the session queue while the round pulls, then fails to record: its cleanup stops the
    // live session, which waits for the round while holding that queue.
    const failure = new Error("fixture_record_failed");
    const append = fs.appendFileSync;
    let failing: { mock: { restore(): void } } | undefined;
    let authorizations = 0;
    const authorize = async () => {
      if (++authorizations !== 2) return;
      streaming.open();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      failing = t.mock.method(fs, "appendFileSync", (file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
        if (file === f.sessionFile && String(data).includes('"issue-pilot-user"')) throw failure;
        return append(file, data, options);
      });
      syncBuiltinESMExports();
    };
    await assert.rejects(f.engine.send(f.issue.id, "doomed", undefined, [], authorize), (error) => error === failure);
    failing?.mock.restore();
    syncBuiltinESMExports();
    await f.engine.close();
    assert.deepEqual(
      f.published.flatMap(({ event }) => (event.type === "issue_status" ? [event.status] : [])),
      ["error"],
    );
    assert.deepEqual(f.reported.map(String), ["Error: agent_session_changed"]);
    // The pull did not wait behind the admission: it took the queued input, and that input's own round then did nothing.
    assert.deepEqual(
      pulled?.map(({ text }) => text.endsWith("queued before stop")),
      [true],
    );
    assert.deepEqual(
      f.deliveries.map(({ via, text }) => [via, text.includes("queued before stop") ? "queued" : "first"]),
      [
        ["prompt", "first"],
        ["pull", "queued"],
      ],
    );
    assert.deepEqual(
      f.admissions().map(({ message }) => message),
      ["first", "queued before stop"],
    );
  } finally {
    await f.cleanup();
  }
});

const context: AgentSessionContext = {
  issueKey: "ISSUE-20261207-002",
  serviceKey: "fixture",
  environmentKey: "prod",
  model: { provider: "pull-fixture", modelId: "pull-model", thinkingLevel: "off" },
  codemode: "off",
  capabilities: [],
};

async function piFixture(root: string) {
  await mkdir(path.join(root, "sessions"), { recursive: true });
  const models = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models-store.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "pull-fixture", models: [{ id: "pull-model", contextWindow: 64000 }], tokensPerSecond: 100000 });
  models.registerNativeProvider(faux.provider);
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const manager = await createPrivateSessionManager(root, path.join(root, "sessions"));
  const start = (pullInput: NonNullable<StartPiSessionOptions["pullInput"]>) =>
    runtime.start({
      manager,
      context,
      deploymentConfig: {},
      modelApiKey: "fixture-key",
      workspaceRoot: root,
      agentDirectory: root,
      systemPrompt: "Issue Pilot policy",
      pullInput,
      onEvent: () => undefined,
    });
  return { faux, manager, start };
}

test("Pi delivers pulled input to the next provider request as hidden user content", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-pi-pull-"));
  let managed: ManagedPiSession | undefined;
  try {
    await writeFile(path.join(root, "evidence.txt"), "verified evidence\n");
    const { faux, manager, start } = await piFixture(root);
    const queue = [[{ entryId: "after-tool", text: "Pulled after the tool turn" }], [{ entryId: "after-answer", text: "Pulled after the answer" }]];
    const pulls: number[] = [];
    const lastUser: string[] = [];
    const lastUserText = (messages: Array<{ role: string; content: unknown }>) => {
      const last = messages.at(-1);
      assert.equal(last?.role, "user");
      return JSON.stringify(last.content);
    };
    faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("read", { path: "evidence.txt" }, { id: "read-1" }), { stopReason: "toolUse" }),
      (transcript) => {
        lastUser.push(lastUserText(transcript.messages));
        return fauxAssistantMessage("Handled the tool-turn input.");
      },
      (transcript) => {
        lastUser.push(lastUserText(transcript.messages));
        return fauxAssistantMessage("Handled the late input.");
      },
    ]);
    managed = await start(async () => {
      pulls.push(pulls.length);
      return queue.shift() ?? [];
    });
    await managed.prompt("Check the evidence");
    assert.equal(faux.state.callCount, 3, "input pulled after the final answer triggers one more request");
    assert.match(lastUser[0]!, /Pulled after the tool turn/);
    assert.match(lastUser[1]!, /Pulled after the answer/);
    const entries = manager.getBranch();
    const injected = entries.flatMap((entry, index) => (entry.type === "custom_message" ? [{ index, entry }] : []));
    assert.deepEqual(
      injected.map(({ entry }) => entry.type === "custom_message" && [entry.customType, entry.display, entry.details]),
      [
        ["issue-pilot-input", false, { entryId: "after-tool" }],
        ["issue-pilot-input", false, { entryId: "after-answer" }],
      ],
    );
    const toolResult = entries.findIndex((entry) => entry.type === "message" && entry.message.role === "toolResult");
    assert.ok(toolResult >= 0 && injected[0]!.index > toolResult, "the input follows the tool result it was pulled after");
    // Each completed boundary asked once more until nothing was left; the visible input is its admission entry instead.
    assert.ok(pulls.length >= 3);
    assert.equal(JSON.stringify(sessionTranscript(manager, "issue")).includes("Pulled after"), false);
  } finally {
    await managed?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi fails the prompt when a pull fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-pi-pull-stop-"));
  let managed: ManagedPiSession | undefined;
  try {
    const failing = await piFixture(path.join(root, "failing"));
    failing.faux.setResponses([fauxAssistantMessage("First answer.")]);
    managed = await failing.start(async () => {
      throw new Error("fixture_pull_failed");
    });
    await assert.rejects(managed.prompt("Fail the pull"), (error: Error) => error.message === "agent_input_pull_failed" && (error.cause as Error).message === "fixture_pull_failed");
    await managed.stop();
  } finally {
    await managed?.stop();
    await rm(root, { recursive: true, force: true });
  }
});
