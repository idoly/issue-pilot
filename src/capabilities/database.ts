import mysql from "mysql2";
import pg from "pg";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { isHostControlTarget } from "../agent/issue-sandbox.ts";
import { applicationParameters } from "../configuration/parameters.ts";
import type { DatabaseEngine, DatabaseTarget } from "../domain/contracts.ts";
import { workFileName, type IssueWorkFileStore } from "../workspace/work-files.ts";
import { capabilityTextResult } from "./contracts.ts";
import type { CapabilityInputs } from "./registry.ts";
import { validateReadOnlySql } from "./sql.ts";

const limits = issuePilotConfig.limits.capability;

/** One query's own connection: the session is read-only and time-bounded before the statement runs. */
export interface DatabaseConnection {
  /** Streams one statement. Columns arrive once, before or without rows; a throwing callback ends the query. */
  stream(sql: string, onColumns: (columns: string[]) => void, onRow: (row: unknown[]) => void): Promise<void>;
  /** Ends the session politely after a completed statement; failures are ignored because the result is already known. */
  close(): void;
  /** Closes the socket at once; the server-side statement timeout bounds work it was still doing. */
  destroy(): void;
}
export type ConnectDatabase = (target: DatabaseTarget, budget: { connectMs: number; statementMs: number }) => Promise<DatabaseConnection>;

/** A database answer the model can act on; the server message names its own SQL problem and never carries credentials. */
export class DatabaseQueryError extends Error {
  readonly sqlState: string | undefined;
  readonly serverMessage: string | undefined;
  constructor(code: string, details: { sqlState?: string; serverMessage?: string } = {}, options?: ErrorOptions) {
    super(code, options);
    this.sqlState = details.sqlState;
    this.serverMessage = details.serverMessage?.slice(0, limits.database.messageChars);
  }
  toJSON() {
    return { error: this.message, ...(this.sqlState ? { sqlState: this.sqlState } : {}), ...(this.serverMessage ? { message: this.serverMessage } : {}) };
  }
}

