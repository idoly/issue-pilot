import assert from "node:assert/strict";
import test from "node:test";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentEventBus } from "../../src/agent/events.ts";
import { openDatabase } from "../../src/db/client.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

type Frame = { event: string; data: Record<string, unknown> };

async function openEvents(origin: string) {
  const response = await fetch(`${origin}/api/events`, { signal: AbortSignal.timeout(8_000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  /** The next frame that is not a heartbeat. */
  const next = async (): Promise<Frame> => {
    for (;;) {
      while (!pending.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("application_events_ended");
        pending += decoder.decode(chunk.value, { stream: true });
      }
      const end = pending.indexOf("\n\n");
      const lines = pending.slice(0, end).split("\n");
      pending = pending.slice(end + 2);
      const event = lines.find((line) => line.startsWith("event: "))!.slice(7);
      if (event !== "heartbeat") return { event, data: JSON.parse(lines.find((line) => line.startsWith("data: "))!.slice(6)) as Record<string, unknown> };
    }
  };
  return { next, reader };
}

test("open pages start from a snapshot like GET /api/issues, then receive only changed summaries from requests and Agent rounds", { timeout: 15_000 }, async () => {
  const events = new AgentEventBus();
  const fixture = await createApiFixture({ events });
  try {
    await createService(fixture.app, "Feed");
    const first = await createIssue(fixture.app, "feed", "test", "First feed Issue");
    // The engine keys run state by the Issue's internal id; summaries carry the key.
    const firstId = fixture.engine.enqueued.at(-1)!;
    fixture.engine.running.clear();
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const stream = await openEvents(origin);
    const snapshot = await stream.next();
    assert.equal(snapshot.event, "snapshot");
    assert.deepEqual(snapshot.data, { issues: (await fixture.app.inject({ url: "/api/issues" })).json() });
    assert.deepEqual(
      (snapshot.data.issues as Array<{ id: string }>).map((summary) => summary.id),
      [first.id],
    );

    // A request that changes data: only the new Issue is sent.
    const second = await createIssue(fixture.app, "feed", "test", "Second feed Issue");
    const created = await stream.next();
    assert.equal(created.event, "issues");
    assert.deepEqual(
      (created.data.changed as Array<{ id: string }>).map((summary) => summary.id),
      [second.id],
    );
    assert.deepEqual(created.data.removed, []);

    // An Agent round starting outside any request changes the run state in the summary.
    fixture.engine.running.add(firstId);
    events.publish({ id: "run", issueId: firstId, createdAt: new Date().toISOString(), event: { type: "issue_run_state", state: "running" } });
    const running = await stream.next();
    const changed = running.data.changed as Array<{ id: string; agentRunning: boolean }>;
    assert.deepEqual(
      changed.map((summary) => [summary.id, summary.agentRunning]),
      [[first.id, true]],
    );

    // After preparation the round marks its Issue in progress without another run-state change; the prompt's
    // start announces it.
    const database = openDatabase(fixture.databaseFile);
    try {
      database.client.prepare("UPDATE issues SET status = 'in_progress' WHERE id = ?").run(firstId);
      database.client.prepare("UPDATE issue_workspaces SET status = 'running' WHERE issue_id = ?").run(firstId);
    } finally {
      database.close();
    }
    events.publish({ id: "start", issueId: firstId, createdAt: new Date().toISOString(), event: { type: "agent_start" } });
    const started = (await stream.next()).data.changed as Array<{ id: string; status: string; workspaceStatus: string }>;
    assert.deepEqual(
      started.map((summary) => [summary.id, summary.status, summary.workspaceStatus]),
      [[first.id, "in_progress", "running"]],
    );

    // The workspace tool can change the Issue during a round; its end is compared too, other tools are not.
    const reopened = openDatabase(fixture.databaseFile);
    try {
      reopened.client.prepare("UPDATE issues SET title = 'Renamed by the workspace tool' WHERE id = ?").run(firstId);
    } finally {
      reopened.close();
    }
    const toolEnd = (toolName: string) => ({ type: "tool_execution_end" as const, toolCallId: toolName, toolName, result: { content: [] }, isError: false });
    events.publish({ id: "bash", issueId: firstId, createdAt: new Date().toISOString(), event: toolEnd("bash") });
    events.publish({ id: "workspace", issueId: firstId, createdAt: new Date().toISOString(), event: toolEnd("workspace") });
    const renamed = (await stream.next()).data.changed as Array<{ id: string; title: string }>;
    assert.deepEqual(
      renamed.map((summary) => [summary.id, summary.title]),
      [[first.id, "Renamed by the workspace tool"]],
    );
    await stream.reader.cancel();
  } finally {
    await fixture.cleanup();
  }
});

test("a connecting page's snapshot is the baseline of later changes, so no change around it is lost", { timeout: 15_000 }, async () => {
  const fixture = await createApiFixture();
  try {
    await createService(fixture.app, "Feed");
    const issue = await createIssue(fixture.app, "feed", "test", "Baseline Issue");
    const issueId = fixture.engine.enqueued.at(-1)!;
    fixture.engine.running.clear();
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const first = await openEvents(origin);
    assert.equal((await first.next()).event, "snapshot");
    const running = (frame: Frame) =>
      (frame.data[frame.event === "snapshot" ? "issues" : "changed"] as Array<{ id: string; agentRunning: boolean }>).map((summary) => [summary.id, summary.agentRunning]);

    // A change no comparison has seen yet: the next page's connection sends it to the open page first and
    // includes it in its own snapshot.
    fixture.engine.running.add(issueId);
    const second = await openEvents(origin);
    const secondSnapshot = await second.next();
    assert.equal(secondSnapshot.event, "snapshot");
    assert.deepEqual(running(secondSnapshot), [[issue.id, true]]);
    const firstChange = await first.next();
    assert.equal(firstChange.event, "issues");
    assert.deepEqual(running(firstChange), [[issue.id, true]]);

    // Reverting to the state before both snapshots still reaches both pages.
    fixture.engine.running.clear();
    fixture.app.issueSummariesChanged();
    for (const page of [first, second]) {
      const reverted = await page.next();
      assert.equal(reverted.event, "issues");
      assert.deepEqual(running(reverted), [[issue.id, false]]);
    }
    await first.reader.cancel();
    await second.reader.cancel();
  } finally {
    await fixture.cleanup();
  }
});

test("statistics activity is announced and shutdown ends open streams", { timeout: 15_000 }, async () => {
  const fixture = await createApiFixture();
  try {
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const stream = await openEvents(origin);
    assert.equal((await stream.next()).event, "snapshot");
    const response = await fixture.app.inject({ method: "POST", url: "/api/workspaces/stats/refresh", headers: { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await stream.next()).event, "workspace_stats");
    await fixture.stop();
    await assert.rejects(async () => {
      for (;;) await stream.next();
    }, /application_events_ended/);
  } finally {
    await fixture.cleanup();
  }
});
