import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { drizzle } from "drizzle-orm/node-sqlite";

import { applicationConfig } from "../config.ts";

/** The database file is always explicit: a default here could open production state from an isolated root. */
export function openDatabase(file: string) {
  const databasePath = path.resolve(file);
  const directory = path.dirname(databasePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  closeSync(openSync(databasePath, "a", 0o600));
  chmodSync(databasePath, 0o600);

  // Migrations run with foreign keys off; bootstrap checks and then enables them.
  const client = new DatabaseSync(databasePath, { timeout: applicationConfig.state.sqliteBusyTimeoutMs, enableForeignKeyConstraints: false });
  return {
    client,
    db: drizzle({ client }),
    close: () => client.close(),
  };
}

export type DatabaseConnection = ReturnType<typeof openDatabase>;
export type Database = DatabaseConnection["db"];

export type DatabaseReader = Pick<Database, "select">;

/** A promise here would commit the transaction before its awaited reads run. */
type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

/** One consistent read without reserving the writer; the projection is synchronous, so nothing interleaves with it. */
export function readSnapshot<T>(database: Database, project: (reader: DatabaseReader) => Synchronous<T>): T {
  // The parameter type already rules out promises; drizzle cannot see that through the generic.
  return database.transaction((transaction) => project(transaction) as never, { behavior: "deferred" }) as T;
}

/** Leave room for other bound values and stay below SQLite's variable limit. */
export async function readInBatches<Input, Row>(values: readonly Input[], select: (batch: Input[]) => PromiseLike<Row[]>): Promise<Row[]> {
  const rows: Row[] = [];
  for (let offset = 0; offset < values.length; offset += 500) {
    rows.push(...(await select(values.slice(offset, offset + 500))));
  }
  return rows;
}
