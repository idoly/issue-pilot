import { CODEMODE_OPTIONS_PREFIX, comparableName, parseCodemodeSource } from "@earendil-works/pi-codemode";
import { createCodemodeExtension, type ExtensionFactory, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { generatedWorkFileSaver } from "../workspace/work-files.ts";

/**
 * Codemode scripts default to no deadline and share one process-wide worker pool, so a runaway script
 * (for example `while (true) {}`) would keep a worker until the round is cancelled. The model response
 * watchdog does not run during tool execution; this default bounds a script like the model idle budget.
 */
const codemodeScriptTimeoutMs = 5 * 60_000;

export const mcpResourceTools = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const resourceNames = mcpResourceTools.map(comparableName);

export function createIssueCodemodeExtension(root: string, registry?: ModelRegistry): ExtensionFactory {
  const base = createCodemodeExtension({ models: !!registry, saveOutput: generatedWorkFileSaver(root, "codemode") });
  return async (pi) => {
    await base({
      ...pi,
      registerTool(tool) {
        // Pi waits lazily for mcp__<server> namespaces. Its three shared resource tools
        // have no namespace and must be registered before the script snapshots its tools.
        pi.registerTool({
          ...tool,
          execute(id, params, signal, onUpdate, ctx) {
            // Inherit Pi’s live tool getters, which are not enumerable on the execution context.
            return tool.execute(id, params, signal, onUpdate, registry ? Object.create(ctx, { modelRegistry: { value: registry } }) : ctx);
          },
          reachesTools(input) {
            const code = input.code;
            if (typeof code === "string") {
              const normalized = comparableName(code);
              // Also wait on computed lookups such as tools[key] when no server namespace is visible.
              if (resourceNames.some((name) => normalized.includes(name)) || /\btools\s*(?:\?\.\s*)?\[(?!\s*["']mcp__)/.test(code)) return "all";
            }
            return tool.reachesTools?.(input) ?? [];
          },
        });
      },
    });
    pi.on("tool_call", (event) => {
      if (event.toolName !== "codemode") return;
      const input = event.input as { code?: unknown };
      if (typeof input.code !== "string") return;
      // Use Pi's actual first-line grammar. Invalid inputs still get Pi's normal tool error.
      let parsed;
      try {
        parsed = parseCodemodeSource(input.code);
      } catch {
        return;
      }
      if (parsed.options.timeoutMs !== undefined) return;
      input.code = `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify({ timeout_ms: codemodeScriptTimeoutMs, max_output_tokens: parsed.options.maxOutputTokens })}\n${parsed.code}`;
    });
  };
}
