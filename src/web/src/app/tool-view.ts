import type { CodemodeToolDetails } from "@earendil-works/pi-coding-agent";
import type { NestedToolCallRecord } from "@earendil-works/pi-ai";

import { duration, resultText, type ToolEntry } from "./conversation";

/** One line of a code-like body; number is the file line, mark colours diffs and elided gaps. */
export interface GutterLine {
  number: string;
  text: string;
  mark?: "added" | "removed" | "gap";
}

export type ToolBody =
  | { kind: "terminal"; output: string; footer: string }
  | { kind: "diff"; lines: GutterLine[] }
  | { kind: "excerpt"; lines: GutterLine[]; note: string }
  | { kind: "table" }
  | { kind: "text"; text: string }
  | { kind: "json"; text: string }
  | { kind: "error"; code: string; diagnostics: Array<[string, string]> }
  | { kind: "codemode"; output: string; calls: NestedCallView[] };

export interface ToolInput {
  lang: "bash" | "sql" | "js" | "json" | "text";
  text: string;
  /** Long inputs that only explain the call start folded. */
  folded?: boolean;
}

/**
 * How a tool call reads in the transcript, derived from the call's own arguments and Pi result details.
 * The row is verb, target, extra and meta on one line; the expanded body shows the inputs, then the result.
 */
export interface ToolView {
  verb: string;
  target: string;
  extra: string;
  meta: string[];
  inputs: ToolInput[];
  /** Shown above the body, e.g. why an edit failed. */
  message: string;
  body: ToolBody;
  file?: { path: string; label: string };
}

export interface NestedCallView {
  id: string;
  name: string;
  status: "running" | "ok" | "error" | "cancelled" | "unfinished";
  durationMs?: number;
  error?: string;
  view: ToolView;
  /** Saved service_query evidence of this call, shown with the same result view as a direct query. */
  entry?: ToolEntry;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const lineCount = (text: string) => (text ? text.replace(/\n$/, "").split("\n").length : 0);
// oxlint-disable-next-line no-control-regex -- ANSI escape sequences start with the ESC control byte.
const stripAnsi = (text: string) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

function firstLine(text: string, maximum = 120): string {
  const trimmed = text.trim();
  const newline = trimmed.indexOf("\n");
  const line = newline < 0 ? trimmed : trimmed.slice(0, newline);
  return line.length > maximum ? `${line.slice(0, maximum)}…` : newline < 0 ? line : `${line} …`;
}

function compactPath(value: string, workspaceRoot?: string): string {
  const relative = workspaceRoot && (value === workspaceRoot || value.startsWith(workspaceRoot + "/")) ? "~" + value.slice(workspaceRoot.length) : value;
  return relative.replace(/^\/home\/[^/]+(?=\/)/, "~");
}

function prettyJson(text: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return undefined;
  }
}

/** Pi appends notes such as "[Showing lines 1-200 of 900. …]" after a blank line; they belong in the footer. */
function splitNote(text: string): { body: string; note: string } {
  const match = /\n\n(\[[^\n]+\])\s*$/.exec(text);
  return match ? { body: text.slice(0, match.index), note: match[1]! } : { body: text, note: "" };
}

function numbered(text: string, start: number): GutterLine[] {
  return text.split("\n").map((line, index) => ({ number: String(start + index), text: line }));
}

/** Pi's display diff: "+12 text", "-12 text", " 12 text" and " ... " for elided context. */
function parseDiff(diff: string): GutterLine[] {
  return diff.split("\n").map((line) => {
    const match = /^([+\- ])\s*(\d*) (.*)$/.exec(line);
    if (!match) return { number: "", text: line };
    const [, sign, number, text] = match;
    if (sign === " " && !number && text === "...") return { number: "", text: "⋯", mark: "gap" };
    return { number: number!, text: text!, ...(sign === "+" ? { mark: "added" as const } : sign === "-" ? { mark: "removed" as const } : {}) };
  });
}

function textBody(text: string): ToolBody {
  const json = prettyJson(text);
  return json === undefined ? { kind: "text", text } : { kind: "json", text: json };
}

