import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import zlib from "node:zlib";
import { eq } from "drizzle-orm";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { AgentEventBus } from "../../src/agent/events.ts";
import { openDatabase } from "../../src/db/client.ts";
import { environments, services } from "../../src/db/schema.ts";
import { acceptedEncoding, openEventStream } from "../../src/http/compression.ts";
import { createOrderedSseWriter } from "../../src/http/sse.ts";
import { createApiFixture, createService } from "./fixture.ts";

test("encoding negotiation honours q-values, wildcards and the server's preference", () => {
  assert.equal(acceptedEncoding("gzip, deflate, br, zstd", ["br", "gzip"]), "br");
  assert.equal(acceptedEncoding("gzip, deflate, br", ["gzip"]), "gzip");
  assert.equal(acceptedEncoding("br;q=0, gzip;q=0.5", ["br", "gzip"]), "gzip");
  assert.equal(acceptedEncoding("br;q=0.4, gzip;q=0.8", ["br", "gzip"]), "gzip");
  assert.equal(acceptedEncoding("*;q=0.1", ["br", "gzip"]), "br");
  assert.equal(acceptedEncoding("*, gzip;q=0", ["gzip"]), undefined);
  assert.equal(acceptedEncoding("identity", ["br", "gzip"]), undefined);
  assert.equal(acceptedEncoding(undefined, ["br", "gzip"]), undefined);
  assert.equal(acceptedEncoding(["deflate", "GZIP"], ["br", "gzip"]), "gzip");
});

