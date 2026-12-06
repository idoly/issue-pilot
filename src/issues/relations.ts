import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { issueRelations, issueWorkspaces, issues } from "../db/schema.ts";
import type { IssueRelationKind } from "../domain/contracts.ts";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type IssueRelation = { id: string; kind: IssueRelationKind };

/** A reference is identified by the related Issue alone, so versions of reference-only Issues are unchanged. */
export function relationToken(relation: IssueRelation): string {
  return relation.kind === "reference" ? relation.id : `${relation.kind}:${relation.id}`;
}

/**
 * Replace an Issue's relation set (references and dependencies) inside the caller's transaction (the Issue
 * edit). The caller owns authorization, the runnable-state refusal and session closing; this owner owns the
 * rows and the runtime invalidation that follows a change. A changed kind is a delete and an insert, so the
 * relation revision triggers fire. Returns whether the set changed.
 */
export function writeIssueRelations(transaction: Transaction, issueId: string, current: readonly IssueRelation[], requested: readonly IssueRelation[]): boolean {
  const currentTokens = new Set(current.map(relationToken));
  const requestedTokens = new Set(requested.map(relationToken));
  const removed = current.filter((relation) => !requestedTokens.has(relationToken(relation))).map(({ id }) => id);
  const added = requested.filter((relation) => !currentTokens.has(relationToken(relation)));
  if (!removed.length && !added.length) return false;
  if (removed.length)
    transaction
      .delete(issueRelations)
      .where(and(eq(issueRelations.issueId, issueId), inArray(issueRelations.relatedIssueId, removed)))
      .run();
  if (added.length)
    transaction
      .insert(issueRelations)
      .values(added.map(({ id, kind }) => ({ issueId, relatedIssueId: id, kind })))
      .run();
  const now = new Date();
  transaction.update(issueWorkspaces).set({ runtimeReady: false, updatedAt: now }).where(eq(issueWorkspaces.issueId, issueId)).run();
  transaction.update(issues).set({ updatedAt: now }).where(eq(issues.id, issueId)).run();
  return true;
}

/** The relations recorded for an Issue, in the order they were made. */
export function currentRelations(reader: Pick<Database, "select">, issueId: string): Array<IssueRelation & { key: string }> {
  return reader
    .select({ id: issueRelations.relatedIssueId, key: issues.key, kind: issueRelations.kind })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
    .where(eq(issueRelations.issueId, issueId))
    .orderBy(issueRelations.createdAt, issueRelations.relatedIssueId)
    .all();
}
