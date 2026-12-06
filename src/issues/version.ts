import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import type { Database, DatabaseReader } from "../db/client.ts";
import { issueRelations, issueRepositories, issues } from "../db/schema.ts";
import { canModifyIssueCode, issueScopeForWorkMode, parseIssueKey, parseVersionName, versionBranchName, type IssueWorkMode } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { text } from "../domain/input.ts";
import { issueServiceIds } from "../workspace/issue-services.ts";

/**
 * Version owner: a main Issue carries the version name, its children point at it, and dependencies order
 * the children of one version. Membership is immutable (database triggers); this owner validates the
 * cross-row rules the triggers cannot express.
 */

/**
 * A dependency names another child of the same version, and the dependency graph stays acyclic. The caller
 * holds the scope queue, so the edges read here cannot change before its write.
 */
export function validateDependencies(reader: DatabaseReader, issue: { id: string; parentIssueId: string | null }, dependencyIds: readonly string[]): void {
  if (!dependencyIds.length) return;
  if (!issue.parentIssueId) throw new DomainError("dependency_not_sibling", "bad_request");
  const siblings = new Set(
    reader
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.parentIssueId, issue.parentIssueId))
      .all()
      .map(({ id }) => id),
  );
  if (dependencyIds.some((id) => id === issue.id || !siblings.has(id))) throw new DomainError("dependency_not_sibling", "bad_request");
  const edges = new Map<string, string[]>();
  for (const edge of reader
    .select({ from: issueRelations.issueId, to: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.kind, "depends_on"), inArray(issueRelations.issueId, [...siblings])))
    .all()) {
    if (edge.from !== issue.id) edges.set(edge.from, [...(edges.get(edge.from) ?? []), edge.to]);
  }
  edges.set(issue.id, [...dependencyIds]);
  // A cycle through the edited Issue exists exactly when one of its dependencies leads back to it.
  const seen = new Set<string>();
  const pending = [...dependencyIds];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === issue.id) throw new DomainError("dependency_cycle", "conflict");
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(edges.get(id) ?? []));
  }
}

const present = (value: unknown) => value !== undefined && value !== null && value !== "";

/**
 * Creation input for a version's main Issue (versionName) or one of its children (parentIssueKey). The caller
 * holds the scope queue, so the parent's scope and preparation read here hold until the record is inserted;
 * the insert trigger still refuses a parent that is missing, not a version or already complete.
 */
export function parseVersionInput(db: DatabaseReader, input: Record<string, unknown>, mode: IssueWorkMode, serviceId: string): { versionName: string | null; parentIssueId: string | null } {
  const hasVersion = present(input.versionName);
  const hasParent = present(input.parentIssueKey);
  if (hasVersion && hasParent) throw new DomainError("invalid_version_input", "bad_request");
  if (hasVersion) {
    if (mode !== "development_feature") throw new DomainError("version_requires_feature_development", "bad_request");
    const versionName = parseVersionName(input.versionName);
    if (!versionName) throw new DomainError("invalid_version_name", "bad_request");
    if (db.select({ id: issues.id }).from(issues).where(eq(issues.versionName, versionName)).limit(1).all().length) throw new DomainError("version_name_exists", "conflict");
    return { versionName, parentIssueId: null };
  }
  if (!hasParent) return { versionName: null, parentIssueId: null };
  if (!canModifyIssueCode(issueScopeForWorkMode(mode).environmentKind)) throw new DomainError("version_child_requires_development", "bad_request");
  const parentKey = parseIssueKey(text(input.parentIssueKey, "parent_issue_key", 64).trim());
  const [parent] = parentKey ? db.select().from(issues).where(eq(issues.key, parentKey)).limit(1).all() : [];
  if (!parent?.versionName || parent.resolvedAt) throw new DomainError("version_parent_unavailable", "conflict");
  if (!issueServiceIds(db, parent).includes(serviceId)) throw new DomainError("version_service_not_in_parent", "bad_request");
  // Children branch from the parent's release branch; before the parent has prepared it there is nothing to branch from.
  if (!db.select({ id: issueRepositories.id }).from(issueRepositories).where(eq(issueRepositories.issueId, parent.id)).limit(1).all().length)
    throw new DomainError("version_branch_not_prepared", "conflict");
  return { versionName: null, parentIssueId: parent.id };
}

