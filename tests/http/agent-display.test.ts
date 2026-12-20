import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { fauxAssistantMessage } from "@earendil-works/pi-ai";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentEventBus, type RunEvent } from "../../src/agent/events.ts";
import { createPrivateSessionManager } from "../../src/agent/pi-session.ts";
import { openDatabase } from "../../src/db/client.ts";
import { agentSessions } from "../../src/db/schema.ts";
import { sessionBindingVersion } from "../../src/issues/edit-command.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

for (const phase of ["buffered", "buffered fallback", "live", "reset first", "disconnect first"] as const) {
  test(`an unbound Agent stream announces only its first binding before the live frame (${phase})`, { timeout: 5_000 }, async (context) => {
    const events = new AgentEventBus();
    const fixture = await createApiFixture({ events });
    const database = openDatabase(fixture.databaseFile);
    try {
      await createService(fixture.app, "Binding");
      const issue = await createIssue(fixture.app, "binding");
      const issueId = fixture.engine.enqueued[0]!;
      const root = issueRoot(fixture.root, String(issue.id));
      const file = (await createPrivateSessionManager(root, root)).getSessionFile()!;
      const replacement = (await createPrivateSessionManager(root, root)).getSessionFile()!;
      const publish = (id: string, event: RunEvent["event"]) => events.publish({ issueId, id, createdAt: new Date().toISOString(), event });
      const bind = () => {
        publish("queued", { type: "issue_run_state", state: "queued" });
        database.db.insert(agentSessions).values({ issueId, sessionFile: file }).run();
        if (phase === "buffered" || phase === "live") publish("binding", { type: "session_bound", sessionVersion: sessionBindingVersion(issueId, file) });
        if (phase !== "reset first") publish("first", { type: "issue_user", message: "hello" });
      };
      const subscribe = events.subscribe.bind(events);
      let subscriptions = 0;
      context.mock.method(events, "subscribe", (...args: Parameters<typeof subscribe>) => {
        const stop = subscribe(...args);
        if (++subscriptions === 2 && phase.startsWith("buffered")) bind();
        return () => {
          subscriptions--;
          stop();
        };
      });
      const closed = Promise.withResolvers<void>();
      fixture.app.server.once("request", (_request, response) => response.once("close", closed.resolve));
      const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${origin}/api/issues/${issue.id}/agent-stream`, { signal: context.signal });
      assert.equal(response.status, 200);
      let wire = "";
      let ready = false;
      for await (const chunk of response.body!) {
        wire += new TextDecoder().decode(chunk);
        if (!ready && wire.includes("event: snapshot_ready\n")) {
          ready = true;
          if (phase === "disconnect first") break;
          if (!phase.startsWith("buffered")) bind();
          database.db.update(agentSessions).set({ sessionFile: replacement }).run();
          publish("reset", { type: "session_reset" });
          publish("late-binding", { type: "session_bound", sessionVersion: sessionBindingVersion(issueId, replacement) });
          publish("replacement", { type: "agent_start" });
        }
        if (wire.includes("id: replacement\n")) break;
      }
      await closed.promise;
      assert.equal(subscriptions, 0);
      const frames = wire.split("\n\n");
      assert.match(frames[0]!, /^event: snapshot_ready\ndata: .*"sessionVersion":"unbound"/);
      if (phase === "disconnect first") {
        bind();
        assert.equal(subscriptions, 0);
        return;
      }
      assert.match(frames[1]!, /^id: queued\n/);
      const notices = frames.filter((frame) => frame.startsWith("event: session_bound\n"));
      if (phase === "reset first") assert.deepEqual(notices, []);
      else {
        assert.deepEqual(notices, [`event: session_bound\ndata: ${JSON.stringify({ sessionVersion: sessionBindingVersion(issueId, file) })}`]);
        assert.equal(frames[2], notices[0]);
        assert.match(frames[3]!, /^id: first\n/);
      }
      assert.doesNotMatch(wire, /"type":"session_bound"/);
      assert.ok(wire.includes("id: replacement\n"));
    } finally {
      await database.close();
      await fixture.cleanup();
    }
  });
}

test("a large live result arriving during replay is bounded before entering the SSE buffer", { timeout: 10_000 }, async (context) => {
  const events = new AgentEventBus();
  const fixture = await createApiFixture({ events });
  try {
    await createService(fixture.app, "Buffered display");
    const issue = await createIssue(fixture.app, "buffered-display");
    const text = "x".repeat(issuePilotConfig.http.sseQueuedBytes + 1_024);
    const result = { content: [{ type: "text" as const, text }] };
    const subscribe = events.subscribe.bind(events);
    context.mock.method(events, "subscribe", (...args: Parameters<typeof subscribe>) => {
      const stop = subscribe(...args);
      // Publish after subscription, while the route awaits its final Issue/identity reads.
      queueMicrotask(() =>
        events.publish({
          id: "during-replay",
          issueId: args[0],
          createdAt: new Date().toISOString(),
          event: { type: "tool_execution_end", toolCallId: "large", toolName: "read", result, isError: false },
        }),
      );
      return stop;
    });
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${origin}/api/issues/${issue.id}/agent-stream`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    let replay = "";
    for await (const chunk of response.body!) {
      replay += new TextDecoder().decode(chunk);
      if (replay.includes("event: snapshot_ready") && replay.includes('"displayTruncated":true')) break;
    }
    assert.match(replay, /event: snapshot_ready/);
    assert.match(replay, /"displayTruncated":true/);
    assert.equal(replay.split("id: during-replay\n").length, 2);
    assert.ok(replay.length < issuePilotConfig.web.agentToolOutputCharacters * 2);
    assert.equal(result.content[0]!.text, text);
  } finally {
    await fixture.cleanup();
  }
});

test("SSE replay, live results and history pages bound display text without rewriting durable results", { timeout: 10_000 }, async () => {
  const events = new AgentEventBus();
  const fixture = await createApiFixture({ events });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    await createService(fixture.app, "Display");
    const issue = await createIssue(fixture.app, "display");
    const issueId = fixture.engine.enqueued[0]!;
    fixture.engine.running.clear();
    const work = issueRoot(fixture.root, String(issue.id));
    const manager = await createPrivateSessionManager(work, work);
    manager.appendMessage(fauxAssistantMessage("A completed answer makes this session durable."));
    const maximum = issuePilotConfig.web.agentToolOutputCharacters;
    const result = { content: [{ type: "text" as const, text: `start:${"x".repeat(maximum * 3)}:end` }] };
    manager.appendMessage({ role: "toolResult", toolCallId: "tool-1", toolName: "bash", ...result, isError: false, timestamp: Date.now() });
    const file = manager.getSessionFile()!;
    const original = await readFile(file, "utf8");
    const database = openDatabase(fixture.databaseFile);
    try {
      await database.db.insert(agentSessions).values({ issueId, sessionFile: file });
    } finally {
      await database.close();
    }
    const address = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/issues/${issue.id}/agent-stream`);
    assert.equal(response.status, 200);
    reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    const readFrame = async (): Promise<string> => {
      while (!pending.includes("\n\n")) {
        const chunk = await reader!.read();
        assert.equal(chunk.done, false);
        pending += decoder.decode(chunk.value, { stream: true });
      }
      const end = pending.indexOf("\n\n");
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      return frame;
    };
    // Saved results replay as Pi toolResult messages, live completions as tool_execution_end; both are bounded.
    const assertBounded = (event: RunEvent) => {
      const result = event.event.type === "tool_execution_end" ? event.event.result : event.event.type === "message_end" && event.event.message.role === "toolResult" ? event.event.message : undefined;
      assert.ok(result, event.event.type);
      assert.equal(result.displayTruncated, true);
      const content = result.content;
      assert.equal(content[0]?.type === "text" && content[0].text.length, maximum);
    };
    const savedResult = (event: RunEvent) => event.event.type === "message_end" && event.event.message.role === "toolResult";
    let replayed = false;
    for (;;) {
      const frame = await readFrame();
      if (frame.startsWith("event: snapshot_ready\n")) {
        assert.equal(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)).sessionVersion, sessionBindingVersion(issueId, file));
        break;
      }
      const event = JSON.parse(
        frame
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6),
      ) as RunEvent;
      if (savedResult(event)) {
        assertBounded(event);
        replayed = true;
      }
    }
    assert.equal(replayed, true);
    const live: RunEvent = { id: "live-result", issueId, createdAt: new Date().toISOString(), event: { type: "tool_execution_end", toolCallId: "tool-2", toolName: "bash", result, isError: false } };
    events.publish(live);
    const liveFrame = await readFrame();
    assertBounded(
      JSON.parse(
        liveFrame
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6),
      ),
    );
    assert.equal(live.event.type === "tool_execution_end" && live.event.result.content[0]?.type === "text" && live.event.result.content[0].text.length, maximum * 3 + 10);
    const history = await fixture.app.inject({ method: "GET", url: `/api/issues/${issue.id}/sessions/${manager.getSessionId()}` });
    assert.equal(history.statusCode, 200, history.body);
    const saved = (history.json() as { events: RunEvent[] }).events.find(savedResult);
    assert.ok(saved);
    assertBounded(saved);
    assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await reader?.cancel();
    await fixture.cleanup();
  }
});
