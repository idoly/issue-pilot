import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import type { DatabaseReader } from "../db/client.ts";
import { environments, issueCcRecipients, issueRelations, issues, issueWorkspaces, services, subjects } from "../db/schema.ts";
import type { AgentRunState } from "../domain/contracts.ts";
import type { IssueExecutionItem } from "./contracts.ts";

export function issueSummaryQuery(reader: DatabaseReader) {
  return reader
    .select({
      issue: {
        id: issues.id,
        key: issues.key,
        title: issues.title,
        priority: issues.priority,
        type: issues.type,
        status: issues.status,
        assigneeSubject: issues.assigneeSubject,
        reporterSubject: issues.reporterSubject,
        resolvedAt: issues.resolvedAt,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
        detailRevision: issues.detailRevision,
        versionName: issues.versionName,
        contentRevision: issues.contentRevision,
        approvedBySubject: issues.approvedBySubject,
        approvedAt: issues.approvedAt,
        approvedContentRevision: issues.approvedContentRevision,
      },
      parentKey: sql<string | null>`(select parent.key from issues as parent where parent.id = ${issues.parentIssueId})`,
      approver: sql<string | null>`(select approver.display_name from subjects as approver where approver.subject = ${issues.approvedBySubject})`,
      dependsOn: sql<string>`(select json_group_array(dependency.key) from ${issueRelations} join issues as dependency on dependency.id = ${issueRelations.relatedIssueId} where ${issueRelations.issueId} = ${issues.id} and ${issueRelations.kind} = 'depends_on')`,
      assignee: subjects.displayName,
      // Read recipients in the same SQLite statement, without a separate query or list of bound Issue IDs.
      ccSubjects: sql<string>`(select json_group_array(${issueCcRecipients.subject}) from ${issueCcRecipients} where ${issueCcRecipients.issueId} = ${issues.id})`,
      service: { key: services.key, name: services.name },
      environmentKey: environments.key,
      workspace: {
        status: issueWorkspaces.status,
        updatedAt: issueWorkspaces.updatedAt,
        runtimeReady: issueWorkspaces.runtimeReady,
        releasedAt: issueWorkspaces.releasedAt,
        lastError: issueWorkspaces.lastError,
      },
    })
    .from(issues)
    .leftJoin(subjects, eq(subjects.subject, issues.assigneeSubject))
    .innerJoin(services, eq(services.id, issues.serviceId))
    .innerJoin(environments, eq(environments.id, issues.environmentId))
    .leftJoin(issueWorkspaces, eq(issueWorkspaces.issueId, issues.id));
}

export type IssueSummaryRow = Awaited<ReturnType<typeof issueSummaryQuery>>[number];

/** List, detail, related Issues and SSE share one projection and opaque change token. */
export function serializeIssueSummary(
  { issue, assignee, ccSubjects, service, environmentKey, workspace, parentKey, approver, dependsOn }: IssueSummaryRow,
  runState: AgentRunState,
): IssueExecutionItem {
  const summary = {
    id: issue.key,
    title: issue.title,
    priority: issue.priority,
    type: issue.type,
    status: issue.status,
    assignee,
    assigneeSubject: issue.assigneeSubject,
    reporterSubject: issue.reporterSubject,
    // Comparing the actual recipients also detects changes within one SQLite timestamp second.
    ccSubjects: (JSON.parse(ccSubjects) as string[]).sort(),
    service,
    environmentKey,
    workspaceStatus: workspace?.status ?? "not_created",
    agentRunning: runState !== "idle",
    resolvedAt: issue.resolvedAt?.toISOString() ?? null,
    createdAt: issue.createdAt.toISOString(),
    updatedAt: issue.updatedAt.toISOString(),
    versionName: issue.versionName,
    parentId: parentKey,
    dependsOn: (JSON.parse(dependsOn) as string[]).sort(),
    contentRevision: issue.contentRevision,
    // Only a version's child Issue is approved; an approval stays valid for the content revision it saw.
    approval: !parentKey
      ? null
      : issue.approvedContentRevision === null
        ? { state: "pending" as const, by: null, at: null }
        : {
            state: issue.approvedContentRevision === issue.contentRevision ? ("approved" as const) : ("stale" as const),
            by: approver ?? issue.approvedBySubject,
            at: issue.approvedAt?.toISOString() ?? null,
          },
  };
  // Readers only compare it with the token of another read, never store it or send it back as a write precondition,
  // so 64 bits of the digest suffice; the full one was about half of a compressed list.
  const revision = createHash("sha256")
    .update(JSON.stringify([summary, issue.detailRevision, runState, workspace?.updatedAt ?? null, workspace?.runtimeReady === true, workspace?.releasedAt ?? null, workspace?.lastError ?? null]))
    .digest("hex")
    .slice(0, 16);
  return { ...summary, revision };
}
