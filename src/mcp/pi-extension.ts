import { addAbortListener, EventEmitter } from "node:events";
import { devNull } from "node:os";
import path from "node:path";
import { createMcpExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { applicationParameters } from "../configuration/parameters.ts";
import type { AgentCodemodeMode } from "../domain/contracts.ts";
import { generatedWorkFileSaver } from "../workspace/work-files.ts";
import { createMcpTransport, type McpConfiguration, type McpTool } from "./client.ts";
import { assertDgateRequest, isDgateTool, isDgateUrl } from "./dgate.ts";

const limits = issuePilotConfig.limits.capability;
type Validators = Map<string, ReturnType<typeof compile>>;

/** Pi owns discovery and lifecycle; the application's validated configuration projection is authoritative. */
export function createIssueMcpExtension(configurations: McpConfiguration[], codemode: AgentCodemodeMode, root: string): ExtensionFactory {
  const configured = structuredClone(configurations.filter((configuration) => configuration.enabled));
  const exposure = codemode === "off" ? "direct" : "codemode";
  const extension = createMcpExtension({
    saveOutput: generatedWorkFileSaver(root, "mcp"),
    loadConfig: () => ({
      errors: [],
      autoEnableCodemode: false,
      servers: configured.map((configuration) => ({
        name: configuration.id,
        source: "Issue Pilot",
        scope: "extension" as const,
        config: {
          ...(configuration.transport === "stdio" ? configuration.stdio! : { url: configuration.url, headers: { Authorization: configuration.authorization } }),
          exposure,
          // Pi reads this when a request begins; changing parameters does not replace the connection.
          get timeout() {
            return applicationParameters().mcpExecutionMs / 1000;
          },
          description: configuration.name,
        },
      })),
    }),
    logPath: devNull,
    createTransport: (entry, cwd) => {
      const stored = configured.find((configuration) => configuration.id === entry.name);
      if (!stored) throw new Error("mcp_service_not_configured");
      const configuration = stored.stdio ? { ...stored, stdio: { ...stored.stdio, cwd: path.resolve(cwd, stored.stdio.cwd ?? ".") } } : stored;
      // Any connection to an official Dgate host: Pi only ever sees allowlisted tools, and every request is checked before dispatch.
      const dgate = stored.transport !== "stdio" && isDgateUrl(stored.url);
      const lifetime = new AbortController();
      const transport = createMcpTransport(configuration, lifetime.signal);
      const events = new EventEmitter();
      let validators: Validators = new Map();
      const requests = new Map<string | number, Validators>();
      const pages = new Map<string, Validators>();
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= (async () => {
          lifetime.abort();
          await transport.close();
        })());
      const onMessage = (message: JSONRPCMessage) => {
        if ("method" in message || !("id" in message) || message.id === undefined) {
          events.emit("message", message);
          return;
        }
        const previous = requests.get(message.id);
        requests.delete(message.id);
        let forwarded = message;
        try {
          if ("error" in message) {
            events.emit("message", { ...message, error: { code: message.error.code, message: "mcp_operation_failed" } });
            return;
          }
          if ("result" in message) {
            if (Buffer.byteLength(JSON.stringify(message.result)) > limits.resultBytes) throw new Error("mcp_result_too_large");
            if (previous) {
              const result = message.result as { tools: McpTool[]; nextCursor?: string };
              // Filter before validation so an unlisted tool can neither register nor break discovery.
              const tools = dgate ? result.tools.filter((tool) => isDgateTool(tool.name)) : result.tools;
              if (dgate) forwarded = { ...message, result: { ...result, tools } };
              for (const tool of tools) {
                if (previous.has(tool.name)) throw new Error("mcp_duplicate_tool_names");
                if (tool.inputSchema.type && tool.inputSchema.type !== "object") throw new Error("mcp_invalid_tool_schema");
                previous.set(tool.name, compile(structuredClone({ ...tool.inputSchema, type: "object", properties: tool.inputSchema.properties ?? {} }), { formats }));
              }
              if (previous.size > limits.mcp.tools) throw new Error("mcp_too_many_tools");
              if (result.nextCursor) {
                if (result.nextCursor.length > 1024) throw new Error("mcp_invalid_cursor");
                pages.set(result.nextCursor, previous);
              } else {
                validators = previous;
                pages.clear();
              }
            }
            if ((message.result as { isError?: boolean }).isError === true) {
              events.emit("message", { jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: "mcp_tool_failed" }] } });
              return;
            }
          }
          events.emit("message", forwarded);
        } catch (error) {
          const reason = error instanceof Error && /^mcp_[a-z_]+$/.test(error.message) ? error.message : "mcp_operation_failed";
          events.emit("message", { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: reason } });
        }
      };
      const onError = () => {
        events.emit("failure", new Error("mcp_connection_failed"));
      };
      const onClose = () => {
        events.emit("close");
      };
      transport.onmessage = onMessage;
      transport.onerror = onError;
      transport.onclose = onClose;
      return {
        async start() {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(applicationParameters().mcpExecutionMs)]);
          let cancellation: ReturnType<typeof addAbortListener> | undefined;
          try {
            signal.throwIfAborted();
            await Promise.race([
              transport.start(),
              new Promise<never>((_, reject) => {
                cancellation = addAbortListener(signal, () => reject(new Error("mcp_timeout_or_aborted")));
              }),
            ]);
          } catch {
            await close();
            throw new Error(signal.aborted ? "mcp_timeout_or_aborted" : "mcp_connection_failed");
          } finally {
            cancellation?.[Symbol.dispose]();
          }
        },
        async send(message, options) {
          options?.signal?.throwIfAborted();
          if ("method" in message) {
            if (dgate && "id" in message) assertDgateRequest(message.method, message.params);
            const input = message.params as { name?: string; arguments?: unknown; cursor?: string } | undefined;
            if (message.method === "tools/list" && "id" in message) requests.set(message.id, new Map(input?.cursor ? pages.get(input.cursor) : undefined));
            if (message.method === "tools/call" && !validators.get(input?.name ?? "")?.check(input?.arguments ?? {})) throw new Error("invalid_mcp_tool_input");
          }
          try {
            await transport.send(message as JSONRPCMessage);
          } catch (error) {
            // Drop an expired transport so a later call reconnects. Do not replay an
            // operation whose execution result is unknown merely to hide the failure.
            if (error instanceof StreamableHTTPError && error.code === 404) await close();
            // Keep the stable model-facing code; the cause stays diagnostic-only for logs.
            throw new Error("mcp_operation_failed", { cause: error });
          }
        },
        close,
        onMessage(listener) {
          events.on("message", listener);
          return () => {
            events.off("message", listener);
          };
        },
        onError(listener) {
          events.on("failure", listener);
          return () => {
            events.off("failure", listener);
          };
        },
        onClose(listener) {
          events.on("close", listener);
          return () => {
            events.off("close", listener);
          };
        },
        setProtocolVersion(version) {
          transport.setProtocolVersion?.(version);
        },
      };
    },
  });
  // Configuration is managed by HTTP/DB, so the terminal manager must not create a second owner.
  return (pi) => extension({ ...pi, registerCommand() {} });
}
