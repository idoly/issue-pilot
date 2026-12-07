import assert from "node:assert/strict";
import test from "node:test";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { agentDisplayEvent, displayToolResult, webDisplayEvent } from "../../src/agent/event-display.ts";
import type { RunEvent } from "../../src/agent/events.ts";

const maximum = issuePilotConfig.web.agentToolOutputCharacters;

for (const type of ["tool_execution_end", "tool_execution_update"] as const) {
  test(`${type} bounds display text without mutating the source or losing metadata`, () => {
    const text = `start:${"中".repeat(maximum * 3)}:end`;
    const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
    const result = {
      content: [{ type: "text" as const, text }, image],
      details: { fullOutputPath: "files/query.txt" },
      nestedCalls: { calls: [] },
    };
    const envelope: RunEvent = {
      id: "event-1",
      issueId: "issue-1",
      createdAt: "2026-11-07T00:00:00.000Z",
      event:
        type === "tool_execution_end"
          ? { type, toolCallId: "tool-1", toolName: "bash", result, isError: false, durationMs: 42 }
          : { type, toolCallId: "tool-1", toolName: "bash", args: {}, partialResult: result },
    };
    const original = JSON.stringify(envelope);
    const projected = agentDisplayEvent(envelope);
    const event = projected.event;
    assert.ok(event.type === "tool_execution_end" || event.type === "tool_execution_update");
    const displayed = event.type === "tool_execution_end" ? event.result : event.partialResult;
    assert.equal(projected.id, envelope.id);
    assert.equal(projected.createdAt, envelope.createdAt);
    assert.equal(projected.issueId, envelope.issueId);
    assert.equal(displayed.displayTruncated, true);
    assert.equal(displayed.content[0]?.type, "text");
    const displayedText = displayed.content[0]?.type === "text" ? displayed.content[0].text : "";
    assert.equal(displayedText.length, maximum);
    assert.ok(displayedText.startsWith("start:"));
    assert.ok(displayedText.endsWith(":end"));
    assert.equal(displayed.content[1], image);
    assert.equal(displayed.details, result.details);
    assert.equal((displayed as typeof result).nestedCalls, result.nestedCalls);
    assert.equal(JSON.stringify(envelope), original);
    assert.deepEqual(agentDisplayEvent(projected), projected);
    assert.ok(Buffer.byteLength(JSON.stringify(projected)) < Buffer.byteLength(original) / 2);
    if (event.type === "tool_execution_end") {
      assert.equal(event.durationMs, 42);
      assert.equal(event.isError, false);
    }
  });
}

test("display budget applies across text blocks and preserves an existing truncation flag", () => {
  const result = displayToolResult({
    content: [
      { type: "text" as const, text: "a".repeat(maximum) },
      { type: "text" as const, text: "end" },
    ],
  });
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0]?.text.length, maximum);
  assert.ok(result.content[0]?.text.endsWith("end"));
  const alreadyTruncated = displayToolResult({ content: [{ type: "text" as const, text: "short" }], displayTruncated: true });
  assert.equal(alreadyTruncated.displayTruncated, true);
});

test("live tool-result messages use the same display budget", () => {
  const envelope: RunEvent = {
    id: "result-1",
    issueId: "issue-1",
    createdAt: "2026-11-07T00:00:00.000Z",
    event: {
      type: "message_end",
      message: { role: "toolResult", toolCallId: "tool-1", toolName: "bash", content: [{ type: "text", text: "x".repeat(maximum * 2) }], isError: false, timestamp: 0 },
    },
  };
  const displayed = agentDisplayEvent(envelope).event;
  assert.ok(displayed.type === "message_end" && displayed.message.role === "toolResult");
  assert.equal(displayed.message.displayTruncated, true);
  assert.equal(displayed.message.content[0]?.type === "text" && displayed.message.content[0].text.length, maximum);
});

