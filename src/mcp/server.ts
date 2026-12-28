import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { arr, bool, compile, int, nullable, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import type { FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";

import path from "node:path";

import { ISSUE_KEY_PATTERN, ISSUE_PRIORITIES, ISSUE_WORK_MODES, parseIssueKey } from "../domain/contracts.ts";
import { IssueCreatedError, readCreationReceipt } from "../issues/creation-receipt.ts";
import { isStableErrorCode } from "../diagnostics.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { agentSessions } from "../db/schema.ts";
import { sessionTranscript, type RunEvent } from "../agent/events.ts";
import { agentDisplayEvent } from "../agent/event-display.ts";
import { openBoundSession } from "../agent/session-file.ts";
import { issueRoot } from "../workspace/state.ts";
import { ensureCurrentSubject, requireIssue } from "../configuration/access.ts";
import type { ApiRouteContext } from "../http/route-context.ts";

const limits = issuePilotConfig.limits.mcpServer;
const key = str({ pattern: ISSUE_KEY_PATTERN, description: "工单编号" });
const paging = { offset: opt(int({ minimum: 0 })), limit: opt(int({ minimum: 1, maximum: limits.pageItems })) };
const linePaging = { offset: opt(int({ minimum: 0 })), limit: opt(int({ minimum: 1, maximum: limits.textLines })) };
const attachment = obj({
  fileName: str({ minLength: 1, maxLength: 255, description: "附件文件名，例如 report.xlsx；不能包含路径" }),
  mediaType: opt(str({ maxLength: 200, description: "MIME 类型，默认 application/octet-stream" })),
  contentBase64: str({ description: "标准 Base64 编码的完整文件内容，不含 data: 前缀" }),
});
type McpAttachment = Static<typeof attachment>;
const importSchema = (description: string) =>
  obj({
    url: str({ minLength: 1, maxLength: 4096, description }),
    serviceKey: str({ minLength: 1, maxLength: 100, description: "目标服务 key" }),
    workMode: oneOf(ISSUE_WORK_MODES, { description: "production_analysis 正式调查；test_analysis 测试调查；development_fix 开发修复；development_feature 功能开发" }),
    priority: opt(oneOf(ISSUE_PRIORITIES, { description: "默认 p2" })),
    startAgent: opt(bool({ description: "创建后立即启动 Agent，默认 false" })),
    assigneeSubject: opt(
      nullable(str({ minLength: 1, maxLength: 255 }), {
        description: "处理人 subject，通过 users_list 查询；省略时为当前调用用户，null 为未分配。开发工单的实际凭证 owner 必须为活跃开发者。重复导入不改派已有工单。",
      }),
    ),
  });
const mutations = new Set(["issue_create", "issue_message", "dingtalk_import", "ticketops_import"]);
const definitions = [
  { name: "services_list", description: "列出可选服务和环境，创建工单前据此选择 serviceKey。", inputSchema: obj({}) },
  { name: "users_list", description: "查看当前连接身份和可分配的用户，subject 用作工单处理人或抄送人；不返回凭证。", inputSchema: obj({}) },
  {
    name: "issues_search",
    description: "按编号、标题、服务、环境或状态搜索工单。支持分页，offset 从 0 开始；创建请求结果不明时先搜索核对，避免重复创建。",
    inputSchema: obj({ query: opt(str({ maxLength: 200 })), service: opt(str()), environment: opt(str()), status: opt(str()), ...paging }),
  },
  { name: "issue_get", description: "读取工单详情、智能体是否正在运行、工作区状态、关联工单和附件。创建或发送消息后调用本工具查看进展，再用 issue_conversation 读取回复。", inputSchema: obj({ key }) },
  {
    name: "issue_create",
    description:
      "创建工单，可通过 attachments 上传 Base64 附件，工单与附件一起保存后自动入队处理，立即返回工单编号。服务和用户由 services_list/users_list 发现。开发需要开发角色；不要在超时后盲目重试，先搜索确认是否已创建。",
    inputSchema: obj({
      title: str({ minLength: 1, maxLength: 300, description: "工单标题" }),
      serviceKey: str({ minLength: 1, maxLength: 100, description: "服务 key" }),
      workMode: oneOf(ISSUE_WORK_MODES, { description: "production_analysis 正式调查；test_analysis 测试调查；development_fix 开发修复；development_feature 功能开发" }),
      description: opt(str({ maxLength: 10000, description: "问题背景、需要完成的工作和验收要求" })),
      priority: opt(oneOf(ISSUE_PRIORITIES, { description: "默认 p2" })),
      assigneeSubject: opt(nullable(str({ maxLength: 255 }), { description: "处理人 subject，省略时未分配" })),
      ccSubjects: opt(arr(str({ maxLength: 255 }), { uniqueItems: true })),
      relatedIssueKeys: opt(arr(key, { maxItems: issuePilotConfig.limits.relatedIssues, uniqueItems: true })),
      attachments: opt(arr(attachment, { maxItems: limits.attachments, description: "创建时上传的附件；支持文本、图片和二进制文件；单个及所有附件合计不超过 20 MiB" })),
    }),
  },
  {
    name: "dingtalk_import",
    description:
      "从钉钉单条记录链接直接创建工单并保存记录附件，不预览、不按人员或状态筛选。字段映射来自数据库偏好，默认标题使用序号。重复导入返回已有工单。服务和处理方式由 services_list 发现，处理人由 users_list 发现，可用 assigneeSubject 指定；省略时指派给当前调用用户。",
    inputSchema: importSchema("钉钉 /notable/record 单条记录链接，包含 dentryUuid、sheetId、rowId"),
  },
  {
    name: "ticketops_import",
    description: "使用当前调用用户的 TicketOps 个人凭证读取工单或 Bug 和附件，创建本地工单。重复导入返回已有工单。只读访问 TicketOps。",
    inputSchema: importSchema("TicketOps 工单或 Bug 详情链接、工单号或 Bug 编号"),
  },
  {
    name: "issue_message",
    description:
      "向指定工单的智能体发送补充信息、问题或继续处理要求。运行中进入引导/排队流程，空闲时继续处理，已解决工单拒绝。成功只表示已受理，随后读取 issue_get/issue_conversation 查看进展。建议每条新消息生成一个 messageId；响应不明时先核对会话和结果，不自动重发；确认可重试时复用相同 messageId 和内容。",
    inputSchema: obj({
      key,
      message: str({ minLength: 1, maxLength: issuePilotConfig.limits.agentMessageChars, description: "发送给工单智能体的文本" }),
      messageId: opt(str({ pattern: "^[a-zA-Z0-9_-]{1,128}$", description: "调用方生成的消息 ID（1–128 个字母、数字、下划线或连字符）；重试同一条消息时复用，内容不同会被拒绝" })),
    }),
  },
  {
    name: "issue_conversation",
    description: "分页读取工单对话和当前轮次进展，不包含内部提示词或凭证。offset 从 0 开始，nextOffset 指向后续内容；使用 issue_get 判断处理是否结束。",
    inputSchema: obj({ key, ...paging }),
  },
  {
    name: "attachment_read",
    description:
      "按工单和附件 ID 读取文本附件，先校验完整性。offset 从 0 开始；Excel 等二进制文件返回下载路径。文本附件可按 offset／limit 分页读取；超过读取预算时返回 inline: false 与下载路径，不整份读取。附件 ID 从 issue_get 获取。",
    inputSchema: obj({ key, attachmentId: str(), ...linePaging }),
  },
  {
    name: "work_files",
    description: "分页列出本工单工作目录的文件和文件夹。path 省略时为工单根目录，目录可继续进入；会话和运行元数据只列出名称，不提供原始内容。",
    inputSchema: obj({ key, path: opt(str({ maxLength: 4096 })), ...paging }),
  },
  {
    name: "work_file_read",
    description:
      "读取工单工作目录文件的文本内容。二进制文件返回下载路径；path 使用 work_files 返回的相对路径，支持子目录。文本文件可按 offset／limit 分页读取；超过读取预算时返回 inline: false 与下载路径，不整份读取。",
    inputSchema: obj({ key, path: str({ minLength: 1, maxLength: 4096 }), ...linePaging }),
  },
];
const validators = new Map(definitions.map((definition) => [definition.name, compile(structuredClone(definition.inputSchema))]));
const applicationTools = () =>
  definitions.map((definition) => ({
    ...definition,
    inputSchema: { ...definition.inputSchema, type: "object" as const },
    annotations: {
      readOnlyHint: !mutations.has(definition.name),
      destructiveHint: false,
      ...(mutations.has(definition.name) ? { idempotentHint: false } : {}),
      openWorldHint: mutations.has(definition.name),
    },
  }));
type Input = Record<string, unknown>;
const page = <T>(rows: T[], input: Input) => {
  const offset = typeof input.offset === "number" ? input.offset : 0;
  const limit = typeof input.limit === "number" ? input.limit : 30;
  const items = rows.slice(offset, offset + limit);
  return { total: rows.length, offset, items, nextOffset: offset + items.length < rows.length ? offset + items.length : null };
};
const isTextFile = (fileName: string) => /\.(csv|tsv|jsonl?|sql|txt|md|log|ya?ml|xml|properties|html|css|[cm]?[jt]sx?)$/i.test(fileName);
const lines = (text: string, input: Input) => page(text.split(/\r?\n/), { ...input, limit: input.limit ?? 200 });
const bounded = (value: unknown) => {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > limits.responseBytes) throw new Error("mcp_response_too_large_use_smaller_page");
  return { content: [{ type: "text" as const, text }] };
};
type ConversationItem = { id: string; issueId: string; createdAt: string; event: unknown };
/**
 * Paged conversation entries use the same display projection as HTTP/SSE: pasted images become their size
 * instead of Base64 data. A single entry still larger than the response budget is replaced by a marker so
 * one huge event cannot make every page containing it unreadable.
 */
const conversationItem = (envelope: RunEvent): ConversationItem => {
  const projected = agentDisplayEvent(envelope);
  const event = projected.event;
  const visible =
    event.type === "issue_user" && event.images?.length
      ? { ...event, images: event.images.map((image) => ({ type: "image" as const, mimeType: image.mimeType, bytes: Buffer.byteLength(image.data, "base64") })) }
      : event;
  const item: ConversationItem = { id: projected.id, issueId: projected.issueId, createdAt: projected.createdAt, event: visible };
  const bytes = Buffer.byteLength(JSON.stringify(item));
  return bytes <= limits.responseBytes - 1024 ? item : { id: item.id, issueId: item.issueId, createdAt: item.createdAt, event: { type: "display_truncated", bytes } };
};

function createApplicationMcpServer(context: ApiRouteContext, request: Pick<FastifyRequest, "headers">) {
  const server = new Server({ name: "issue-pilot", version: "0.1.0" }, { capabilities: { tools: {}, resources: {} } });
  const headers = typeof request.headers["x-issue-pilot-subject"] === "string" ? { "x-issue-pilot-subject": request.headers["x-issue-pilot-subject"] } : {};
  const api = async (url: string, payload?: Input, attachments: McpAttachment[] = [], extraHeaders: Record<string, string> = {}) => {
    let multipart: { payload: Buffer; headers: Record<string, string> } | undefined;
    if (attachments.length) {
      let totalBytes = 0;
      // Check the whole group before decoding or constructing multipart copies. byteLength may overestimate
      // invalid Base64; the canonical round-trip check below still rejects invalid encodings.
      for (const file of attachments) {
        // oxlint-disable-next-line no-control-regex -- Explicit control bytes are required for sanitization and path validation.
        if (/[/\\\u0000-\u001f\u007f]/.test(file.fileName) || [".", ".."].includes(file.fileName) || Buffer.byteLength(file.fileName) > issuePilotConfig.limits.filesystemNameBytes)
          throw new Error("invalid_attachment_name");
        const mediaType = file.mediaType ?? "application/octet-stream";
        if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mediaType)) throw new Error("invalid_attachment_media_type");
        if (file.contentBase64.length > Math.ceil((limits.attachmentBytes * 4) / 3) + 4) throw new Error("mcp_attachment_too_large");
        const size = Buffer.byteLength(file.contentBase64, "base64");
        if (size > limits.attachmentBytes) throw new Error("mcp_attachment_too_large");
        totalBytes += size;
        if (totalBytes > limits.attachmentTotalBytes) throw new Error("mcp_attachments_too_large");
      }
      const form = new FormData();
      form.append("issue", JSON.stringify(payload));
      for (const file of attachments) {
        const content = Buffer.from(file.contentBase64, "base64");
        if (content.toString("base64") !== file.contentBase64) throw new Error("invalid_attachment_base64");
        form.append("files", new Blob([Uint8Array.from(content)], { type: file.mediaType ?? "application/octet-stream" }), file.fileName);
      }
      const encoded = new Request("http://localhost", { method: "POST", body: form });
      multipart = { payload: Buffer.from(await encoded.arrayBuffer()), headers: { ...headers, "content-type": encoded.headers.get("content-type")! } };
    }
    const response = await context.app.inject({ method: payload ? "POST" : "GET", url, headers: { ...headers, ...extraHeaders }, ...(multipart ?? (payload ? { payload } : {})) });
    if (response.statusCode >= 400) {
      let body: { error?: unknown } | undefined;
      try {
        body = response.json();
      } catch {
        /* Non-JSON framework failures retain the stable fallback below. */
      }
      const receipt = readCreationReceipt(body);
      if (receipt) throw receipt;
      throw new Error(typeof body?.error === "string" && isStableErrorCode(body.error) ? body.error : "mcp_api_failed");
    }
    return response;
  };
  const issue = async (key: string) => JSON.parse((await api(`/api/issues/${encodeURIComponent(key)}`)).body);
  const fileText = (content: Buffer, fileName: string, downloadPath: string, input: Input) => {
    if (!isTextFile(fileName)) return { fileName, size: content.length, downloadPath, binary: true };
    // The file may have grown after its listed size passed the budget check.
    if (content.length > limits.readBytes) return { fileName, size: content.length, downloadPath, binary: false, inline: false, reason: "read_budget_exceeded" };
    return { fileName, downloadPath, ...lines(new TextDecoder("utf-8", { fatal: true }).decode(content), input) };
  };
  const call = async (name: string, input: Input): Promise<unknown> => {
    const key = String(input.key ?? "");
    if (name === "services_list") return JSON.parse((await api("/api/catalog")).body);
    if (name === "users_list") return { currentUser: JSON.parse((await api("/api/me")).body), users: JSON.parse((await api("/api/users")).body) };
    if (name === "issue_create") {
      const { attachments, ...fields } = input;
      return JSON.parse(
        (await api("/api/issues", { description: "", priority: "p2", assigneeSubject: null, ccSubjects: [], relatedIssueKeys: [], ...fields }, attachments as McpAttachment[] | undefined)).body,
      );
    }
    if (name === "dingtalk_import" || name === "ticketops_import")
      return JSON.parse((await api(name === "ticketops_import" ? "/api/ticketops/import" : "/api/dingtalk/import", { priority: "p2", startAgent: false, ...input })).body);
    if (name === "issue_message") {
      // The HTTP admission owner validates the ID and deduplicates retries of an admitted message.
      await api(`/api/issues/${encodeURIComponent(key)}/agent-messages`, { message: input.message }, [], typeof input.messageId === "string" ? { "x-issue-pilot-message-id": input.messageId } : {});
      return { key, accepted: true, next: ["issue_get", "issue_conversation"] };
    }
    if (name === "work_files") return page(JSON.parse((await api(`/api/issues/${encodeURIComponent(key)}/files${input.path ? `?path=${encodeURIComponent(String(input.path))}` : ""}`)).body), input);
    if (name === "issues_search") {
      const rows = JSON.parse((await api("/api/issues")).body) as Array<Record<string, any>>;
      return page(
        rows.filter(
          (row) =>
            (!input.query || `${row.id} ${row.title}`.toLowerCase().includes(String(input.query).toLowerCase())) &&
            (!input.service || row.service.key === input.service) &&
            (!input.environment || row.environmentKey === input.environment) &&
            (!input.status || row.status === input.status),
        ),
        input,
      );
    }
    if (name === "issue_conversation") {
      const row = requireIssue(context.database, key);
      const [binding] = await context.database.db.select().from(agentSessions).where(eq(agentSessions.issueId, row.id)).limit(1);
      let transcript = [] as ReturnType<typeof sessionTranscript>;
      if (binding) transcript = sessionTranscript(await openBoundSession(binding.sessionFile, issueRoot(context.stateRoot, row.key)), row.id);
      const seen = new Set(transcript.map((event) => event.id));
      const selected = page([...transcript, ...context.events.replayCurrent(row.id).filter((event) => !seen.has(event.id))], input);
      return { ...selected, items: selected.items.map(conversationItem) };
    }
    if (name === "work_file_read") {
      const parent = path.posix.dirname(String(input.path));
      const rows = JSON.parse((await api(`/api/issues/${key}/files?path=${encodeURIComponent(parent)}`)).body) as Array<{ name: string; path: string; kind: string; size: number; managed?: boolean }>;
      const file = rows.find((file) => file.path === input.path && file.kind === "file" && !file.managed);
      if (!file) throw new Error("issue_work_file_not_found");
      const { name: fileName, size } = file;
      const downloadPath = `/api/issues/${key}/files/download?path=${encodeURIComponent(file.path)}`;
      if (!isTextFile(fileName)) return { fileName, size, downloadPath, binary: true };
      if (size > limits.readBytes) return { fileName, size, downloadPath, binary: false, inline: false, reason: "read_budget_exceeded" };
      return fileText((await api(downloadPath)).rawPayload, fileName, downloadPath, input);
    }
    const detail = await issue(key);
    if (name === "issue_get") {
      delete detail.workspace?.lastError;
      delete detail.workingDirectory;
      return detail;
    }
    if (name === "attachment_read") {
      const file = detail.attachments.find((file: { id: string }) => file.id === input.attachmentId);
      if (!file) throw new Error("attachment_not_found");
      const downloadPath = `/api/issues/${key}/attachments/${encodeURIComponent(file.id)}`;
      // Binary originals only need metadata and the download path; never buffer the whole file for them.
      if (!isTextFile(file.fileName)) return { fileName: file.fileName, size: file.size, downloadPath, binary: true };
      if (file.size > limits.readBytes) return { fileName: file.fileName, size: file.size, downloadPath, binary: false, inline: false, reason: "read_budget_exceeded" };
      return fileText((await api(downloadPath)).rawPayload, file.fileName, downloadPath, input);
    }
    throw new Error("mcp_tool_not_found");
  };
  server.setRequestHandler("tools/list", async () => ({ tools: applicationTools() }));
  server.setRequestHandler("tools/call", async (request) => {
    try {
      const definition = definitions.find((row) => row.name === request.params.name);
      if (!definition) throw new Error("mcp_tool_not_found");
      const input = request.params.arguments ?? {};
      if (!validators.get(definition.name)!.check(input)) throw new Error("mcp_invalid_input_or_operation_failed");
      return bounded(await call(definition.name, input));
    } catch (error) {
      if (error instanceof IssueCreatedError) return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(error.receipt()) }] };
      const message = error instanceof Error && isStableErrorCode(error.message) ? error.message : "mcp_invalid_input_or_operation_failed";
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  });
  server.setRequestHandler("resources/templates/list", async () => ({ resourceTemplates: [{ uriTemplate: "issue-pilot://issues/{key}", name: "工单详情", mimeType: "application/json" }] }));
  server.setRequestHandler("resources/list", async () => ({
    resources: ["services", "users"].map((name) => ({ uri: `issue-pilot://catalog/${name}`, name, mimeType: "application/json" })),
  }));
  server.setRequestHandler("resources/read", async (request) => {
    const catalog = /^issue-pilot:\/\/catalog\/(services|users)$/.exec(request.params.uri);
    const resource = /^issue-pilot:\/\/issues\/(.+)$/.exec(request.params.uri);
    const issueKey = resource ? parseIssueKey(resource[1]!) : undefined;
    if (!catalog && !issueKey) throw new Error("mcp_resource_not_found");
    const result = bounded(await call(catalog ? `${catalog[1]}_list` : "issue_get", issueKey ? { key: issueKey } : {}));
    return { contents: [{ uri: request.params.uri, mimeType: "application/json", text: result.content[0]!.text }] };
  });
  return server;
}

export function registerApplicationMcp(context: ApiRouteContext) {
  context.app.get("/api/endpoints", async (request, _reply) => {
    await ensureCurrentSubject(context.database, request);
    return { endpoints: [{ name: "Issue Pilot MCP", path: "/mcp", transport: "Streamable HTTP", readOnly: false, tools: applicationTools() }] };
  });
  context.app.post("/mcp", { logLevel: "silent", bodyLimit: limits.requestBytes }, async (request, reply) => {
    const subject = await ensureCurrentSubject(context.database, request);
    const server = createApplicationMcpServer(context, { headers: { "x-issue-pilot-subject": subject } });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.setHeader("Cache-Control", "private, no-store");
    reply.hijack();
    reply.raw.once("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch {
      if (!reply.raw.headersSent)
        reply.raw.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "mcp_request_failed" } }));
      else reply.raw.end();
    }
  });
  for (const method of ["GET", "DELETE"] as const)
    context.app.route({
      method,
      url: "/mcp",
      logLevel: "silent",
      handler: (_request, reply) =>
        reply
          .code(405)
          .header("Allow", "POST")
          .send({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use stateless Streamable HTTP POST" } }),
    });
}
