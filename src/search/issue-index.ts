import { createHash, randomUUID } from "node:crypto";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { asc, eq, gt, inArray, sql } from "drizzle-orm";
import { readInBatches, type Database } from "../db/client.ts";
import { DomainError } from "../domain/errors.ts";
import { issues, subjects } from "../db/schema.ts";
import { EMBEDDING_BATCH_SIZE, EMBEDDING_DIMENSIONS, issueEmbeddings } from "./cloudflare.ts";
import type { IssueSearchHit, IssueSearchSettings } from "./contracts.ts";

const PAGE_SIZE = 256;
const CHUNK_BYTES = 7_000;
const documentFields = { id: issues.id, title: issues.title, description: issues.description };
const createVectors = `CREATE TABLE issue_vectors (
  issue_id TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  digest TEXT NOT NULL,
  embedding F32_BLOB(${EMBEDDING_DIMENSIONS}) NOT NULL CHECK(length(embedding) = ${EMBEDDING_DIMENSIONS * 4}),
  PRIMARY KEY (issue_id, chunk)
)`;

function document(row: { title: string; description: string }): string {
  return [row.title, row.description].join("\n\n").trim();
}

function splitDocument(text: string): string[] {
  const bytes = Buffer.from(text);
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + CHUNK_BYTES, bytes.length);
    if (end < bytes.length) {
      const preferred = start + CHUNK_BYTES / 2;
      const newline = bytes.subarray(preferred, end).lastIndexOf(10);
      if (newline >= 0) end = preferred + newline + 1;
      else while ((bytes[end]! & 0xc0) === 0x80) end--;
    }
    const chunk = bytes.toString("utf8", start, end);
    if (chunk.trim()) chunks.push(chunk);
    start = end;
  }
  return chunks;
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

type Statement = { sql: string; args: SQLInputValue[] };

/** One page of vector changes commits together. */
function writeStatements(client: DatabaseSync, statements: Statement[]): void {
  client.exec("BEGIN IMMEDIATE");
  try {
    for (const { sql, args } of statements) client.prepare(sql).run(...args);
    client.exec("COMMIT");
  } catch (error) {
    try {
      client.exec("ROLLBACK");
    } catch (rollback) {
      throw new AggregateError([error, rollback], "issue_search_index_rollback_failed");
    }
    throw error;
  }
}

/** Stored embeddings are little-endian float32 bytes; copying also aligns them for Float32Array. */
function floats(bytes: Uint8Array): Float32Array {
  return new Float32Array(new Uint8Array(bytes).buffer);
}

function cosineDistance(query: Float32Array, queryNorm: number, stored: Float32Array): number {
  let dot = 0;
  let norm = 0;
  for (let index = 0; index < query.length; index++) {
    dot += query[index]! * stored[index]!;
    norm += stored[index]! * stored[index]!;
  }
  return 1 - dot / (queryNorm * Math.sqrt(norm));
}

const byteOrder = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export class IssueSearchIndexRequired extends DomainError {
  constructor() {
    super("issue_search_index_required", "conflict");
  }
}

/** The file is derived from SQLite and is only opened by explicit refreshes or searches. */
export class IssueSearchIndex {
  private readonly file: string;
  private readonly database: Database;
  private readonly fetchEmbeddings: typeof fetch;

  constructor(database: Database, stateRoot: string, fetchEmbeddings: typeof fetch) {
    this.database = database;
    this.fetchEmbeddings = fetchEmbeddings;
    this.file = join(stateRoot, "vectors.db");
  }

