import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { issueRelations, issueWorkspaces, issues } from "../db/schema.ts";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Replace an Issue's related-Issue set inside the caller's transaction (the Issue edit). The caller owns
 * authorization, the runnable-state refusal and session closing; this owner owns the rows and the runtime
 * invalidation that follows a change. Returns whether the set changed.
 */
export function writeIssueRelations(transaction: Transaction, issueId: string, currentIds: readonly string[], requestedIds: readonly string[]): boolean {
  const current = new Set(currentIds);
  const requested = new Set(requestedIds);
  const removed = [...current].filter((id) => !requested.has(id));
  const added = [...requested].filter((id) => !current.has(id));
  if (!removed.length && !added.length) return false;
  if (removed.length)
    transaction
      .delete(issueRelations)
      .where(and(eq(issueRelations.issueId, issueId), inArray(issueRelations.relatedIssueId, removed)))
      .run();
  if (added.length)
    transaction
      .insert(issueRelations)
      .values(added.map((relatedIssueId) => ({ issueId, relatedIssueId })))
      .run();
  const now = new Date();
  transaction.update(issueWorkspaces).set({ runtimeReady: false, updatedAt: now }).where(eq(issueWorkspaces.issueId, issueId)).run();
  transaction.update(issues).set({ updatedAt: now }).where(eq(issues.id, issueId)).run();
  return true;
}

/** The related Issues recorded for an Issue, in the order they were related. */
export function currentRelations(reader: Pick<Database, "select">, issueId: string): Array<{ id: string; key: string }> {
  return reader
    .select({ id: issueRelations.relatedIssueId, key: issues.key })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
    .where(eq(issueRelations.issueId, issueId))
    .orderBy(issueRelations.createdAt, issueRelations.relatedIssueId)
    .all();
}