function settleOnce<T>(executor: (resolve: (value: T) => void, reject: (error: unknown) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    executor(
      (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

async function connectMysql(target: DatabaseTarget, { connectMs, statementMs }: { connectMs: number; statementMs: number }): Promise<DatabaseConnection> {
  const connection = mysql.createConnection({
    host: target.host,
    port: target.port,
    user: target.username,
    password: target.password,
    database: target.database,
    connectTimeout: connectMs,
    charset: "utf8mb4",
    multipleStatements: false,
    // Values stay as the server wrote them: no time zone shifts and no precision loss.
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  // A fatal socket error after a query settles must not become an unhandled 'error' event.
  connection.on("error", () => undefined);
  const run = (sql: string) => settleOnce<void>((resolve, reject) => connection.query(sql, (error) => (error ? reject(error) : resolve())));
  try {
    await settleOnce<void>((resolve, reject) => connection.connect((error) => (error ? reject(error) : resolve())));
    await run("SET SESSION TRANSACTION READ ONLY");
    // MySQL bounds SELECT in milliseconds; MariaDB bounds every statement in seconds.
    await run(target.type === "mariadb" ? `SET SESSION max_statement_time = ${statementMs / 1000}` : `SET SESSION max_execution_time = ${statementMs}`);
  } catch (error) {
    connection.destroy();
    throw error;
  }
  return {
    stream: (sql, onColumns, onRow) =>
      settleOnce<void>((resolve, reject) => {
        const query = connection.query({ sql, rowsAsArray: true });
        query.on("fields", (fields: Array<{ name: string }>) => {
          try {
            onColumns(fields.map((field) => field.name));
          } catch (error) {
            connection.destroy();
            reject(error);
          }
        });
        query.on("result", (row: unknown) => {
          try {
            if (Array.isArray(row)) onRow(row);
          } catch (error) {
            connection.destroy();
            reject(error);
          }
        });
        query.on("error", reject);
        query.on("end", () => resolve());
      }),
    close: () => connection.end(() => undefined),
    destroy: () => connection.destroy(),
  };
}

// Dates, times and bytea stay as PostgreSQL's text form instead of shifting into JavaScript Dates or Buffers.
const postgresTextTypes = new Set([17, 1082, 1083, 1114, 1184, 1266]);
const postgresTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => (postgresTextTypes.has(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format))) as typeof pg.types.getTypeParser,
};

async function connectPostgres(target: DatabaseTarget, { connectMs, statementMs }: { connectMs: number; statementMs: number }): Promise<DatabaseConnection> {
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    user: target.username,
    password: target.password,
    database: target.database,
    connectionTimeoutMillis: connectMs,
    application_name: "issue-pilot",
    types: postgresTypes,
  });
  client.on("error", () => undefined);
  // pg has no public socket destroy; end() terminates the session and closes the socket without waiting for a running statement.
  const destroy = () => void client.end().catch(() => undefined);
  try {
    await client.connect();
    // Session settings rather than startup options, which connection poolers commonly refuse.
    await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    await client.query(`SET statement_timeout = ${statementMs}`);
  } catch (error) {
    destroy();
    throw error;
  }
  return {
    stream: (sql, onColumns, onRow) =>
      settleOnce<void>((resolve, reject) => {
        let described = false;
        const describe = (result: { fields?: Array<{ name: string }> } | undefined) => {
          if (described) return;
          described = true;
          onColumns((result?.fields ?? []).map((field) => field.name));
        };
        // A row listener before execution keeps pg from accumulating rows in memory.
        const config: pg.QueryArrayConfig = { text: sql, rowMode: "array" };
        const query = client.query(new pg.Query(config));
        query.on("row", (row: unknown[], result?: { fields?: Array<{ name: string }> }) => {
          try {
            describe(result);
            onRow(row);
          } catch (error) {
            destroy();
            reject(error);
          }
        });
        query.on("error", reject);
        query.on("end", (result?: { fields?: Array<{ name: string }> }) => {
          try {
            describe(result);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      }),
    close: destroy,
    destroy,
  };
}

export const connectDatabase: ConnectDatabase = (target, budget) => {
  // Stored targets were checked on write; the host check repeats here because rows are read without reparsing.
  if (isHostControlTarget(target.host)) return Promise.reject(new DatabaseQueryError("database_target_not_allowed"));
  const connectors: Record<DatabaseEngine, ConnectDatabase> = { mysql: connectMysql, mariadb: connectMysql, postgres: connectPostgres };
  const connect = connectors[target.type];
  if (!connect) return Promise.reject(new DatabaseQueryError("database_type_not_supported"));
  return connect(target, budget);
};

let runningQueries = 0;
const slotWaiters: Array<() => void> = [];
/** Codemode batches may issue many queries at once; each holds a connection, so the process runs a few at a time. */
async function withQuerySlot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (runningQueries >= limits.database.concurrentQueries)
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = slotWaiters.indexOf(wake);
        if (index >= 0) slotWaiters.splice(index, 1);
        reject(signal.reason);
      };
      slotWaiters.push(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  else runningQueries += 1;
  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const next = slotWaiters.shift();
    if (next) next();
    else runningQueries -= 1;
  }
}

/** JSON-safe cell values: drivers already return dates and large numbers as text; binary becomes hex. */
function cell(value: unknown): unknown {
  if (value === undefined) return null;
  if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
}
function csvField(value: unknown): string {
  if (value === null) return "";
  const text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
const csvLine = (values: readonly unknown[]) => `${values.map(csvField).join(",")}\r\n`;

const driverCodes = new Map<string, string>([
  ["ER_ACCESS_DENIED_ERROR", "database_authentication_failed"],
  ["ER_DBACCESS_DENIED_ERROR", "database_authentication_failed"],
  ["28P01", "database_authentication_failed"],
  ["28000", "database_authentication_failed"],
  ["ER_BAD_DB_ERROR", "database_not_found"],
  ["3D000", "database_not_found"],
  ["ER_QUERY_TIMEOUT", "database_query_timeout"],
  ["ER_STATEMENT_TIMEOUT", "database_query_timeout"],
  ["57014", "database_query_timeout"],
  ["ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION", "database_query_must_be_read_only"],
  ["25006", "database_query_must_be_read_only"],
]);
const networkCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "PROTOCOL_CONNECTION_LOST"]);

/** Driver failures become stable codes; SQL errors keep the server's own message so the model can correct the statement. */
function databaseFailure(error: unknown, timedOut: boolean): Error {
  if (error instanceof DatabaseQueryError) return error;
  const value = (error && typeof error === "object" ? error : {}) as { code?: unknown; sqlState?: unknown; severity?: unknown; message?: unknown };
  const code = typeof value.code === "string" ? value.code : undefined;
  const mapped = code ? driverCodes.get(code) : undefined;
  if (mapped) return new DatabaseQueryError(mapped, {}, { cause: error });
  if (timedOut) return new DatabaseQueryError("database_query_timeout", {}, { cause: error });
  if (code && networkCodes.has(code)) return new DatabaseQueryError("database_connection_failed", {}, { cause: error });
  // mysql2 reports a server error with its SQLSTATE; pg reports the SQLSTATE as code together with a severity.
  const sqlState = typeof value.sqlState === "string" ? value.sqlState : code && typeof value.severity === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  if (sqlState && typeof value.message === "string") return new DatabaseQueryError("database_query_failed", { sqlState, serverMessage: value.message }, { cause: error });
  return new DatabaseQueryError("database_connection_failed", {}, { cause: error });
}

/** One read-only statement on a configured target; rows return inline within budget or stream into an Issue work file. */
export async function queryDatabase(
  input: CapabilityInputs["database"],
  targets: readonly DatabaseTarget[],
  signal?: AbortSignal,
  workFiles?: IssueWorkFileStore,
  connect: ConnectDatabase = connectDatabase,
) {
  const target = targets.find((candidate) => candidate.database === input.database);
  if (!target) throw new DatabaseQueryError("database_not_authorized");
  const sql = validateReadOnlySql(input.sql, limits.database.sqlChars);
  const format = input.export ? /\.(csv|json)$/i.exec(input.export.fileName)?.[1]?.toLowerCase() : undefined;
  if (input.export) {
    if (!workFiles) throw new Error("issue_work_files_not_available");
    workFileName(input.export.fileName);
    if (!format) throw new DatabaseQueryError("database_export_csv_or_json_required");
  }
  const { capabilityConnectionMs: connectMs, databaseExecutionMs: statementMs } = applicationParameters();
  const deadline = AbortSignal.timeout(connectMs + statementMs);
  const active = AbortSignal.any([deadline, ...(signal ? [signal] : [])]);
  const summary = { database: target.database, engine: target.type };
  try {
    return await withQuerySlot(active, async () => {
      const connection = await connect(target, { connectMs, statementMs });
      const abort = () => connection.destroy();
      active.addEventListener("abort", abort, { once: true });
      let completed = false;
      try {
        active.throwIfAborted();
        if (input.export) {
          const exported = await workFiles!.generate(
            input.export.fileName,
            async (append) => {
              let columns: string[] = [];
              let rowCount = 0;
              let bytes = 0;
              let pending: string[] = [];
              let pendingBytes = 0;
              let writing = Promise.resolve();
              const push = (text: string) => {
                bytes += Buffer.byteLength(text);
                if (bytes > limits.database.exportBytes) throw new DatabaseQueryError("database_export_too_large_narrow_query");
                pending.push(text);
                pendingBytes += text.length;
                if (pendingBytes >= 256 * 1024) flush();
              };
              const flush = () => {
                const chunk = pending.join("");
                pending = [];
                pendingBytes = 0;
                if (chunk) writing = writing.then(() => append(chunk));
              };
              await connection.stream(
                sql,
                (names) => {
                  columns = names;
                  push(format === "csv" ? csvLine(names) : `{"columns":${JSON.stringify(names)},"rows":[`);
                },
                (row) => {
                  const values = row.map(cell);
                  push(format === "csv" ? csvLine(values) : `${rowCount ? "," : ""}\n${JSON.stringify(values)}`);
                  rowCount += 1;
                },
              );
              if (format === "json") push("\n]}\n");
              flush();
              await writing;
              active.throwIfAborted();
              return { columns, rowCount };
            },
            active,
          );
          completed = true;
          return capabilityTextResult(
            JSON.stringify({
              ...summary,
              columns: exported.result.columns,
              rowCount: exported.result.rowCount,
              export: { fileName: exported.fileName, size: exported.size, format, downloadPath: workFiles!.downloadPath(exported.fileName) },
            }),
            { provider: "database", ...summary, fileName: exported.fileName },
          );
        }
        let columns: string[] = [];
        const rows: unknown[][] = [];
        // The envelope around rows is small; bound the rows themselves by the inline budget while they arrive.
        let bytes = 0;
        await connection.stream(
          sql,
          (names) => {
            columns = names;
            bytes += Buffer.byteLength(JSON.stringify(names));
          },
          (row) => {
            const values = row.map(cell);
            bytes += Buffer.byteLength(JSON.stringify(values)) + 1;
            if (bytes > limits.inlineResultBytes) throw new DatabaseQueryError("database_result_too_large_use_export");
            rows.push(values);
          },
        );
        active.throwIfAborted();
        const text = JSON.stringify({ ...summary, columns, rows, rowCount: rows.length });
        if (Buffer.byteLength(text) > limits.inlineResultBytes) throw new DatabaseQueryError("database_result_too_large_use_export");
        completed = true;
        return capabilityTextResult(text, { provider: "database", ...summary });
      } finally {
        active.removeEventListener("abort", abort);
        if (completed) connection.close();
        else connection.destroy();
      }
    });
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw databaseFailure(error, deadline.aborted);
  }
}