/**
 * Approve a child Issue at the content revision the approver saw. One conditional update, so a concurrent
 * content edit either lands first (and the approval is refused as stale) or makes this approval stale.
 */
export function approveVersionChild(db: Database, issueId: string, approverSubject: string, contentRevision: number): void {
  const approved = db
    .update(issues)
    .set({ approvedBySubject: approverSubject, approvedAt: new Date(), approvedContentRevision: sql`${issues.contentRevision}` })
    .where(and(eq(issues.id, issueId), eq(issues.contentRevision, contentRevision), isNotNull(issues.parentIssueId), isNull(issues.resolvedAt)))
    .returning({ id: issues.id })
    .all();
  if (approved.length) return;
  const [current] = db.select({ parentIssueId: issues.parentIssueId, resolvedAt: issues.resolvedAt }).from(issues).where(eq(issues.id, issueId)).limit(1).all();
  if (!current?.parentIssueId || current.resolvedAt) throw new DomainError("version_approval_not_allowed", "conflict");
  throw new DomainError("issue_content_changed", "conflict");
}

/**
 * Agent workspace scope changes on version Issues: a child includes only services of its version, and the
 * main Issue keeps every service an unresolved child still works in. Returns the refusal code or null.
 */
export function versionScopeRefusal(
  db: DatabaseReader,
  issue: { id: string; versionName: string | null; parentIssueId: string | null },
  serviceId: string,
  operation: "include" | "remove",
): "version_service_not_in_parent" | "version_service_used_by_child" | null {
  if (operation === "include" && issue.parentIssueId) {
    const [parent] = db.select().from(issues).where(eq(issues.id, issue.parentIssueId)).limit(1).all();
    if (!parent || !issueServiceIds(db, parent).includes(serviceId)) return "version_service_not_in_parent";
  }
  if (operation === "remove" && issue.versionName) {
    const children = db
      .select()
      .from(issues)
      .where(and(eq(issues.parentIssueId, issue.id), isNull(issues.resolvedAt)))
      .all();
    if (children.some((child) => issueServiceIds(db, child).includes(serviceId))) return "version_service_used_by_child";
  }
  return null;
}

/** The version facts an Agent round needs; undefined for Issues outside a version. */
export function versionPromptContext(
  reader: DatabaseReader,
  issue: { versionName: string | null; parentIssueId: string | null; contentRevision: number; approvedContentRevision: number | null },
): string | undefined {
  if (issue.versionName) {
    const branch = versionBranchName(issue.versionName);
    return [
      `Version: this is the main Issue of version ${issue.versionName}. Its bound branch in every repository is ${branch}, created from production.`,
      `Child Issues branch from origin/${branch}: push ${branch} with workspace push once it is prepared (the first push creates the remote branch), and push again after changes children need.`,
      "Use workspace include for every service the version changes. Help the user plan the version's requirements and their order; the user creates the child Issues.",
    ].join("\n");
  }
  if (!issue.parentIssueId) return undefined;
  const [parent] = reader.select({ key: issues.key, versionName: issues.versionName }).from(issues).where(eq(issues.id, issue.parentIssueId)).limit(1).all();
  if (!parent?.versionName) return undefined;
  const approved = issue.approvedContentRevision !== null && issue.approvedContentRevision === issue.contentRevision;
  return [
    `Version: this Issue is a child of version ${parent.versionName} (main Issue ${parent.key}). Its baseline is origin/${versionBranchName(parent.versionName)}, not production; include only services that belong to the version.`,
    approved
      ? "Approval: the current content is approved. Implement it."
      : "Approval: the current content is not approved yet. Analyze and propose the change only; do not edit code until it is approved.",
  ].join("\n");
}
