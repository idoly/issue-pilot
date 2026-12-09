import type { McpConnectionInput } from "../data/client";

type Transport = McpConnectionInput["transport"];
export interface ImportedMcpServer {
  name: string;
  url: string;
  transport: Transport;
  authorization: string;
}
export interface McpImport {
  servers: ImportedMcpServer[];
  errors: string[];
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Claude-compatible server types; stdio needs a local process, which personal connections never start. */
function transportOf(entry: Record<string, unknown>, name: string): Transport | string {
  if ("command" in entry) return `${name}：只支持远程 HTTPS MCP，不支持 stdio（command）`;
  const type = entry.type ?? entry.transport;
  if (type === undefined || type === "http" || type === "streamable-http" || type === "streamableHttp" || type === "streamable_http") return "streamable_http";
  if (type === "sse") return "sse";
  return `${name}：不支持的传输方式 ${JSON.stringify(type)}`;
}

/**
 * Reads the standard MCP client shape — `{ "mcpServers": { name: { url, headers } } }` — so a connection can be copied
 * from another client's configuration. Only the Authorization header is stored: it is the one credential every supported
 * remote server here uses, and other headers are reported rather than silently dropped.
 */
export function parseMcpServers(text: string): McpImport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { servers: [], errors: ["不是有效的 JSON"] };
  }
  if (!record(value)) return { servers: [], errors: ["需要 JSON 对象"] };
  const map = "mcpServers" in value ? value.mcpServers : value;
  if (!record(map)) return { servers: [], errors: ["需要 mcpServers 对象"] };
  const servers: ImportedMcpServer[] = [];
  const errors: string[] = [];
  const names = new Set<string>();
  for (const [name, entry] of Object.entries(map)) {
    if (!name.trim()) {
      errors.push("服务器名称不能为空");
      continue;
    }
    if (names.has(name.toLowerCase())) {
      errors.push(`${name}：名称重复`);
      continue;
    }
    names.add(name.toLowerCase());
    if (!record(entry)) {
      errors.push(`${name}：配置必须是对象`);
      continue;
    }
    const transport = transportOf(entry, name);
    if (typeof transport === "string" && !["sse", "streamable_http"].includes(transport)) {
      errors.push(transport);
      continue;
    }
    const rawUrl = entry.url;
    let url: URL;
    try {
      url = new URL(typeof rawUrl === "string" ? rawUrl : "");
    } catch {
      errors.push(`${name}：缺少有效的 url`);
      continue;
    }
    if (url.protocol !== "https:") {
      errors.push(`${name}：只支持 HTTPS 地址`);
      continue;
    }
    let authorization = "";
    if (entry.headers !== undefined) {
      if (!record(entry.headers)) {
        errors.push(`${name}：headers 必须是对象`);
        continue;
      }
      const extra = Object.keys(entry.headers).filter((key) => key.toLowerCase() !== "authorization");
      if (extra.length) {
        errors.push(`${name}：只支持 Authorization 头（发现 ${extra.join("、")}）`);
        continue;
      }
      const header = Object.entries(entry.headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
      if (header !== undefined && (typeof header !== "string" || /[\r\n\0]/.test(header))) {
        errors.push(`${name}：Authorization 必须是单行文本`);
        continue;
      }
      // A bare token (no scheme) is sent as a Bearer token, the usual MCP scheme.
      authorization = header && !/\s/.test(header) ? `Bearer ${header}` : (header ?? "");
    }
    servers.push({ name: name.trim(), url: url.toString(), transport: transport as Transport, authorization });
  }
  if (!servers.length && !errors.length) errors.push("没有找到服务器配置");
  return { servers, errors };
}
