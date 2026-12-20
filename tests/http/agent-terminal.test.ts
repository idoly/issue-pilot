import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentEventBus } from "../../src/agent/events.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

const subject = issuePilotConfig.bootstrapUser.subject;
const headers = { "x-issue-pilot-subject": subject };
// Node's Undici constructor also accepts handshake headers, unlike the DOM overload.
const NodeWebSocket = WebSocket as typeof WebSocket & (new (url: string, init: { headers: Record<string, string> }) => WebSocket);

async function fixture(t: TestContext, identity: "selectable" | "gateway" = "selectable") {
  const events = new AgentEventBus();
  const api = await createApiFixture({ events, identity });
  t.after(() => api.cleanup());
  await createService(api.app, "Terminal");
  const issue = await createIssue(api.app, "terminal");
  const origin = await api.app.listen({ host: "127.0.0.1", port: 0 });
  const url = `${origin}/api/issues/${issue.id}`;

  async function snapshot() {
    const closed = Promise.withResolvers<void>();
    api.app.server.once("request", (_, response) => response.once("close", closed.resolve));
    const response = await fetch(`${url}/agent-stream?terminal=1`, { headers: { ...headers, connection: "close" }, signal: t.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let wire = "";
    while (true) {
      const { done, value } = await reader.read();
      assert.ok(!done, "SSE ended before snapshot_ready");
      wire += decoder.decode(value, { stream: true });
      const frame = /event: snapshot_ready\ndata: (.+)\n\n/.exec(wire);
      if (!frame) continue;
      const { terminalId } = JSON.parse(frame[1]!) as { terminalId: string };
      assert.equal(typeof terminalId, "string");
      return {
        id: terminalId,
        closed: closed.promise,
        async disconnect() {
          await reader.cancel();
          await closed.promise;
        },
      };
    }
  }

  function connect(key = issue.id, viewer: string = subject, from = origin) {
    const socket = new NodeWebSocket(`${origin.replace("http:", "ws:")}/api/issues/${key}/terminal`, { headers: { origin: from, "x-issue-pilot-subject": viewer } });
    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<number>();
    const frames: { type: string; id?: string; text?: string }[] = [];
    socket.onopen = () => opened.resolve();
    socket.onerror = () => opened.reject(new Error("terminal upgrade rejected"));
    socket.onclose = (event) => closed.resolve(event.code);
    socket.onmessage = (event) => frames.push(JSON.parse(event.data));
    t.after(() => socket.close());
    return {
      opened: opened.promise,
      closed: closed.promise,
      frames,
      socket,
      async attach(id: string) {
        await opened.promise;
        socket.send(JSON.stringify({ type: "attach", id, view: "a".repeat(32), cols: 100, rows: 30, draft: "hello", dark: true }));
      },
    };
  }
  return { ...api, events, issue, snapshot, connect };
}

test("an SSE ticket mounts the offline Pi editor once, streams live events and detaches on SSE disconnect", { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  const stream = await f.snapshot();
  const client = f.connect();
  await client.attach(stream.id);
  await t.waitFor(() => assert.deepEqual(client.frames[0], { type: "mounted", id: stream.id }), { timeout: 15000 });
  client.socket.send(JSON.stringify({ type: "input", text: "!" }));
  await t.waitFor(() => assert.ok(client.frames.some((frame) => frame.type === "draft" && frame.id === stream.id && frame.text === "hello!")));
  f.events.publish({ id: crypto.randomUUID(), issueId: f.engine.enqueued[0]!, createdAt: new Date().toISOString(), event: { type: "issue_user", message: "live-terminal-marker" } });
  await t.waitFor(() =>
    assert.match(
      client.frames
        .filter((frame) => frame.type === "output")
        .map((frame) => frame.text)
        .join(""),
      /live-terminal-marker/,
    ),
  );
  // Replay while the issuing stream is still live, before disconnect can invalidate the ticket.
  const replay = f.connect();
  await replay.attach(stream.id);
  assert.equal(await replay.closed, 4001);
  assert.deepEqual(replay.frames, []);
  assert.equal(client.socket.readyState, WebSocket.OPEN);
  await stream.disconnect();
  assert.equal(await client.closed, 4001);
});

test("shutdown drains the SSE stream and closes a mounted Pi WebSocket without client cooperation", { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  const stream = await f.snapshot();
  const client = f.connect();
  await client.attach(stream.id);
  await t.waitFor(() => assert.deepEqual(client.frames[0], { type: "mounted", id: stream.id }), { timeout: 15000 });
  await Promise.all([f.stop(), stream.closed, client.closed]);
  assert.equal(client.socket.readyState, WebSocket.CLOSED);
});

test("a terminal ticket cannot cross Issues", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const other = await createIssue(f.app, "terminal", "test", "Other Issue");
  const stream = await f.snapshot();
  const client = f.connect(other.id);
  await client.attach(stream.id);
  assert.equal(await client.closed, 4001);
  assert.deepEqual(client.frames, []);
});

test("gateway WebSocket identity must match the SSE viewer even for another active user", { timeout: 10000 }, async (t) => {
  const f = await fixture(t, "gateway");
  const user = await f.app.inject({ method: "POST", url: "/api/users", headers, payload: { subject: "viewer", name: "Viewer", email: "viewer@example.test", role: "product" } });
  assert.equal(user.statusCode, 201, user.body);
  const stream = await f.snapshot();
  const client = f.connect(f.issue.id, "viewer");
  await client.attach(stream.id);
  assert.equal(await client.closed, 4001);
  assert.deepEqual(client.frames, []);
});

test("disconnecting SSE before attach revokes its unused ticket", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const stream = await f.snapshot();
  await stream.disconnect();
  const client = f.connect();
  await client.attach(stream.id);
  assert.equal(await client.closed, 4001);
  assert.deepEqual(client.frames, []);
});

test("a foreign Origin is refused before the WebSocket opens", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const client = f.connect(f.issue.id, subject, "https://foreign.example.test");
  await assert.rejects(client.opened, /terminal upgrade rejected/);
});
