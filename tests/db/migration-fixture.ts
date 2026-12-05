import assert from "node:assert/strict";
import { cp, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

import type { DatabaseConnection } from "../../src/db/client.ts";

/** Build the actual historical schema without attempting to undo later migrations. */
export async function migrateBefore(database: DatabaseConnection, folder: string, tag: string): Promise<void> {
  const migrations = await migrationFolders();
  const index = migrations.findIndex((name) => name.endsWith(`_${tag}`));
  assert.ok(index > 0, `Missing migration boundary: ${tag}`);
  await copyMigrations(folder, migrations.slice(0, index));
  migrate(database.db, { migrationsFolder: folder });
}

/** Apply exactly through the named migration, leaving later migrations unapplied. */
export async function migrateThrough(database: DatabaseConnection, folder: string, tag: string): Promise<void> {
  const migrations = await migrationFolders();
  const index = migrations.findIndex((name) => name.endsWith(`_${tag}`));
  assert.ok(index >= 0, `Missing migration boundary: ${tag}`);
  await copyMigrations(folder, migrations.slice(0, index + 1));
  migrate(database.db, { migrationsFolder: folder });
}

/** Folder names start with a UTC timestamp, so name order is migration order. */
async function migrationFolders(): Promise<string[]> {
  return (await readdir("drizzle", { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

async function copyMigrations(folder: string, migrations: string[]): Promise<void> {
  await mkdir(folder, { recursive: true });
  await Promise.all(migrations.map((name) => cp(path.join("drizzle", name), path.join(folder, name), { recursive: true })));
}
