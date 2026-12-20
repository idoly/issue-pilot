import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { appendAgentMessage, cancelPendingAgentMessages, pendingAgentMessages, selectAgentMessage, startAgentMessage } from "../../src/agent/message-delivery.ts";
import { sessionTranscript } from "../../src/agent/events.ts";

const scope = { serviceId: "service-a", environmentId: "test" };

test("recovers only explicitly queued inputs and keeps delivery bookkeeping out of the visible transcript", () => {
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry("issue-pilot-user", { message: "Historical request" });
  manager.appendCustomEntry("issue-pilot-user", undefined);
  const images = [{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" }];
  const id = appendAgentMessage(manager, scope, "Unstarted request", images);
  assert.deepEqual(pendingAgentMessages(manager), [{ id, message: "Unstarted request", images, scope }]);
  assert.equal(selectAgentMessage(manager, scope, id)?.id, id);
  startAgentMessage(manager, id, scope);
  assert.deepEqual(pendingAgentMessages(manager), []);
  assert.equal(selectAgentMessage(manager, scope, id), undefined);
  assert.throws(() => startAgentMessage(manager, id, scope), /agent_message_state_changed/);
  assert.deepEqual(
    sessionTranscript(manager, "issue").map((item) => item.event),
    [
      { type: "issue_user", message: "Historical request" },
      { type: "issue_user", message: "Unstarted request", images },
    ],
  );
});

test("selects pending input in admission order even when a newer request owns the queued callback", () => {
  const manager = SessionManager.inMemory();
  const first = appendAgentMessage(manager, scope, "First", []);
  const second = appendAgentMessage(manager, scope, "Second", []);
  assert.equal(selectAgentMessage(manager, scope, second)?.id, first);
  assert.equal(startAgentMessage(manager, first, scope).nextId, second);
  assert.equal(selectAgentMessage(manager, scope, second)?.id, second);
  assert.equal(startAgentMessage(manager, second, scope).nextId, undefined);
  assert.equal(selectAgentMessage(manager, scope, first), undefined);
  assert.throws(() => selectAgentMessage(manager, scope, "unrepresented-entry"), /agent_message_state_changed/);
});

test("rejects all queued inputs from a changed scope while retaining their original contents", () => {
  const manager = SessionManager.inMemory();
  appendAgentMessage(manager, scope, "Old scope one", []);
  appendAgentMessage(manager, scope, "Old scope two", []);
  const changed = { serviceId: "service-b", environmentId: "prod" };
  const current = appendAgentMessage(manager, changed, "Current scope", []);
  assert.throws(() => selectAgentMessage(manager, changed), /agent_message_scope_changed/);
  assert.deepEqual(
    pendingAgentMessages(manager).map((message) => message.id),
    [current],
  );
  assert.equal(selectAgentMessage(manager, changed)?.id, current);
  assert.deepEqual(
    sessionTranscript(manager, "issue").map((item) => (item.event.type === "issue_user" ? item.event.message : "unexpected")),
    ["Old scope one", "Old scope two", "Current scope"],
  );
});

test("refuses malformed delivery metadata rather than guessing or repairing it", () => {
  for (const data of [
    { message: "bad version", delivery: { ...scope, version: 2, state: "queued" } },
    { message: "bad image", delivery: { ...scope, version: 1, state: "queued" }, images: [{ type: "image", data: 7, mimeType: "image/png" }] },
  ]) {
    const manager = SessionManager.inMemory();
    manager.appendCustomEntry("issue-pilot-user", data);
    const before = manager.getEntries();
    assert.throws(() => pendingAgentMessages(manager), /agent_message_state_invalid/);
    assert.deepEqual(manager.getEntries(), before);
  }
});

test("the transcript shows waiting input as queued and cancelled or re-scoped input as rejected", () => {
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry("issue-pilot-user", { message: "Before delivery metadata" });
  const started = appendAgentMessage(manager, scope, "Started", []);
  startAgentMessage(manager, started, scope);
  appendAgentMessage(manager, scope, "Rescoped", []);
  const changed = { serviceId: "service-b", environmentId: "prod" };
  assert.throws(() => selectAgentMessage(manager, changed), /agent_message_scope_changed/);
  const cancelled = appendAgentMessage(manager, changed, "Cancelled", []);
  assert.deepEqual(cancelPendingAgentMessages(manager), [cancelled]);
  appendAgentMessage(manager, changed, "Waiting", []);
  assert.deepEqual(
    sessionTranscript(manager, "issue").map(({ event }) => (event.type === "issue_user" ? [event.message, event.delivery] : "unexpected")),
    [
      ["Before delivery metadata", undefined],
      ["Started", undefined],
      ["Rescoped", "rejected"],
      ["Cancelled", "rejected"],
      ["Waiting", "queued"],
    ],
  );
});
