import path from "node:path";
import { chmod } from "node:fs/promises";
import { eq } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { issueAttachments } from "../db/schema.ts";
import type { AgentConfiguration, DeploymentConfig, IssueType } from "../domain/contracts.ts";
import { isDevelopmentEnvironment, personGitIdentity } from "../domain/contracts.ts";
import type { McpConfiguration } from "../mcp/client.ts";
import type { AgentSessionContext } from "./context.ts";
import { createAgentSessionContext } from "./context.ts";
import { gitIdentityEnvironment, type GitCommitIdentity } from "./pi-session.ts";
import type { RoundInputs } from "./round-inputs.ts";
import type { PersonalGitEnvironment } from "../workspace/git-credentials.ts";
import { createWorkspaceTool } from "./workspace-tool.ts";
import type { ServiceToolScope } from "./service-query-tool.ts";
import { resolveIssueCapabilities } from "../configuration/user-credentials.ts";
import { projectCapabilityConfiguration } from "../configuration/credentials.ts";
import type { IssueProjectManager, PreparedIssueProject } from "../workspace/project.ts";
import { assertIssueRoot } from "../workspace/state.ts";
import { openVerifiedAttachmentFile } from "../workspace/attachments.ts";

export interface PrepareAgentRoundInput {
  database: Database;
  stateRoot: string;
  projectManager: IssueProjectManager;
  /** The SQLite inputs this round was keyed by; preparation must not read them again. */
  inputs: RoundInputs;
  gitIdentity: GitCommitIdentity;
  personalGit?: PersonalGitEnvironment;
  /** The round's abort signal; throws when the round is already cancelled. */
  signal: () => AbortSignal | undefined;
  /** Called after the workspace tool changes this round's read roots. */
  onScopeChanged: (roots: string[] | undefined) => void;
}

export interface PreparedAgentRound {
  project: PreparedIssueProject;
  sharedRepositories: boolean;
  /** The validated Issue root: session cwd and attachment originals. */
  workDirectory: string;
  agentConfiguration: AgentConfiguration;
  context: AgentSessionContext;
  deploymentConfig: DeploymentConfig;
  serviceScopes: ServiceToolScope[];
  mcpConfigurations: McpConfiguration[];
  workspaceTool: Awaited<ReturnType<typeof createWorkspaceTool>>;
  commitIdentity: GitCommitIdentity;
  readRoots: () => string[];
}

/** Everything a round needs before the session starts: workspace, evidence, credentials, tools and prompt context. */
export async function prepareAgentRound(input: PrepareAgentRoundInput): Promise<PreparedAgentRound> {
  const { database, inputs, personalGit } = input;
  const { issue, service, owner, model } = inputs;
  const environmentKind = service.environmentKind;
  const agentConfiguration = model.configuration;
  const workDirectory = await assertIssueRoot(input.stateRoot, issue.key);
  input.signal();
  const project = await input.projectManager.prepare(issue, environmentKind, personalGit?.env, input.signal());
  input.signal();
  const sharedRepositories = project.repositories.every((repository) => repository.access === "read");
  await chmod(workDirectory, 0o700);
  await chmod(path.dirname(workDirectory), 0o700);
  const attachments = await database.select().from(issueAttachments).where(eq(issueAttachments.issueId, issue.id));
  for (const attachment of attachments) {
    const handle = await openVerifiedAttachmentFile(workDirectory, attachment.objectKey, attachment.size, attachment.sha256, input.signal());
    await handle.close();
  }
  const queryServices = inputs.environmentServices.filter((row) => !isDevelopmentEnvironment(row.environment.kind));
  const serviceScopes: ServiceToolScope[] = queryServices.map((row) => {
    const config = projectCapabilityConfiguration(row.deployment.config);
    const scope = { environmentKey: row.environment.key, serviceKey: row.service.key, serviceName: row.service.name };
    // Each capability resolves independently so a missing DMS group does not block SLS, and vice versa.
    // Failed targets stay discoverable; the selected query reports its own credential error at execution time.
    const { configuration: resolved, errors: credentialErrors } = resolveIssueCapabilities(config, owner.credentials, inputs.sharedCredentials);
    return { ...scope, config: resolved, credentialErrors, ...(row.deployment.config.dbhub?.length ? { databases: row.deployment.config.dbhub } : {}) };
  });
  const deploymentConfig = serviceScopes.find((scope) => scope.serviceKey === service.key && scope.environmentKey === service.environmentKey)?.config ?? {};
  const mcpConfigurations: McpConfiguration[] = inputs.mcpConfigurations;
  const context = createAgentSessionContext({
    issueKey: issue.key,
    issueType: issue.type as IssueType,
    enabledCapabilities: inputs.enabledCapabilities,
    deploymentConfig,
    additionalDeploymentConfigs: serviceScopes.map((scope) => scope.config),
    databaseTargets: serviceScopes.some((scope) => scope.databases?.length),
    agentConfiguration,
    serviceKey: service.key,
    environmentKey: service.environmentKey,
    environmentKind,
    repositoryAccess: project.repositories.map((repository) => repository.access),
  });
  let readRoots = project.readRoots;
  const commitIdentity = owner.user.role === "developer" ? personGitIdentity(owner.user) : input.gitIdentity;
  const workspaceTool = await createWorkspaceTool(database, issue, environmentKind, input.projectManager, {
    stateRoot: input.stateRoot,
    runtimeRoot: project.runtimeRoot,
    ...(personalGit ? { personalGit } : {}),
    commitEnvironment: gitIdentityEnvironment(commitIdentity),
    networkDomains: agentConfiguration.runtime.networkAllowedDomains ?? [],
    onScopeChanged: (updatedRoots) => {
      if (updatedRoots) readRoots = updatedRoots;
      input.onScopeChanged(updatedRoots);
    },
  });
  return {
    project,
    sharedRepositories,
    workDirectory,
    agentConfiguration,
    context,
    deploymentConfig,
    serviceScopes,
    mcpConfigurations,
    workspaceTool,
    commitIdentity,
    readRoots: () => readRoots,
  };
}