  private indexInfo() {
    return lstat(this.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  }

  private async openExisting(): Promise<DatabaseSync | undefined> {
    const info = await this.indexInfo();
    if (!info) return undefined;
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error("invalid_issue_search_index");
    return new DatabaseSync(this.file, { timeout: 5_000 });
  }

  private async publishFirstPage(statements: Statement[], signal: AbortSignal, verify: () => Promise<void>): Promise<void> {
    const staged = `${this.file}.${randomUUID()}.tmp`;
    await (await open(staged, "ax", 0o600)).close();
    try {
      const client = new DatabaseSync(staged, { timeout: 5_000 });
      try {
        client.exec(createVectors);
        writeStatements(client, statements);
      } finally {
        client.close();
      }
      await verify();
      // Refreshes are serialized under the API's state lease. Refuse an unexpected file.
      if (await this.indexInfo()) throw new Error("issue_search_index_already_exists");
      signal.throwIfAborted();
      await rename(staged, this.file);
    } catch (error) {
      await unlink(staged).catch((cleanup) => {
        throw new AggregateError([error, cleanup], "issue_search_index_cleanup_failed");
      });
      throw error;
    }
  }

  private async removeDeleted(client: DatabaseSync, signal: AbortSignal, verify: () => Promise<void>): Promise<number> {
    const ids = client
      .prepare("SELECT DISTINCT issue_id FROM issue_vectors")
      .all()
      .map((row) => String(row.issue_id));
    const live = new Set(await readInBatches(ids, (batch) => this.database.select({ id: issues.id }).from(issues).where(inArray(issues.id, batch))).then((rows) => rows.map(({ id }) => id)));
    const deleted = ids.filter((id) => !live.has(id));
    if (!deleted.length) return 0;
    await verify();
    signal.throwIfAborted();
    for (let i = 0; i < deleted.length; i += PAGE_SIZE) {
      signal.throwIfAborted();
      const args = deleted.slice(i, i + PAGE_SIZE);
      client.prepare(`DELETE FROM issue_vectors WHERE issue_id IN (${args.map(() => "?").join(",")})`).run(...args);
    }
    return deleted.length;
  }

  async refresh(settings: IssueSearchSettings, after: string | undefined, signal: AbortSignal, verify: () => Promise<void>) {
    const existing = await this.openExisting();
    try {
      if (after && !existing) throw new IssueSearchIndexRequired();
      const rows = await this.database
        .select(documentFields)
        .from(issues)
        .where(after ? gt(issues.id, after) : undefined)
        .orderBy(asc(issues.id))
        .limit(PAGE_SIZE + 1);
      const page = rows.slice(0, PAGE_SIZE);
      const ids = page.map(({ id }) => id);
      const saved = existing && ids.length ? existing.prepare(`SELECT DISTINCT issue_id, digest FROM issue_vectors WHERE issue_id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
      const indexed = new Map(saved.map((row) => [row.issue_id, row.digest]));
      let inspected = 0;
      let chunkCount = 0;
      const changed: Array<{ id: string; chunks: string[]; hash: string }> = [];
      for (const row of page) {
        const text = document(row);
        const hash = digest(text);
        if (indexed.get(row.id) !== hash) {
          const chunks = splitDocument(text);
          if (chunkCount && chunkCount + chunks.length > EMBEDDING_BATCH_SIZE) break;
          changed.push({ id: row.id, chunks, hash });
          chunkCount += chunks.length;
        }
        inspected++;
        if (chunkCount >= EMBEDDING_BATCH_SIZE) break;
      }
      if (changed.length || !existing) {
        const documents = changed.flatMap(({ chunks }) => chunks);
        const vectors: Buffer[] = [];
        // A document may span multiple provider batches; replace all its chunks atomically.
        for (let offset = 0; offset < documents.length; offset += EMBEDDING_BATCH_SIZE) {
          await verify();
          signal.throwIfAborted();
          vectors.push(...(await issueEmbeddings(settings, { documents: documents.slice(offset, offset + EMBEDDING_BATCH_SIZE) }, signal, this.fetchEmbeddings)));
        }
        await verify();
        signal.throwIfAborted();
        const statements: Statement[] = [];
        let vectorIndex = 0;
        for (const row of changed) {
          statements.push({ sql: "DELETE FROM issue_vectors WHERE issue_id = ?", args: [row.id] });
          for (let chunk = 0; chunk < row.chunks.length; chunk++) {
            statements.push({ sql: "INSERT INTO issue_vectors (issue_id, chunk, digest, embedding) VALUES (?, ?, ?, ?)", args: [row.id, chunk, row.hash, vectors[vectorIndex++]!] });
          }
        }
        if (existing) writeStatements(existing, statements);
        else await this.publishFirstPage(statements, signal, verify);
      }
      const removed = !after && existing ? await this.removeDeleted(existing, signal, verify) : 0;
      return { indexed: changed.length, removed, nextCursor: rows.length > inspected ? rows[inspected - 1]!.id : null };
    } finally {
      existing?.close();
    }
  }

  async search(settings: IssueSearchSettings, query: string, signal: AbortSignal, verify: () => Promise<void>): Promise<IssueSearchHit[]> {
    const client = await this.openExisting();
    if (!client) throw new IssueSearchIndexRequired();
    try {
      if (!client.prepare("SELECT 1 FROM issue_vectors LIMIT 1").get()) return [];
      await verify();
      signal.throwIfAborted();
      const [vector] = await issueEmbeddings(settings, { query }, signal, this.fetchEmbeddings);
      signal.throwIfAborted();
      // Rank each indexed document version by its closest chunk; ties keep the index's byte order.
      const target = floats(vector!);
      const targetNorm = Math.sqrt(target.reduce((sum, value) => sum + value * value, 0));
      const closest = new Map<string, { issueId: string; digest: string; distance: number }>();
      for (const row of client.prepare("SELECT issue_id, digest, embedding FROM issue_vectors").iterate()) {
        const candidate = { issueId: String(row.issue_id), digest: String(row.digest), distance: cosineDistance(target, targetNorm, floats(row.embedding as Uint8Array)) };
        const key = `${candidate.issueId}\0${candidate.digest}`;
        const best = closest.get(key);
        if (!best || candidate.distance < best.distance) closest.set(key, candidate);
      }
      const ranked = [...closest.values()].sort((left, right) => left.distance - right.distance || byteOrder(left.issueId, right.issueId) || byteOrder(left.digest, right.digest));
      const hits: IssueSearchHit[] = [];
      for (let position = 0; hits.length < 10 && position < ranked.length; position += 40) {
        await verify();
        signal.throwIfAborted();
        const candidates = ranked.slice(position, position + 40);
        const rows = await this.database
          .select({ ...documentFields, key: issues.key, status: issues.status, assignee: sql<string | null>`coalesce(${subjects.displayName}, ${issues.assigneeSubject})` })
          .from(issues)
          .leftJoin(subjects, eq(subjects.subject, issues.assigneeSubject))
          .where(
            inArray(
              issues.id,
              candidates.map((candidate) => candidate.issueId),
            ),
          );
        const current = new Map(rows.map((row) => [row.id, row]));
        for (const candidate of candidates) {
          const issue = current.get(candidate.issueId);
          if (issue && digest(document(issue)) === candidate.digest) hits.push({ key: issue.key, title: issue.title, status: issue.status, assignee: issue.assignee });
          if (hits.length === 10) break;
        }
      }
      return hits;
    } finally {
      client.close();
    }
  }
}
