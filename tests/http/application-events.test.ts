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

test("open pages receive only changed Issue summaries, from requests and from Agent rounds", { timeout: 15_000 }, async () => {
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
    assert.deepEqual(await stream.next(), { event: "ready", data: {} });

    // A request that changes data: only the new Issue is sent.
    await fixture.app.inject({ url: "/api/issues" });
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
    await stream.reader.cancel();
  } finally {
    await fixture.cleanup();
  }
});

test("statistics activity is announced and shutdown ends open streams", { timeout: 15_000 }, async () => {
  const fixture = await createApiFixture();
  try {
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const stream = await openEvents(origin);
    assert.equal((await stream.next()).event, "ready");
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