test("updates without output remain safe to forward", () => {
  const envelope: RunEvent = {
    id: "update-1",
    issueId: "issue-1",
    createdAt: "2026-11-07T00:00:00.000Z",
    event: { type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", args: {}, partialResult: null },
  };
  assert.deepEqual(agentDisplayEvent(envelope), envelope);
});

test("small results and non-tool events retain their full content", () => {
  const result = { content: [{ type: "text" as const, text: "x".repeat(maximum) }], details: { count: 1 } };
  assert.deepEqual(displayToolResult(result), result);
  const envelope: RunEvent = { id: "user-1", issueId: "issue-1", createdAt: "2026-11-07T00:00:00.000Z", event: { type: "issue_user", message: "hello" } };
  assert.equal(agentDisplayEvent(envelope), envelope);
});

const at = { id: "event-1", issueId: "issue-1", createdAt: "2026-12-08T00:00:00.000Z" };

test("the Web projection drops thinking signatures from assistant messages; MCP keeps them", () => {
  const message = {
    role: "assistant" as const,
    api: "openai-responses" as const,
    provider: "test",
    model: "model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse" as const,
    timestamp: 0,
    content: [
      { type: "thinking" as const, thinking: "plan", thinkingSignature: "s".repeat(10_000) },
      { type: "text" as const, text: "answer", textSignature: "t" },
      { type: "toolCall" as const, id: "call", name: "read", arguments: { path: "a" } },
    ],
  };
  for (const type of ["message_start", "message_end"] as const) {
    const envelope: RunEvent = { ...at, event: { type, message } };
    const original = JSON.stringify(envelope);
    const shown = webDisplayEvent(envelope).event;
    assert.ok(shown.type === type && shown.message.role === "assistant");
    assert.deepEqual(shown.message.content, [{ type: "thinking", thinking: "plan" }, message.content[1], message.content[2]]);
    assert.equal(JSON.stringify(envelope), original);
    assert.equal(agentDisplayEvent(envelope), envelope);
  }
  const unsigned: RunEvent = { ...at, event: { type: "message_end", message: { ...message, content: [{ type: "text", text: "plain" }] } } };
  assert.equal(webDisplayEvent(unsigned), unsigned);
});

test("the Web projection drops Pi truncation reports and a script's call list once nestedCalls records it", () => {
  const truncation = { content: "x".repeat(50_000), truncated: true, truncatedBy: "bytes", totalLines: 9, totalBytes: 60_000, outputLines: 8, outputBytes: 50_000 };
  const bash = { content: [{ type: "text" as const, text: "tail" }], details: { truncation, fullOutputPath: "/tmp/out.txt" } };
  const end = webDisplayEvent({ ...at, event: { type: "tool_execution_end", toolCallId: "bash", toolName: "bash", isError: false, result: bash } }).event;
  assert.ok(end.type === "tool_execution_end");
  assert.deepEqual(end.result, { content: bash.content, details: { fullOutputPath: "/tmp/out.txt" } });
  assert.equal(bash.details.truncation, truncation);
  const update = webDisplayEvent({ ...at, event: { type: "tool_execution_update", toolCallId: "bash", toolName: "bash", args: {}, partialResult: bash } }).event;
  assert.ok(update.type === "tool_execution_update");
  assert.deepEqual(update.partialResult.details, { fullOutputPath: "/tmp/out.txt" });
  const calls = [{ name: "bash", args: "{}", status: "completed" }];
  const nestedCalls = { calls: [{ id: "script/1", name: "bash", arguments: {}, status: "ok" as const }], complete: true };
  const script = {
    role: "toolResult" as const,
    toolCallId: "script",
    toolName: "codemode",
    isError: false,
    timestamp: 0,
    content: [{ type: "text" as const, text: "done" }],
    details: { calls, fullOutputPath: "/tmp/script.txt" },
  };
  const recorded = webDisplayEvent({ ...at, event: { type: "message_end", message: { ...script, nestedCalls } } }).event;
  assert.ok(recorded.type === "message_end" && recorded.message.role === "toolResult");
  assert.deepEqual(recorded.message.details, { fullOutputPath: "/tmp/script.txt" });
  assert.equal(recorded.message.nestedCalls, nestedCalls);
  // Without nestedCalls (a live completion) the call list is the only record of the script's calls.
  const live = webDisplayEvent({ ...at, event: { type: "message_end", message: script } }).event;
  assert.ok(live.type === "message_end" && live.message.role === "toolResult");
  assert.equal(live.message.details, script.details);
});

test("the Web projection sends saved query evidence as its reference only; MCP keeps the text", () => {
  const queryResult = { sessionId: "session", entryId: "entry" };
  const details = { provider: "aliyun-sls-cli", environment: "prod", service: "orders" };
  const envelope: RunEvent = {
    ...at,
    event: {
      type: "tool_execution_end",
      toolCallId: "query",
      toolName: "service_query",
      isError: false,
      durationMs: 5,
      result: { content: [{ type: "text", text: "r".repeat(200_000) }], details, queryResult },
    },
  };
  const shown = webDisplayEvent(envelope).event;
  assert.ok(shown.type === "tool_execution_end");
  assert.deepEqual(shown.result, { content: [], details, queryResult, displayTruncated: true });
  assert.equal(shown.durationMs, 5);
  assert.ok(Buffer.byteLength(JSON.stringify(shown)) < 400);
  const mcp = agentDisplayEvent(envelope).event;
  assert.ok(mcp.type === "tool_execution_end");
  assert.equal(mcp.result.content[0]?.type === "text" && mcp.result.content[0].text.length, maximum);
});
