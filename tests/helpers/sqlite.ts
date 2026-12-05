import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { errorChain } from "../../src/diagnostics.ts";

export type BatchStatement = string | { sql: string; args: readonly SQLInputValue[] };

/** Apply fixture statements as one write transaction: all of them commit or none do. */
export function writeBatch(client: DatabaseSync, statements: readonly BatchStatement[]): void {
  client.exec("BEGIN IMMEDIATE");
  try {
    for (const statement of statements) {
      if (typeof statement === "string") client.exec(statement);
      else client.prepare(statement.sql).run(...statement.args);
    }
    client.exec("COMMIT");
  } catch (error) {
    if (client.isTransaction) client.exec("ROLLBACK");
    throw error;
  }
}

/** Drizzle wraps driver failures in a query error; match the SQLite message anywhere in the cause chain. */
export function failsWith(pattern: RegExp): (error: unknown) => boolean {
  return (error) => errorChain(error).some((candidate) => candidate instanceof Error && pattern.test(candidate.message));
}
