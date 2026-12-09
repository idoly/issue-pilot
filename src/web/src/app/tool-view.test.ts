import { describe, expect, it } from "vitest";

import type { ToolEntry } from "./conversation";
import { describeTool } from "./tool-view";

function tool(name: string, args: unknown, result?: { text?: string; details?: unknown }, status: ToolEntry["status"] = "complete"): ToolEntry {
  return {
    id: `${name}-entry`,
    kind: "tool",
    toolCallId: `${name}-call`,
    name,
    status,
    startedAt: "2026-12-08T00:00:00.000Z",
    durationMs: 12_000,
    arguments: args,
    ...(result ? { result: { content: result.text === undefined ? [] : [{ type: "text" as const, text: result.text }], details: result.details } } : {}),
  };
}

describe("tool presentation from each tool's own arguments and details", () => {
  it("shows a bash command's first line, its exit code and the output without Pi's status line", () => {
    const failed = describeTool(tool("bash", { command: "npm test\nnpm run lint" }, { text: "\u001b[31mfailed\u001b[0m\n\nCommand exited with code 1" }, "error"));
    expect(failed).toMatchObject({ verb: "$", target: "npm test …", meta: ["exit 1"], inputs: [{ lang: "bash", text: "npm test\nnpm run lint" }] });
    expect(failed.body).toEqual({ kind: "terminal", output: "failed", footer: "exit 1 · 12.0s" });
    const passed = describeTool(tool("bash", { command: "true" }, { text: "(no output)", details: { fullOutputPath: "/work/out.log" } }));
    expect(passed.meta).toEqual([]);
    expect(passed.body).toMatchObject({ footer: "exit 0 · 12.0s" });
    expect(passed.file).toEqual({ path: "/work/out.log", label: "完整输出" });
    expect(describeTool(tool("bash", { command: "sleep 9" }, { text: "Command timed out after 5 seconds" }, "error")).meta).toEqual(["超时"]);
  });

  it("numbers a read excerpt from its offset and moves Pi's continuation note to the footer", () => {
    const view = describeTool(tool("read", { path: "/work/src/a.ts", offset: 40, limit: 2 }, { text: "first\nsecond\n\n[10 more lines in file. Use offset=42 to continue.]" }), "/work");
    expect(view).toMatchObject({ verb: "read", target: "~/src/a.ts", extra: ":40-41" });
    expect(view.body).toEqual({
      kind: "excerpt",
      lines: [
        { number: "40", text: "first" },
        { number: "41", text: "second" },
      ],
      note: "[10 more lines in file. Use offset=42 to continue.]",
    });
  });

  it("shows an edit as a numbered diff with counts, or previews the requested edits before a result", () => {
    const done = describeTool(
      tool(
        "edit",
        { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
        { text: "Successfully replaced 1 block(s) in a.ts.", details: { diff: " 1 keep\n-2 old\n+2 new\n+3 more\n   ...\n 9 tail" } },
      ),
    );
    expect(done).toMatchObject({ verb: "edit", target: "a.ts", extra: "+2 −1" });
    expect(done.body).toEqual({
      kind: "diff",
      lines: [
        { number: "1", text: "keep" },
        { number: "2", text: "old", mark: "removed" },
        { number: "2", text: "new", mark: "added" },
        { number: "3", text: "more", mark: "added" },
        { number: "", text: "⋯", mark: "gap" },
        { number: "9", text: "tail" },
      ],
    });
    expect(JSON.stringify(done)).not.toContain("Successfully replaced");
    const running = describeTool(
      tool(
        "edit",
        {
          path: "a.ts",
          edits: [
            { oldText: "x\ny", newText: "z" },
            { oldText: "p", newText: "q" },
          ],
        },
        undefined,
        "running",
      ),
    );
    expect(running.extra).toBe("2 处修改");
    expect(running.body.kind === "diff" && running.body.lines.map((line) => `${line.mark}:${line.text}`)).toEqual(["removed:x", "removed:y", "added:z", "gap:⋯", "removed:p", "added:q"]);
    const refused = describeTool(tool("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "z" }] }, { text: "Could not find the exact text" }, "error"));
    expect(refused.message).toBe("Could not find the exact text");
  });

  it("counts written lines and keeps the head and tail of long content", () => {
    const content = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
    const view = describeTool(tool("write", { path: "big.txt", content }, { text: "Successfully wrote" }));
    expect(view).toMatchObject({ verb: "write", target: "big.txt", extra: "(100 行)" });
    const lines = view.body.kind === "excerpt" ? view.body.lines : [];
    expect(lines).toHaveLength(51);
    expect(lines[40]).toEqual({ number: "", text: "⋯ 省略 50 行", mark: "gap" });
    expect(lines.at(-1)).toEqual({ number: "100", text: "line 100" });
  });

  it("states search patterns, flags and hit counts", () => {
    const grep = describeTool(
      tool(
        "grep",
        { pattern: "TODO", path: "src", glob: "*.ts", ignoreCase: true, literal: true },
        { text: "a.ts:3: TODO one\na.ts-4- context\nb.ts:9: todo two\n\n[100 matches limit reached]", details: { matchLimitReached: 100 } },
      ),
    );
    expect(grep).toMatchObject({ verb: "grep", target: "TODO", extra: "in src · *.ts · -i · 字面匹配", meta: ["2 处", "已达上限"] });
    expect(describeTool(tool("grep", { pattern: "none" }, { text: "No matches found" })).meta).toEqual(["无结果"]);
    expect(describeTool(tool("find", { pattern: "*.md" }, { text: "a.md\nb.md" }))).toMatchObject({ target: "*.md", extra: "in .", meta: ["2 个"] });
    expect(describeTool(tool("ls", { path: "src" }, { text: "a/\nb.ts\nc.ts" }))).toMatchObject({ verb: "ls", target: "src", meta: ["3 项"] });
  });

  it("names the workspace operation and pretty-prints its JSON result", () => {
    const commit = describeTool(tool("workspace", { operation: "commit", repository: "api", message: "Fix the order total\n\nDetails" }, { text: '{"operation":"commit","repository":"api"}' }));
    expect(commit).toMatchObject({ verb: "commit", target: "api", extra: "Fix the order total …" });
    expect(commit.body).toEqual({ kind: "json", text: '{\n  "operation": "commit",\n  "repository": "api"\n}' });
    const merge = describeTool(tool("workspace", { operation: "merge", repository: "api", localTip: "a1b2c3d".padEnd(40, "0"), remoteTip: "c3d4e5f".padEnd(40, "0") }));
    expect(merge).toMatchObject({ verb: "merge", target: "api", extra: "a1b2c3d..c3d4e5f" });
    expect(describeTool(tool("workspace", { operation: "include", service: "billing" }))).toMatchObject({ verb: "include", target: "billing", extra: "" });
  });

  it("shows the database, statement and export file of a database query", () => {
    const view = describeTool(
      tool(
        "service_query",
        { environment: "test", service: "orders", capability: "database", database: "orders", sql: "SELECT id\nFROM orders", export: { fileName: "orders.csv" } },
        { text: "{}", details: { provider: "database", fileName: "orders.csv" } },
      ),
    );
    expect(view).toMatchObject({ verb: "数据库", target: "test/orders", extra: "orders · SELECT id …", inputs: [{ lang: "sql", text: "SELECT id\nFROM orders" }], body: { kind: "table" } });
    expect(view.file).toEqual({ path: "orders.csv", label: "导出文件 orders.csv" });
  });

  it("shows DMS SQL and SLS queries, and DMS failures as text plus facts instead of raw JSON", () => {
    const dms = describeTool(
      tool("service_query", { environment: "prod", service: "orders", capability: "dms", schema: "shop", script: "SELECT *\nFROM orders" }, { text: "{}", details: { provider: "aliyun-dms-mcp" } }),
    );
    expect(dms).toMatchObject({ verb: "DMS", target: "prod/orders", extra: "shop · SELECT * …", inputs: [{ lang: "sql", text: "SELECT *\nFROM orders" }], body: { kind: "table" } });
    const failure = JSON.stringify({
      error: "dms_mcp_http_429",
      diagnostics: { phase: "execute", elapsedMs: 1500, phaseElapsedMs: { connect: 120 }, sqlDispatchAttempted: true, retryAfterSeconds: 30 },
    });
    expect(describeTool(tool("service_query", { capability: "dms", script: "SELECT 1" }, { text: failure }, "error")).body).toEqual({
      kind: "error",
      code: "dms_mcp_http_429",
      diagnostics: [
        ["阶段", "execute"],
        ["耗时", "1.5s"],
        ["分阶段耗时", "connect 120ms"],
        ["已发送 SQL", "是"],
        ["建议等待（秒）", "30"],
      ],
    });
    expect(describeTool(tool("service_query", { capability: "sls" }, { text: "service_capability_not_available" }, "error")).body).toEqual({
      kind: "error",
      code: "service_capability_not_available",
      diagnostics: [],
    });
    const sls = describeTool(tool("service_query", { environment: "prod", service: "orders", capability: "sls", logstore: "app-log", query: "level: ERROR" }, { text: "{}" }));
    expect(sls).toMatchObject({ verb: "SLS", target: "app-log", extra: "level: ERROR", inputs: [{ lang: "text", text: "level: ERROR" }], body: { kind: "table" } });
  });

  it("names MCP calls by server and tool, with exec_sql shown as SQL", () => {
    const view = describeTool(tool("mcp__dgate__exec_sql", { datasource: "warehouse", statement: "SELECT 1" }, { text: '{"rows":[[1]]}' }));
    // The statement says more about the call than the first argument does.
    expect(view).toMatchObject({ verb: "dgate", target: "exec_sql", extra: "SELECT 1" });
    expect(describeTool(tool("mcp__docs__search", { space: "eng", keyword: "timeout" }, { text: "" }))).toMatchObject({ extra: "eng" });
    expect(view.inputs).toEqual([
      { lang: "sql", text: "SELECT 1" },
      { lang: "json", text: '{\n  "datasource": "warehouse"\n}' },
    ]);
    expect(view.body).toEqual({ kind: "json", text: '{\n  "rows": [\n    [\n      1\n    ]\n  ]\n}' });
  });

  it("shows an unknown tool by name with compact arguments and its text result", () => {
    const view = describeTool(tool("custom_lookup", { id: 7 }, { text: "plain answer" }));
    expect(view).toMatchObject({ verb: "custom_lookup", target: '{"id":7}', inputs: [{ lang: "json", text: '{\n  "id": 7\n}' }], body: { kind: "text", text: "plain answer" } });
  });
});
