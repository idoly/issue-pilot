import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { ENVIRONMENT_KINDS } from "../domain/contracts.ts";
import { openDatabase, type DatabaseConnection } from "./client.ts";
import { environments, subjects } from "./schema.ts";

export function migrateDatabase(database: DatabaseConnection): void {
  migrate(database.db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  assertForeignKeys(database);
}

/**
 * Migrations run with foreign_keys=off and commit before returning, so a migration can leave rows that
 * no later statement reports. Check on every open, not only after a migration ran: the journal has already advanced
 * when this fails, and a check limited to new migrations would let the next start proceed silently. The check is one
 * indexed pass over the child tables of this configuration/Issue database (conversations live in JSONL).
 */
function assertForeignKeys(database: DatabaseConnection): void {
  const rows = database.client.prepare("PRAGMA foreign_key_check").all();
  if (!rows.length) return;
  const sample = rows.slice(0, 20).map((row) => `${String(row.table)}#${String(row.rowid)}->${String(row.parent)}`);
  throw new Error(`database_foreign_key_violation: ${rows.length} row(s) ${sample.join(", ")}${rows.length > sample.length ? ", ..." : ""}`);
}

function recoverInterruptedIssues(database: DatabaseConnection): void {
  // The partial Workspace index and Issue status index keep recovery proportional to interrupted work.
  // Apply both sides of the state change together; another crash must not leave a half-recovered round.
  database.db.transaction(
    (transaction) => {
      transaction.run(sql`UPDATE issues SET status = 'open', updated_at = unixepoch()
       WHERE id IN (SELECT issue_id FROM issue_workspaces WHERE status IN ('preparing', 'running'))
         AND status NOT IN ('resolved', 'open')`);
      transaction.run(sql`UPDATE issues AS i SET status = CASE w.status WHEN 'ready' THEN 'pending' ELSE 'open' END, updated_at = unixepoch()
       FROM issue_workspaces AS w WHERE i.status = 'in_progress' AND w.issue_id = i.id AND w.status IN ('ready', 'failed')`);
      transaction.run(sql`UPDATE issue_workspaces SET status = 'failed', released_at = NULL, last_error = coalesce(last_error, 'agent_interrupted_by_api_restart'), updated_at = unixepoch()
       WHERE status IN ('preparing', 'running')`);
    },
    { behavior: "immediate" },
  );
}

export async function openApplicationDatabase(file: string, connect: typeof openDatabase = openDatabase): Promise<DatabaseConnection> {
  const database = connect(file);
  try {
    database.client.exec("PRAGMA journal_mode = WAL");
    migrateDatabase(database);
    database.client.exec("PRAGMA foreign_keys = ON");
    const [existingSubject] = await database.db.select({ subject: subjects.subject }).from(subjects).limit(1);
    if (!existingSubject) {
      const user = issuePilotConfig.bootstrapUser;
      await database.db.insert(subjects).values({ subject: user.subject, displayName: user.name, email: user.email, role: user.role, isAdmin: user.isAdmin });
    }
    recoverInterruptedIssues(database);

    for (const kind of ENVIRONMENT_KINDS) {
      const definition = { key: kind, name: issuePilotConfig.defaults.environments[kind], kind };
      const [existing] = await database.db.select().from(environments).where(eq(environments.key, kind)).limit(1);
      if (existing && (existing.name !== definition.name || existing.kind !== kind)) {
        await database.db.update(environments).set({ name: definition.name, kind, updatedAt: new Date() }).where(eq(environments.id, existing.id));
      } else if (!existing) {
        await database.db.insert(environments).values(definition);
      }
    }
    return database;
  } catch (error) {
    try {
      await database.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "database_startup_cleanup_failed");
    }
    throw error;
  }
}
