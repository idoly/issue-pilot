import {
  CAPABILITY_KEYS,
  canModifyIssueCode,
  configuredCapabilities,
  issueWorkMode,
  normalizeIssueKey,
  type CapabilityName,
  type AgentConfiguration,
  type AgentCodemodeMode,
  type AgentThinkingLevel,
  type DeploymentConfig,
  type EnvironmentKind,
  type IssueType,
  type QueryCapability,
} from "../domain/contracts.ts";

export interface AgentSessionContext {
  issueKey: string;
  serviceKey: string;
  environmentKey: string;
  codemode: AgentCodemodeMode;
  model: { provider: string; modelId: string; thinkingLevel: AgentThinkingLevel };
  capabilities: QueryCapability[];
  canModifyCode: boolean;
}

export function sessionToolAllowlist(context: AgentSessionContext): string[] {
  return ["read", "bash", "edit", "write", "grep", "find", "ls", ...(context.codemode !== "off" ? ["codemode"] : []), ...(context.capabilities.length ? ["service_query"] : [])];
}

export function createAgentSessionContext(input: {
  issueKey: string;
  issueType: IssueType;
  enabledCapabilities: readonly CapabilityName[];
  additionalDeploymentConfigs?: DeploymentConfig[];
  deploymentConfig: DeploymentConfig;
  /** Whether a deployment in query scope has database targets; they carry their own accounts and have no switch. */
  databaseTargets?: boolean;
  agentConfiguration: AgentConfiguration;
  serviceKey: string;
  environmentKey: string;
  environmentKind: EnvironmentKind;
  repositoryAccess: Array<"read" | "write">;
}): AgentSessionContext {
  const agent = input.agentConfiguration;
  // The environment kind owns write access; historical environment/type rows outside the work-mode mapping stay read-only.
  const writableIssue = issueWorkMode(input.environmentKind, input.issueType) !== undefined && canModifyIssueCode(input.environmentKind);
  return {
    issueKey: normalizeIssueKey(input.issueKey),
    serviceKey: input.serviceKey,
    environmentKey: input.environmentKey,
    model: { provider: agent.provider, modelId: agent.model, thinkingLevel: agent.thinkingLevel },
    codemode: agent.codemode,
    capabilities: [
      ...CAPABILITY_KEYS.filter(
        (key) => input.enabledCapabilities.includes(key) && [input.deploymentConfig, ...(input.additionalDeploymentConfigs ?? [])].some((config) => configuredCapabilities(config).includes(key)),
      ),
      ...(input.databaseTargets ? (["database"] as const) : []),
    ],
    canModifyCode: writableIssue && input.repositoryAccess.length > 0 && input.repositoryAccess.every((access) => access === "write"),
  };
}
