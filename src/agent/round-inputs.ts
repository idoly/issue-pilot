import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

import { loadGlobalAgentRevision, resolveAgentModel } from "../configuration/agent.ts";
import { loadEnabledCapabilities } from "../configuration/capability-switches.ts";
import { loadMcpConnections, mcpServerNames, personalMcpConnections, serviceMcpConnections } from "../configuration/service-mcp.ts";
import { issueCredentialOwner, loadSharedCapabilityCredentials, loadSharedCredentialRevision } from "../configuration/user-credentials.ts";
import { readSnapshot, type Database } from "../db/client.ts";
import { environments, issues, services } from "../db/schema.ts";
import { ENVIRONMENT_KINDS, type EnvironmentKind } from "../domain/contracts.ts";
import { versionPromptContext } from "../issues/version.ts";
import { issueServiceIds, listEnvironmentServices } from "../workspace/issue-services.ts";
import { loadRelatedIssues } from "../workspace/project.ts";

export type RoundInputs = ReturnType<typeof loadRoundInputs>;

/**
 * Everything one Agent round reads from SQLite before its session starts, from one snapshot, and the key of a
 * session prepared from it. A live session is only a cache of one round's preparation: the engine reuses it while
 * this key is unchanged and otherwise prepares afresh, so configuration writers never need to know which sessions
 * read what they change.
 *
 * Round preparation takes these values instead of reading them again. Workspace preparation (project.ts) still reads
 * the entry and included services' repositories and the related Issues itself; the key covers those reads through
 * the services' revisions and the same related-Issue query, and is read before them, so a change in between can only
 * cost one extra preparation.
 *
 * Deliberately outside the key: application parameters (hot-updated through their own path and read when an
 * operation starts), the Issue's status and its own repository rows, workspace and session binding (written by
 * rounds themselves and by reservation-protected lifecycle operations that close the session), attachments (changed
 * only by Issue edits, which close the session) and the runtime user's Pi resources. Secret-bearing groups enter
 * only by revision.
 */
export function loadRoundInputs(database: Database, issueId: string) {
  return readSnapshot(database, (reader) => {
    const [issue] = reader.select().from(issues).where(eq(issues.id, issueId)).limit(1).all();
    if (!issue) throw new Error("issue_not_found");
    const [scope] = reader
      .select({ id: services.id, key: services.key, name: services.name, description: services.description, environmentKey: environments.key, environmentKind: environments.kind })
      .from(services)
      .innerJoin(environments, eq(environments.id, issue.environmentId))
      .where(eq(services.id, issue.serviceId))
      .limit(1)
      .all();
    if (!scope) throw new Error("issue_service_not_found");
    if (!ENVIRONMENT_KINDS.includes(scope.environmentKind as EnvironmentKind)) throw new Error("unsupported_issue_environment_kind");
    const service = { ...scope, environmentKind: scope.environmentKind as EnvironmentKind };
    const owner = issueCredentialOwner(reader, issue);
    // The owner's complete personal model group replaces the shared model and key; only its absence selects the shared group.
    const model = resolveAgentModel(reader, owner.credentials?.modelCredentials);
    const environmentServices = listEnvironmentServices(reader, issue.environmentId);
    const includedServiceIds = issueServiceIds(reader, issue);
    const included = new Set(includedServiceIds);
    // Service connections of the entry and included services, then the credential owner's personal connections.
    const connections = loadMcpConnections(reader);
    const mcpRows = [
      ...serviceMcpConnections(
        connections,
        environmentServices.filter((row) => included.has(row.service.id)).map((row) => row.deployment.id),
      ),
      ...personalMcpConnections(connections, owner.user.subject),
    ];
    const serverNames = mcpServerNames(mcpRows);
    const deploymentNames = new Map(environmentServices.map((row) => [row.deployment.id, `${row.service.name} · ${row.environment.key}`]));
    // Pi names each server by its session slug and shows the description beside its tools.
    const mcpConfigurations = mcpRows.map((row) => ({
      ...row,
      id: serverNames.get(row.id)!,
      name: row.deploymentId ? `${row.name}（服务 ${deploymentNames.get(row.deploymentId) ?? ""}）` : `${row.name}（个人 MCP）`,
    }));
    const sharedCredentials = loadSharedCapabilityCredentials(reader);
    const enabledCapabilities = loadEnabledCapabilities(reader);
    const version = versionPromptContext(reader, issue);
    const relatedIssues = loadRelatedIssues(reader, issue.id);
    const fingerprint = {
      issue: { id: issue.id, key: issue.key, type: issue.type, serviceId: issue.serviceId, environmentId: issue.environmentId, versionName: issue.versionName, parentIssueId: issue.parentIssueId },
      includedServiceIds,
      service,
      version: version ?? null,
      owner: {
        subject: owner.user.subject,
        role: owner.user.role,
        displayName: owner.user.displayName,
        email: owner.user.email,
        // Personal model, SSH, DMS and SLS groups advance this revision with every saved change.
        credentialsRevision: owner.credentials?.revision ?? null,
      },
      // The shared model, runtime and key share one revision; the shared DMS and SLS groups have their own.
      sharedRevisions: { agent: loadGlobalAgentRevision(reader), dms: loadSharedCredentialRevision(reader, "dms"), sls: loadSharedCredentialRevision(reader, "sls") },
      enabledCapabilities,
      // A service revision advances with its metadata, deployments, capability targets, database targets and repository bindings.
      deployments: environmentServices.map(({ service: row, deployment, environment }) => [row.id, row.revision, deployment.id, deployment.updatedAt, environment.id, environment.kind]),
      // updatedAt has second precision, so the target and a digest of its credentials join it; secrets never enter as text.
      mcp: mcpRows
        .map(({ id, name, enabled, deploymentId, ownerSubject, updatedAt, url, transport, authorization, stdio }) => [
          id,
          name,
          enabled,
          deploymentId,
          ownerSubject,
          updatedAt,
          url,
          transport,
          createHash("sha256")
            .update(JSON.stringify([authorization, stdio]))
            .digest("base64url"),
        ])
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      // What defines a related Issue's read-only view: its scope, resolution, release marker and recorded repositories.
      related: relatedIssues.map(({ relatedIssueId, related, repositories }) =>
        related
          ? {
              id: relatedIssueId,
              key: related.issue.key,
              serviceId: related.issue.serviceId,
              environmentId: related.issue.environmentId,
              resolved: related.issue.resolvedAt !== null,
              releasedAt: related.releasedAt,
              repositories: repositories
                .map(({ url, baseBranch, workingBranch, localPath, workspaceName, commitBefore }) => [url, baseBranch, workingBranch, localPath, workspaceName, commitBefore])
                .sort(([left], [right]) => String(left).localeCompare(String(right))),
            }
          : { id: relatedIssueId, missing: true },
      ),
    };
    return {
      issue,
      service,
      owner,
      model,
      environmentServices,
      mcpConfigurations,
      sharedCredentials,
      enabledCapabilities,
      version,
      key: createHash("sha256").update(JSON.stringify(fingerprint)).digest("base64url"),
    };
  });
}
