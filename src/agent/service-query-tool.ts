import { defineTool, type AgentToolResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { compile, lit, union, unknown as unknownSchema, type Schema } from "@earendil-works/pi-schema";
import { structuredJsonResult } from "../capabilities/contracts.ts";
import { DatabaseQueryError, queryDatabase, type ConnectDatabase } from "../capabilities/database.ts";
import { DmsOperationError, queryDms, type DmsQueryRound } from "../capabilities/dms.ts";
import { capabilityToolInputSchema, databaseToolInputSchema, type CapabilityInputs } from "../capabilities/registry.ts";
import { readSlsLogs } from "../capabilities/sls.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { objectToolParameters } from "./tool-schema.ts";
import type { IssueWorkFileStore } from "../workspace/work-files.ts";
import type { AgentSessionContext } from "./context.ts";
import type { CapabilityName, DatabaseTarget, DeploymentConfig, QueryCapability } from "../domain/contracts.ts";

const inlineResultKiB = issuePilotConfig.limits.capability.inlineResultBytes / 1024;

export interface ServiceToolScope {
  environmentKey: string;
  serviceKey: string;
  serviceName: string;
  config: DeploymentConfig;
  credentialErrors?: Partial<Record<CapabilityName, string>>;
  /** The deployment's database targets with their own accounts. */
  databases?: DatabaseTarget[];
}

export function createCapabilityTools(
  context: Pick<AgentSessionContext, "serviceKey" | "environmentKey" | "capabilities">,
  deploymentConfig: DeploymentConfig,
  options: { dms?: Pick<DmsQueryRound, "query">; connectDatabase?: ConnectDatabase; workFiles?: IssueWorkFileStore | undefined; serviceScopes?: ServiceToolScope[] | undefined } = {},
): ToolDefinition<any, any, any>[] {
  const { workFiles, serviceScopes } = options;
  const scopes = structuredClone(serviceScopes ?? [{ environmentKey: context.environmentKey, serviceKey: context.serviceKey, serviceName: context.serviceKey, config: deploymentConfig }]);
  const schemas: Schema[] = [];
  for (const scope of scopes)
    for (const capability of context.capabilities) {
      if (capability === "database" ? !scope.databases?.length : !scope.config[capability]) continue;
      const schema =
        capability === "database"
          ? databaseToolInputSchema(scope.databases!)
          : capabilityToolInputSchema(capability, scope.config[capability]!, { exportEnabled: Boolean(workFiles) && capability === "dms" });
      const variants = Array.isArray(schema.anyOf) ? (schema.anyOf as Schema[]) : [schema];
      for (const variant of variants)
        schemas.push({
          ...variant,
          properties: {
            environment: lit(scope.environmentKey),
            service: lit(scope.serviceKey, { description: scope.serviceName }),
            capability: lit(capability),
            ...(variant.properties as Record<string, Schema>),
          },
          required: ["environment", "service", "capability", ...((variant.required as string[] | undefined) ?? [])],
        });
    }
  if (!schemas.length) return [];
  const schema = objectToolParameters(schemas.length === 1 ? schemas[0]! : union(schemas));
  const validateInput = compile(structuredClone(schema));
  return [
    defineTool({
      name: "service_query",
      label: "Query service evidence",
      parameters: schema,
      outputSchema: unknownSchema(),
      description:
        "Query evidence from a configured environment and service. Development Issues can read production/test sources; other Issues stay in their own environment. Use workspace list/describe to read service investigation notes before choosing a capability. Credentials and allowed query scopes are injected by the server. SLS requires an exact region, project and logstore; there are no custom target names. database runs one statement on a configured MySQL, MariaDB or PostgreSQL database. Native operations remain read-only. Configured service MCP servers, when present, expose separate tools through Pi.",
      promptGuidelines: [
        "When codemode is enabled, service_query resolves to structured JSON data. Batch independent non-DMS evidence reads with Promise.allSettled and return only the fields needed for the answer. Await calls that depend on an earlier result or write the same file.",
        `Inline results are limited to ${inlineResultKiB} KiB of JSON. On sls_result_too_large_narrow_query, narrow from/to, add filters or use SQL analysis with LIMIT. On dms_mcp_result_too_large_use_export or database_result_too_large_use_export, add LIMIT or narrower filters, or use export when the tool offers it.`,
        "database results are { columns, rows } with rows as arrays in column order; dates, times and large numbers stay as the server's text. A database_query_failed error carries the server's sqlState and message: correct the statement instead of retrying it unchanged.",
        "Run DMS batches serially with spacing. Adjust batch size and spacing from observed latency and failures; do not assume a fixed request quota. On DMS failure, the error JSON contains error and diagnostics (phase, elapsedMs, phaseElapsedMs, sqlDispatchAttempted, optional retryAfterSeconds). A dispatch attempt does not prove server execution. Honor retryAfterSeconds when present; otherwise use bounded backoff. Never automatically replay SQL with an unknown result.",
      ],
      execute: async (_id, raw, signal): Promise<AgentToolResult<unknown>> => {
        signal?.throwIfAborted();
        if (!validateInput.check(raw)) throw new Error("invalid_service_query_input");
        const input = raw as Record<string, unknown>;
        const scope = scopes.find((scope) => scope.serviceKey === input.service && scope.environmentKey === input.environment);
        const capability = input.capability as QueryCapability;
        if (!scope || !context.capabilities.includes(capability) || (capability === "database" ? !scope.databases?.length : !scope.config[capability]))
          throw new Error("service_capability_not_available");
        const credentialError = capability === "database" ? undefined : scope.credentialErrors?.[capability];
        if (credentialError) throw new Error(credentialError);
        try {
          if (capability === "database") {
            const result = await queryDatabase(input as CapabilityInputs["database"], scope.databases!, signal, workFiles, options.connectDatabase);
            return structuredJsonResult({ ...result, details: { ...result.details, environment: scope.environmentKey, service: scope.serviceKey } });
          }
          const result =
            capability === "dms"
              ? await (options.dms
                  ? options.dms.query(input as CapabilityInputs["dms"], scope.config.dms!, signal, workFiles)
                  : queryDms(input as CapabilityInputs["dms"], scope.config.dms!, signal, undefined, workFiles))
              : await readSlsLogs(input as CapabilityInputs["sls"], scope.config.sls!, signal);
          return structuredJsonResult({ ...result, details: { ...result.details, environment: scope.environmentKey, service: scope.serviceKey } });
        } catch (error) {
          if (error instanceof DatabaseQueryError) throw new Error(JSON.stringify(error));
          if (!(error instanceof DmsOperationError)) throw error;
          // Only expose stable codes and measured metadata, never the SDK error or its cause.
          throw new Error(JSON.stringify({ error: error.message, diagnostics: error.diagnostics }));
        }
      },
    }),
  ];
}
