import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { validateReadOnlySql } from "../capabilities/sql.ts";

/**
 * Alibaba Cloud Agent Data Gateway (Dgate) is an ordinary MCP connection that a user or a service deployment adds. Its
 * data reach is bounded by the token's own Dgate ACL, so the application restricts every connection to an official
 * Dgate host to the read-only tools below, whoever configured it. A connection is recognised by host, not by name.
 */
export function isDgateUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  // The parser lowercases and percent-decodes the host but keeps a fully qualified name's trailing dot, which TLS
  // and DNS still accept for the same host.
  return /^dgate-mcp-[a-z0-9-]+\.aliyuncs\.com$/.test(host.toLowerCase().replace(/\.$/, ""));
}

/**
 * The only Dgate tools a session ever registers: catalogue, metadata, wiki and workflow reads, plus exec_sql, whose
 * statement the application checks below. gateway_describe is left out because gateway_call is never offered. Write or
 * risky tools (gateway_call, workflow_approval_action, workflow_permission_apply_action, wiki_edit, wiki_feedback) and
 * every tool the server adds later stay unregistered: tools/list results are filtered against this list each time,
 * including refreshes after tools/list_changed.
 */
export const DGATE_TOOLS = [
  "acl_whoami",
  "acl_my_roles",
  "acl_my_permissions",
  "datasource_list",
  "meta_catalog_list",
  "meta_catalog_search",
  "meta_catalog_get",
  "meta_database_list",
  "meta_database_search",
  "meta_database_get",
  "meta_table_list",
  "meta_table_columns",
  "meta_table_indexes",
  "wiki_ask",
  "wiki_search",
  "wiki_get",
  "wiki_list",
  "workflow_get",
  "workflow_list",
  "workflow_pending_list",
  "workflow_approval_get",
  "exec_sql",
] as const;

const allowedTools: ReadonlySet<string> = new Set(DGATE_TOOLS);
/** Requests a Dgate connection may send: connection setup, tool discovery and allowlisted calls. No resources or prompts. */
const allowedMethods: ReadonlySet<string> = new Set(["initialize", "ping", "server/discover", "subscriptions/listen", "tools/list", "tools/call"]);

export function isDgateTool(name: string): boolean {
  return allowedTools.has(name);
}

/**
 * Refuse a client request before it is dispatched. The transport runs this after every mutable Pi hook and for Codemode
 * calls alike, so nothing a hook changes can bypass it. exec_sql gets the DMS read-only SQL rules and character budget;
 * confirm exists for a human-reviewed NEEDS_CONFIRMATION, so an Agent session never sends one, whatever its value.
 * Dgate's own ACL still decides which data the token reaches; these checks are not a proof for every SQL dialect.
 */
export function assertDgateRequest(method: string, params: unknown): void {
  if (!allowedMethods.has(method)) throw new Error("dgate_method_not_allowed");
  if (method !== "tools/call") return;
  const call = params && typeof params === "object" ? (params as { name?: unknown; arguments?: unknown }) : {};
  if (typeof call.name !== "string" || !allowedTools.has(call.name)) throw new Error("dgate_tool_not_allowed");
  if (call.name !== "exec_sql") return;
  const input = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {};
  if (Object.hasOwn(input, "confirm")) throw new Error("dgate_exec_sql_confirm_not_allowed");
  if (typeof input.statement !== "string") throw new Error("invalid_database_query");
  validateReadOnlySql(input.statement, issuePilotConfig.limits.capability.dms.scriptChars);
}
