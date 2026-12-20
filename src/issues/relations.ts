import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { issueRelations, issueWorkspaces, issues } from "../db/schema.ts";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Update references and invalidate the runtime view inside the Issue edit transaction. */
export function writeIssueRelations(transaction: Transaction, issueId: string, current: readonly string[], requested: readonly string[]): void {
  const removed = current.filter((id) => !requested.includes(id));
  const added = requested.filter((id) => !current.includes(id));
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
}

/** The relations recorded for an Issue, in the order they were made. */
export function currentRelations(reader: Pick<Database, "select">, issueId: string) {
  return reader
    .select({ id: issueRelations.relatedIssueId, key: issues.key })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
    .where(eq(issueRelations.issueId, issueId))
    .orderBy(issueRelations.createdAt, issueRelations.relatedIssueId)
    .all();
}
