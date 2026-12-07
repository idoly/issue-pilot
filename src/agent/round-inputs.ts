import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

import { loadGlobalAgentRevision, resolveAgentModel } from "../configuration/agent.ts";
import { loadEnabledCapabilities } from "../configuration/capability-switches.ts";
import { dgateConnection, loadDgateEnabled } from "../configuration/dgate.ts";
import { loadMcpConnections, serviceMcpConnections } from "../configuration/service-mcp.ts";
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
    const mcpConfigurations = serviceMcpConnections(
      loadMcpConnections(reader),
      environmentServices.filter((row) => included.has(row.service.id)).map((row) => row.deployment.id),
    );
    const sharedCredentials = loadSharedCapabilityCredentials(reader);
    const enabledCapabilities = loadEnabledCapabilities(reader);
    // Dgate is offered only while the global switch is on and only with the owner's own complete group; no shared group.
    const dgateEnabled = loadDgateEnabled(reader);
    const dgate = dgateEnabled ? dgateConnection(owner.credentials) : undefined;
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
        // Personal model, SSH, DMS, SLS and Dgate groups advance this revision with every saved change.
        credentialsRevision: owner.credentials?.revision ?? null,
      },
      // The shared model, runtime and key share one revision; the shared DMS and SLS groups have their own.
      sharedRevisions: { agent: loadGlobalAgentRevision(reader), dms: loadSharedCredentialRevision(reader, "dms"), sls: loadSharedCredentialRevision(reader, "sls") },
      enabledCapabilities,
      dgateEnabled,
      // A service revision advances with its metadata, deployments, capability targets, DBHub targets and repository bindings.
      deployments: environmentServices.map(({ service: row, deployment, environment }) => [row.id, row.revision, deployment.id, deployment.updatedAt, environment.id, environment.kind]),
      mcp: mcpConfigurations.map(({ id, name, enabled, deploymentId, updatedAt }) => [id, name, enabled, deploymentId, updatedAt]).sort(([left], [right]) => String(left).localeCompare(String(right))),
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
      /** The owner's application-owned Dgate connection, present only while the switch is on and the owner holds a group. */
      dgate,
      version,
      key: createHash("sha256").update(JSON.stringify(fingerprint)).digest("base64url"),
    };
  });
}
