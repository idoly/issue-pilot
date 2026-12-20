import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { TuiAltScreen, setCapabilities, type Terminal } from "@earendil-works/pi-tui";
import { PiTranscript } from "../../src/agent/terminal/transcript.ts";
import type { ConversationEntry, ToolEntry } from "../../src/agent/terminal/projection.ts";

setCapabilities({ images: null, trueColor: true, hyperlinks: false });
initTheme("dark", false);

// No start(): the native renderer can lay out a document without an attached screen or stdin.
const ui = new TuiAltScreen(
  new Proxy({} as Terminal, {
    get() {
      throw new Error("unexpected device access");
    },
  }),
);
function render(entries: ConversationEntry[], running = false) {
  const transcript = new PiTranscript();
  transcript.update(entries, ui, { running });
  return transcript.render(100).join("\n");
}
const query: ToolEntry = {
  kind: "tool",
  toolCallId: "query",
  id: "query",
  name: "service_query",
  status: "complete",
  startedAt: "",
  result: { content: [], displayTruncated: true, queryResult: { sessionId: "opaque-session", entryId: "opaque-item" } },
};

test("keeps saved evidence discoverable without fetching private results or exposing opaque references", () => {
  const output = stripVTControlCharacters(render([query, { ...query, id: "code", toolCallId: "code", name: "codemode", result: { content: [], displayTruncated: true }, nested: [query] }]));
  assert.ok(output.includes("已保存查询结果"));
  assert.ok(output.includes("内含 1 个查询结果"));
  assert.ok(output.includes("显示已截断"));
  assert.ok(!output.includes("opaque-"));
});

test("settles a cached unmatched tool on abort even as a later round starts", () => {
  const entry: ToolEntry = { id: "pending", kind: "tool", toolCallId: "pending", name: "service_query", status: "running", startedAt: "" };
  const transcript = new PiTranscript();
  transcript.update([entry], ui, { running: true });
  assert.ok(!transcript.render(100).join("\n").includes("未完成"));
  transcript.update([{ id: "reply", kind: "assistant", blocks: [], stopReason: "aborted", toolCalls: [entry.toolCallId] }, entry, { id: "next", kind: "user", text: "continue", at: "" }], ui, {
    running: true,
  });
  const output = stripVTControlCharacters(transcript.render(100).join("\n"));
  assert.ok(output.includes("未完成"));
  assert.ok(output.includes("已停止"));
  assert.ok(output.includes("continue"));
});

test("never forwards terminal controls from history, while preserving the original data", () => {
  const control = "content\x1b[6n\x1b]52;c;TEST\x07\x9b6n";
  const entries: ConversationEntry[] = [
    { kind: "user", id: "q", text: control, at: "" },
    { kind: "assistant", id: "answer", blocks: [{ contentIndex: 0, type: "text", value: control }] },
    { ...query, arguments: { path: control }, result: { content: [{ type: "text", text: control }] } },
    { kind: "custom", id: "note", label: "status", blocks: [{ type: "text", value: control }] },
    { kind: "summary", id: "compact", summary: control, summaryType: "compaction" },
  ];
  const original = structuredClone(entries);
  const output = render(entries);
  assert.ok(output.includes("content"));
  for (const sequence of ["\x1b[6n", "\x1b]52;", "\x9b6n"]) assert.ok(!output.includes(sequence));
  assert.deepEqual(entries, original);
});
