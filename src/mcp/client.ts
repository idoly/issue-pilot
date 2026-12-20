import { addAbortListener } from "node:events";
import { Client, SSEClientTransport, StreamableHTTPClientTransport, type Tool, type Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { applicationParameters } from "../configuration/parameters.ts";
import type { McpStdioConfiguration, McpTransport } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";

export interface McpConfiguration {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  authorization: string;
  enabled: boolean;
  stdio?: McpStdioConfiguration | null;
}
export type McpTool = Pick<Tool, "name" | "description" | "annotations"> & { inputSchema: Record<string, unknown> };
export interface McpSession {
  list(): Promise<McpTool[]>;
  call?(name: string, input: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}
export type McpConnector = (configuration: McpConfiguration, signal: AbortSignal) => Promise<McpSession>;
const limits = issuePilotConfig.limits.capability.mcp;
/** Stable MCP connection failures are upstream refusals; the message stays the code for Pi and diagnostics. */
class McpFailure extends DomainError {
  constructor(code: string, options?: ErrorOptions) {
    super(code, "upstream", options);
  }
}

/** Keep requests on the configured HTTPS origin, including legacy SSE message endpoints. */
export function createMcpFetch(configuration: McpConfiguration, signal: AbortSignal, request: typeof fetch = fetch): typeof fetch {
  const endpoint = new URL(configuration.url);
  return (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.protocol !== "https:" || target.origin !== endpoint.origin) throw new McpFailure("mcp_target_not_allowed");
    const requestSignal = init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
    return request(input, { ...init, redirect: "error", signal: AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]) });
  };
}

/** Drain child stderr without retaining untrusted text: arbitrary launch fields can carry credentials. */
function watchStdioStderr(transport: StdioClientTransport, name: string): void {
  let bytes = 0;
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    bytes += Buffer.byteLength(chunk);
  });
  transport.stderr?.on("end", () => {
    if (!bytes) return;
    try {
      console.warn(
        JSON.stringify({
          level: 40,
          time: Date.now(),
          msg: "mcp_stdio_stderr",
          mcpConnection: name,
          stderrBytes: bytes,
        }),
      );
    } catch {
      // Diagnostics cannot change the connection outcome.
    }
  });
}

/** All external MCP transports use the protocol SDK; Pi consumes them through its public adapter. */
export function createMcpTransport(configuration: McpConfiguration, signal: AbortSignal, request: typeof fetch = fetch): Transport {
  if (configuration.transport === "stdio") {
    if (!configuration.stdio) throw new McpFailure("mcp_stdio_configuration_required");
    const transport = new StdioClientTransport({ ...configuration.stdio, stderr: "pipe" });
    watchStdioStderr(transport, configuration.name);
    return transport;
  }
  const endpoint = new URL(configuration.url);
  const headers = configuration.authorization ? { Authorization: configuration.authorization } : {};
  const guardedFetch = createMcpFetch(configuration, signal, request);
  const options = { fetch: guardedFetch, requestInit: { headers } };
  return configuration.transport === "sse" ? new SSEClientTransport(endpoint, options) : new StreamableHTTPClientTransport(endpoint, options);
}

/** One SDK connection attempt. DMS owns retries, neither caller replays a tool call. */
export async function connectToolClient(transport: Transport, signal: AbortSignal, scope: "mcp" | "dms_mcp") {
  const budget = () => (scope === "mcp" ? applicationParameters().mcpExecutionMs : applicationParameters().dmsExecutionMs);
  const originalClose = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  const closeTransport = () => (closing ??= Promise.resolve().then(originalClose));
  // Client.connect fires close without awaiting it on initialization failure. The SDK path must
  // settle, while this owner awaits the same original promise and reports any cleanup failure.
  transport.close = () => closeTransport().catch(() => undefined);
  const client = new Client({ name: "issue-pilot", version: "0.1.0" }, { versionNegotiation: { mode: "legacy" } });
  let cancellation: ReturnType<typeof addAbortListener> | undefined;
  try {
    signal.throwIfAborted();
    await Promise.race([
      client.connect(transport, { signal, timeout: budget() }),
      new Promise<never>((_, reject) => {
        cancellation = addAbortListener(signal, () => reject(signal.reason));
      }),
    ]);
    signal.throwIfAborted();
  } catch (error) {
    try {
      await closeTransport();
    } catch (cleanupError) {
      throw new McpFailure(scope + "_connection_cleanup_failed", { cause: new AggregateError([error, cleanupError]) });
    }
    throw new McpFailure(signal.aborted ? scope + "_timeout_or_aborted" : scope + "_connection_failed", { cause: error });
  } finally {
    cancellation?.[Symbol.dispose]();
  }
  let definitions = new Map<string, Tool>();
  const options = (signal: AbortSignal) => {
    const timeout = budget();
    return { signal, timeout, maxTotalTimeout: timeout };
  };
  return {
    async listTools(signal: AbortSignal) {
      // SDK v2 listTools() auto-paginates. Enforce our budgets before requesting the next page.
      const tools = new Map<string, Tool>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, options(signal));
        if (tools.size + page.tools.length > limits.tools) throw new McpFailure(scope + "_too_many_tools");
        cursor = page.nextCursor;
        if (cursor && (cursor.length > 1024 || cursors.has(cursor))) throw new McpFailure(scope + "_invalid_cursor");
        if (cursor) cursors.add(cursor);
        for (const tool of page.tools) {
          if (tools.has(tool.name)) throw new McpFailure(scope + "_duplicate_tool_names");
          tools.set(tool.name, tool);
        }
      } while (cursor);
      definitions = tools;
      return [...tools.values()];
    },
    callTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      // A manual list does not seed the SDK's output validator cache.
      const toolDefinition = definitions.get(name);
      return client.callTool({ name, arguments: args }, { ...options(signal), ...(toolDefinition && { toolDefinition }) });
    },
    async close() {
      await client.close();
      await closeTransport();
    },
  };
}

/** Settings and DingTalk use the protocol client without starting an Agent. */
export async function connectMcp(configuration: McpConfiguration, signal: AbortSignal, request: typeof fetch = fetch): Promise<McpSession> {
  const session = await connectToolClient(createMcpTransport(configuration, signal, request), signal, "mcp");
  return {
    list: () => session.listTools(signal),
    call: (name, input) => session.callTool(name, input, signal),
    close: session.close,
  };
}

export async function inspectMcp(configuration: McpConfiguration, connect: McpConnector = connectMcp) {
  const signal = AbortSignal.timeout(applicationParameters().mcpExecutionMs);
  try {
    const session = await connect(configuration, signal);
    let tools: Array<{ name: string; readOnly: boolean }>;
    try {
      tools = (await session.list()).map((tool) => ({
        name: tool.name,
        readOnly: tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true,
      }));
    } catch (error) {
      try {
        await session.close();
      } catch (cleanupError) {
        throw new McpFailure("mcp_operation_cleanup_failed", { cause: new AggregateError([error, cleanupError]) });
      }
      throw error;
    }
    try {
      await session.close();
    } catch (error) {
      throw new McpFailure("mcp_close_failed", { cause: error });
    }
    return tools;
  } catch (error) {
    if (error instanceof McpFailure) throw error;
    if (signal.aborted) throw new McpFailure("mcp_timeout", { cause: error });
    throw new McpFailure("mcp_operation_failed", { cause: error });
  }
}