test("large JSON responses are compressed for clients that accept it and decode to the same body", async () => {
  const fixture = await createApiFixture();
  const database = openDatabase(fixture.databaseFile);
  try {
    await createService(fixture.app, "Compressed", ["test"]);
    const [service] = await database.db.select().from(services).where(eq(services.key, "compressed"));
    const [environment] = await database.db.select().from(environments).where(eq(environments.kind, "test"));
    database.client
      .prepare(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n < 200)
      INSERT INTO issues(id,key,title,description,status,priority,type,service_id,environment_id,reporter_subject,created_at,updated_at)
      SELECT 'compressed-'||n,'ISSUE-20261208-'||printf('%03d',n),'Compressed fixture '||n,'','open','p2','smart_analysis',?,?,?,unixepoch(),unixepoch() FROM sequence`)
      .run(service!.id, environment!.id, issuePilotConfig.bootstrapUser.subject);
    const read = (encoding?: string) => fixture.app.inject({ url: "/api/issues", headers: encoding === undefined ? {} : { "accept-encoding": encoding } });
    const plain = await read();
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.ok(plain.rawPayload.length > 32 * 1024);
    assert.equal(plain.headers.vary, "Accept-Encoding");
    for (const [accepted, encoding, decode] of [
      ["gzip, deflate, br", "br", zlib.brotliDecompressSync],
      ["gzip", "gzip", zlib.gunzipSync],
    ] as const) {
      const response = await read(accepted);
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-encoding"], encoding);
      assert.equal(response.headers.vary, "Accept-Encoding");
      assert.equal(response.headers["cache-control"], "private, no-store");
      assert.ok(response.rawPayload.length < plain.rawPayload.length / 4);
      assert.deepEqual(decode(response.rawPayload), plain.rawPayload);
    }
    assert.equal((await read("identity")).headers["content-encoding"], undefined);
    // Small responses stay uncompressed and do not vary.
    const small = await fixture.app.inject({ url: "/api/catalog", headers: { "accept-encoding": "br" } });
    assert.equal(small.headers["content-encoding"], undefined);
    assert.equal(small.headers.vary, undefined);
  } finally {
    database.close();
    await fixture.cleanup();
  }
});

/** Reads decoded SSE text from a live server; frame() resolves with the next complete frame containing `match`. */
function openStream(url: string, encoding: string) {
  return new Promise<{ headers: http.IncomingHttpHeaders; frame(match: string): Promise<string>; close(): void }>((resolve, reject) => {
    const request = http.get(url, { headers: { "accept-encoding": encoding } }, (response) => {
      const decoded = response.headers["content-encoding"] === "gzip" ? response.pipe(zlib.createGunzip()) : response.pipe(new PassThrough());
      let text = "";
      const waiters: Array<() => void> = [];
      decoded.on("data", (chunk: Buffer) => {
        text += chunk.toString();
        for (const waiter of waiters.splice(0)) waiter();
      });
      decoded.on("error", () => undefined);
      const frame = async (match: string) => {
        for (;;) {
          const frames = text.split("\n\n");
          const complete = frames.slice(0, -1);
          const index = complete.findIndex((candidate) => candidate.includes(match));
          if (index >= 0) {
            text = [...complete.slice(index + 1), frames.at(-1)!].join("\n\n");
            return complete[index]!;
          }
          await new Promise<void>((done) => {
            waiters.push(done);
          });
        }
      };
      resolve({ headers: response.headers, frame, close: () => request.destroy() });
    });
    request.on("error", reject);
  });
}

test("both SSE streams send gzip frames as they are written and identical decoded frames to plain clients", { timeout: 15_000 }, async () => {
  const events = new AgentEventBus();
  const fixture = await createApiFixture({ events });
  try {
    await createService(fixture.app, "Streamed", ["test"]);
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    const compressed = await openStream(`${origin}/api/events`, "gzip, br");
    const plain = await openStream(`${origin}/api/events`, "identity");
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers.vary, "Accept-Encoding");
    assert.equal(compressed.headers["content-type"], "text/event-stream");
    assert.equal(plain.headers["content-encoding"], undefined);
    // Each frame is flushed on its own: the snapshot and a later change decode while the stream stays open.
    assert.equal(await compressed.frame("event: snapshot\n"), await plain.frame("event: snapshot\n"));
    const created = await fixture.app.inject({
      method: "POST",
      url: "/api/issues",
      payload: { title: "Streamed", priority: "p2", serviceKey: "streamed", workMode: "test_analysis", assigneeSubject: null, ccSubjects: [], relatedIssueKeys: [] },
    });
    assert.equal(created.statusCode, 201, created.body);
    const change = await compressed.frame("event: issues\n");
    assert.ok(change.includes(created.json<{ id: string }>().id));
    assert.equal(change, await plain.frame("event: issues\n"));
    compressed.close();
    plain.close();

    const issueId = fixture.engine.enqueued.at(-1)!;
    const agent = await openStream(`${origin}/api/issues/${created.json<{ id: string }>().id}/agent-stream`, "gzip");
    assert.equal(agent.headers["content-encoding"], "gzip");
    assert.ok((await agent.frame("event: snapshot_ready\n")).includes('"runState"'));
    // A live frame after the snapshot arrives at once, without waiting for more output, a heartbeat or the end.
    const started = performance.now();
    events.publish({ id: "live-status", issueId, createdAt: new Date().toISOString(), event: { type: "issue_status", status: "complete" } });
    assert.ok((await agent.frame("id: live-status\n")).includes('"complete"'));
    assert.ok(performance.now() - started < issuePilotConfig.http.sseHeartbeatMs);
    agent.close();
  } finally {
    await fixture.cleanup();
  }
});

test("a gzip stream applies the writer's budget to uncompressed frames, as an uncompressed stream does", () => {
  let frameBytes = 0;
  const failures = (gzip: boolean) => {
    // A socket that accepts nothing: every byte stays queued behind backpressure.
    const socket = new Writable({ highWaterMark: 1, write: () => undefined });
    const response = Object.assign(socket, { writeHead: () => response }) as unknown as http.ServerResponse;
    const stream = openEventStream({ headers: gzip ? { "accept-encoding": "gzip" } : {} } as never, response);
    const failed: unknown[] = [];
    const writer = createOrderedSseWriter(stream, (error) => failed.push(error), 64 * 1024);
    // Incompressible frames, so gzip cannot absorb more of them than the plain stream does.
    const frame = () => `data: ${Buffer.from(Array.from({ length: 6_000 }, () => Math.floor(Math.random() * 256))).toString("base64")}\n\n`;
    frameBytes = Buffer.byteLength(frame());
    let written = 0;
    while (!failed.length && written < 200) {
      writer.write(frame());
      written += 1;
    }
    socket.destroy();
    return { written, error: failed[0] instanceof Error ? failed[0].message : failed[0] };
  };
  const plain = failures(false);
  const compressed = failures(true);
  assert.equal(plain.error, "sse_queue_budget_exceeded");
  assert.equal(compressed.error, "sse_queue_budget_exceeded");
  // The writer counts the same uncompressed frames; the encoder only adds its own bounded input buffer before it
  // signals backpressure, as a socket's buffer does for a plain stream.
  const encoderBuffer = Math.ceil(zlib.createGzip().writableHighWaterMark / frameBytes) + 1;
  assert.ok(compressed.written >= plain.written && compressed.written - plain.written <= encoderBuffer, JSON.stringify({ plain, compressed, encoderBuffer }));
});