const factLabels: Record<string, string> = { phase: "阶段", elapsedMs: "耗时", phaseElapsedMs: "分阶段耗时", sqlDispatchAttempted: "已发送 SQL", retryAfterSeconds: "建议等待（秒）" };

function fact(key: string, item: unknown): string {
  if (typeof item === "boolean") return item ? "是" : "否";
  if (key.endsWith("Ms") && typeof item === "number") return duration(item);
  if (item && typeof item === "object")
    return Object.entries(item)
      .map(([name, part]) => `${name} ${fact(key, part)}`)
      .join(" · ");
  return String(item);
}

/** Stable error codes and DMS failures ({error, diagnostics}) read as text plus key/value facts, never raw JSON. */
function errorBody(text: string): ToolBody | undefined {
  const trimmed = text.trim();
  if (/^[a-z][a-z0-9_]*$/.test(trimmed)) return { kind: "error", code: trimmed, diagnostics: [] };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const failure = record(value);
  if (typeof failure.error !== "string") return undefined;
  return { kind: "error", code: failure.error, diagnostics: Object.entries(record(failure.diagnostics)).map(([key, item]) => [factLabels[key] ?? key, fact(key, item)]) };
}

function exitStatus(entry: ToolEntry, output: string): string {
  if (entry.status === "complete") return "exit 0";
  if (entry.status !== "error") return "";
  const code = /Command exited with code (\d+)\s*$/.exec(output);
  if (code) return `exit ${code[1]}`;
  if (/Command timed out after/.test(output)) return "超时";
  if (/Command aborted\s*$/.test(output)) return "已中止";
  return "";
}

function counted(entry: ToolEntry, text: string, empty: RegExp, count: (lines: string[]) => number, unit: string, limitKey: string): string[] {
  if (entry.status !== "complete") return [];
  const { body } = splitNote(text);
  if (empty.test(body.trim())) return ["无结果"];
  const meta = [`${count(body.split("\n").filter((line) => line.trim()))} ${unit}`];
  if (record(entry.result?.details)[limitKey] !== undefined) meta.push("已达上限");
  return meta;
}

