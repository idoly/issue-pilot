import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { issueRelations, issueWorkspaces, issues } from "../db/schema.ts";

/**
 * Replace an Issue's related-Issue set in one transaction. The caller owns authorization, the runnable-state
 * refusal and session closing; this owner owns the rows and the runtime invalidation that follows a change.
 */
export function updateIssueRelations(database: Database, issueId: string, currentIds: readonly string[], requestedIds: readonly string[]): void {
  const current = new Set(currentIds);
  const requested = new Set(requestedIds);
  const removed = [...current].filter((id) => !requested.has(id));
  const added = [...requested].filter((id) => !current.has(id));
  if (!removed.length && !added.length) return;
  database.transaction((transaction) => {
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
  });
}
