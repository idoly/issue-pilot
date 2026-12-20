import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { agentSessions } from "../db/schema.ts";
import { DomainError } from "../domain/errors.ts";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { assertSessionFileComplete, isIssueSessionPath } from "./pi-session.ts";

/** Reset replaces the bound file. Appending a message changes neither this token nor the metadata version. */
export function sessionBindingVersion(issueId: string, file: string): string {
  return createHash("sha256")
    .update(JSON.stringify([issueId, file]))
    .digest("hex");
}

export function assertSessionVersion(database: Database, issueId: string, expected: string | undefined): void {
  if (expected === undefined) return;
  const binding = database.select().from(agentSessions).where(eq(agentSessions.issueId, issueId)).get();
  const current = binding ? sessionBindingVersion(issueId, binding.sessionFile) : "unbound";
  if (expected !== current) throw new DomainError("agent_session_changed", "conflict");
}

/** A bound session file that disappeared is a stable condition, not an internal error. */
export async function ownSessionFile<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("agent_session_file_missing", { cause: error });
    throw error;
  }
}

/**
 * One owner for opening a session file recorded in `agent_sessions`. Every reader (agent rounds, SSE,
 * history pages and inbound MCP) must apply the same binding rule and completeness check; Pi must also
 * resolve the file back to the recorded path, never to a replacement.
 */
export function assertBoundSessionPath(file: string, root: string): void {
  if (!isIssueSessionPath(file, root)) throw new Error("agent_session_file_incomplete");
}

export async function openBoundSession(file: string, root: string): Promise<SessionManager> {
  assertBoundSessionPath(file, root);
  return ownSessionFile(async () => {
    await assertSessionFileComplete(file);
    const manager = SessionManager.open(file, root, root);
    if (manager.getSessionFile() !== path.resolve(file)) throw new Error("agent_session_file_incomplete");
    return manager;
  });
}