function slsRange(input: Record<string, unknown>): string {
  if (typeof input.from !== "number" || typeof input.to !== "number") return "";
  const format = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${format.format(input.from * 1000)}–${format.format(input.to * 1000)}`;
}

type CodemodeCall = CodemodeToolDetails["calls"][number];

/** Persisted nestedCalls carry argument objects; live Codemode details carry compact, possibly cut, JSON text. */
function nestedCalls(entry: ToolEntry): Array<NestedToolCallRecord | CodemodeCall> {
  if (entry.result?.nestedCalls?.calls) return entry.result.nestedCalls.calls;
  const calls = record(entry.result?.details).calls;
  return Array.isArray(calls) ? calls.filter((call): call is CodemodeCall => typeof call?.name === "string" && typeof call?.status === "string") : [];
}

function callArguments(call: NestedToolCallRecord | CodemodeCall): unknown {
  if ("arguments" in call && call.arguments) return call.arguments;
  if (!("args" in call) || typeof call.args !== "string") return undefined;
  try {
    return JSON.parse(call.args);
  } catch {
    return undefined;
  }
}

function codemodeView(entry: ToolEntry, workspaceRoot: string | undefined, output: string): Pick<ToolView, "target" | "body"> {
  const saved = new Map((entry.nested ?? []).map((nested) => [nested.toolCallId, nested]));
  const calls: NestedCallView[] = nestedCalls(entry).map((call) => {
    const evidence = saved.get(call.id);
    saved.delete(call.id);
    const args = callArguments(call);
    const status = call.status === "running" || call.status === "unfinished" ? "running" : call.status === "ok" ? "complete" : "error";
    const pseudo: ToolEntry = evidence
      ? { ...evidence, ...(args === undefined ? {} : { arguments: args }) }
      : { id: call.id, kind: "tool", toolCallId: call.id, name: call.name, status, startedAt: entry.startedAt, ...(args === undefined ? {} : { arguments: args }) };
    return {
      id: call.id,
      name: call.name,
      status: call.status,
      ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
      ...(call.error ? { error: call.error } : {}),
      view: describeTool(pseudo, workspaceRoot),
      ...(evidence ? { entry: pseudo } : {}),
    };
  });
  // Evidence whose call record was dropped (record limits) still has its saved result.
  for (const evidence of saved.values()) calls.push({ id: evidence.toolCallId, name: evidence.name, status: "ok", view: describeTool(evidence, workspaceRoot), entry: evidence });
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  const names = [...counts].map(([name, count]) => (count > 1 ? `${name}×${count}` : name)).join(", ");
  return { target: calls.length ? `${calls.length} 次调用：${names}` : "脚本", body: { kind: "codemode", output, calls } };
}

export function describeTool(entry: ToolEntry, workspaceRoot?: string): ToolView {
  const input = record(entry.arguments);
  const value = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const path = compactPath(value("path"), workspaceRoot);
  const details = record(entry.result?.details);
  const text = resultText(entry);
  const failed = entry.status === "error";
  const view: ToolView = { verb: entry.name, target: "", extra: "", meta: [], inputs: [], message: "", body: textBody(text) };
  const outputPath = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;
  if (outputPath) view.file = { path: outputPath, label: "完整输出" };
  const name = entry.name;
  if (name === "bash") {
    const command = value("command");
    const output = stripAnsi(text);
    const exit = exitStatus(entry, output);
    view.verb = "$";
    view.target = firstLine(command);
    if (exit && exit !== "exit 0") view.meta.push(exit);
    view.inputs.push({ lang: "bash", text: command });
    view.body = { kind: "terminal", output: output.replace(/\n*Command exited with code \d+\s*$/, ""), footer: [exit, duration(entry.durationMs)].filter(Boolean).join(" · ") };
    return view;
  }
  if (name === "read") {
    const offset = typeof input.offset === "number" ? input.offset : undefined;
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    const start = offset ?? 1;
    view.target = path;
    if (offset !== undefined || limit !== undefined) view.extra = `:${start}${limit === undefined ? "" : `-${start + limit - 1}`}`;
    if (!failed && text) {
      const { body, note } = splitNote(text);
      view.body = { kind: "excerpt", lines: numbered(body, start), note };
    }
    return view;
  }
  if (name === "edit") {
    view.target = path;
    const diff = typeof details.diff === "string" ? details.diff : "";
    const edits = Array.isArray(input.edits) ? input.edits.map(record) : [];
    if (diff) {
      const lines = parseDiff(diff);
      view.extra = `+${lines.filter((line) => line.mark === "added").length} −${lines.filter((line) => line.mark === "removed").length}`;
      view.body = { kind: "diff", lines };
      return view;
    }
    // While running or after a refusal, preview the requested replacements from the call itself.
    if (edits.length) view.extra = `${edits.length} 处修改`;
    view.message = failed ? text : "";
    view.body = {
      kind: "diff",
      lines: edits.flatMap((edit, index) => [
        ...(index ? [{ number: "", text: "⋯", mark: "gap" as const }] : []),
        ...String(edit.oldText ?? "")
          .split("\n")
          .map((line) => ({ number: "", text: line, mark: "removed" as const })),
        ...String(edit.newText ?? "")
          .split("\n")
          .map((line) => ({ number: "", text: line, mark: "added" as const })),
      ]),
    };
    return view;
  }
  if (name === "write") {
    const content = value("content");
    const lines = numbered(content.replace(/\n$/, ""), 1);
    view.target = path;
    view.extra = `(${lineCount(content)} 行)`;
    view.message = failed ? text : "";
    view.body = { kind: "excerpt", lines: lines.length > 60 ? [...lines.slice(0, 40), { number: "", text: `⋯ 省略 ${lines.length - 50} 行`, mark: "gap" }, ...lines.slice(-10)] : lines, note: "" };
    return view;
  }
  if (name === "grep" || name === "find" || name === "ls") {
    const flags = [value("glob"), input.ignoreCase === true ? "-i" : "", input.literal === true ? "字面匹配" : ""].filter(Boolean);
    view.target = name === "ls" ? path || "." : value("pattern");
    view.extra = name === "ls" ? "" : [`in ${path || "."}`, ...flags].join(" · ");
    view.meta =
      name === "grep"
        ? counted(entry, text, /^No matches found$/, (lines) => lines.filter((line) => /^.+?:\d+: /.test(line)).length, "处", "matchLimitReached")
        : name === "find"
          ? counted(entry, text, /^No files found matching pattern$/, (lines) => lines.length, "个", "resultLimitReached")
          : counted(entry, text, /^\(empty directory\)$/, (lines) => lines.length, "项", "entryLimitReached");
    view.body = { kind: "text", text };
    return view;
  }
  if (name === "workspace") {
    const operation = value("operation");
    const tip = (key: string) => value(key).slice(0, 7);
    view.verb = operation || name;
    view.target = value("repository") || value("service");
    view.extra =
      operation === "commit"
        ? firstLine(value("message"))
        : operation === "merge"
          ? `${tip("localTip")}..${tip("remoteTip")}`
          : operation === "describe"
            ? value("environment")
            : Array.isArray(input.paths)
              ? input.paths.length === 1
                ? String(input.paths[0])
                : `${input.paths.length} 个路径`
              : "";
    view.body = (failed && errorBody(text)) || textBody(text);
    return view;
  }
  if (name === "service_query") {
    const capability = value("capability") || (details.provider === "aliyun-dms-mcp" ? "dms" : details.provider === "aliyun-sls-cli" ? "sls" : details.provider === "database" ? "database" : "");
    const scope = [value("environment") || details.environment, value("service") || details.service].filter((part) => typeof part === "string" && part).join("/");
    if (capability === "dms") {
      const script = value("script");
      view.verb = "DMS";
      view.target = scope;
      view.extra = [value("schema"), firstLine(script, 80)].filter(Boolean).join(" · ");
      if (script) view.inputs.push({ lang: "sql", text: script });
      if (typeof details.fileName === "string") view.file = { path: details.fileName, label: `导出文件 ${details.fileName}` };
    } else if (capability === "database") {
      const sql = value("sql");
      view.verb = "数据库";
      view.target = scope;
      view.extra = [value("database"), firstLine(sql, 80)].filter(Boolean).join(" · ");
      if (sql) view.inputs.push({ lang: "sql", text: sql });
      if (typeof details.fileName === "string") view.file = { path: details.fileName, label: `导出文件 ${details.fileName}` };
    } else {
      const query = value("query") || value("trace_id");
      view.verb = capability === "sls" ? "SLS" : "查询";
      view.target = value("logstore") || scope;
      view.extra = [firstLine(query, 80), slsRange(input)].filter(Boolean).join(" · ");
      if (query) view.inputs.push({ lang: "text", text: query });
    }
    view.body = failed ? (errorBody(text) ?? { kind: "text", text }) : { kind: "table" };
    return view;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const { statement, ...rest } = input;
    // The statement or query says most about a call; otherwise its first text argument.
    const preferred = ["statement", "sql", "query", "command", "path", "url"].map((key) => input[key]).find((item) => typeof item === "string" && item.trim() !== "");
    const firstString = (preferred as string | undefined) ?? Object.values(input).find((item): item is string => typeof item === "string" && item.trim() !== "");
    view.verb = mcp[1]!;
    view.target = mcp[2]!;
    view.extra = firstString ? firstLine(firstString, 80) : "";
    if (typeof statement === "string") view.inputs.push({ lang: "sql", text: statement });
    if (Object.keys(typeof statement === "string" ? rest : input).length) view.inputs.push({ lang: "json", text: JSON.stringify(typeof statement === "string" ? rest : input, null, 2) });
    return view;
  }
  if (name === "codemode") {
    Object.assign(view, codemodeView(entry, workspaceRoot, text));
    if (value("code")) view.inputs.push({ lang: "js", text: value("code"), folded: true });
    return view;
  }
  const compact = entry.arguments === undefined ? "" : JSON.stringify(entry.arguments);
  view.target = compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;
  if (Object.keys(input).length) view.inputs.push({ lang: "json", text: JSON.stringify(input, null, 2) });
  return view;
}
