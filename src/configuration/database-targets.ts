import { isHostControlTarget } from "../agent/issue-sandbox.ts";
import { DATABASE_ENGINES, type DatabaseTarget } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { choice, record, text } from "../domain/input.ts";

/**
 * Targets identify a database by type, host, port, database and username. An omitted (empty) password keeps
 * the stored value for the same identity, so editing another field never sends the secret to the browser;
 * a changed identity requires the password again. The Agent selects a target by database name, so names are
 * unique within a deployment.
 */
export function parseDatabaseTargets(value: unknown, existing: readonly DatabaseTarget[] = []): DatabaseTarget[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DomainError("invalid_database_targets", "bad_request");
  const identity = (target: Pick<DatabaseTarget, "type" | "host" | "port" | "database" | "username">) => JSON.stringify([target.type, target.host, target.port, target.database, target.username]);
  const retained = new Map(existing.map((target) => [identity(target), target.password]));
  const names = new Set<string>();
  return value.map((raw) => {
    const input = record(raw);
    const type = choice(
      input.type,
      "database_type",
      DATABASE_ENGINES.map((engine) => engine.value),
    );
    const host = text(input.host, "database_host", 255);
    const port = input.port ?? DATABASE_ENGINES.find((engine) => engine.value === type)!.port;
    // The application connects from the host itself, so loopback and metadata addresses stay out of reach as in the Issue sandbox.
    if (/\s|[/\\\0@?#]/.test(host) || isHostControlTarget(host) || !Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) throw new DomainError("invalid_database_target", "bad_request");
    if (input.password !== undefined && (typeof input.password !== "string" || input.password.includes("\0"))) throw new DomainError("invalid_database_password", "bad_request");
    const username = text(input.username, "database_username", 255);
    const database = text(input.database, "database_name", 255);
    const target = { type, host, port: Number(port), username, database, password: "" };
    const password = typeof input.password === "string" && input.password.length ? input.password : retained.get(identity(target));
    if (!password) throw new DomainError("invalid_database_password", "bad_request");
    if (names.has(database)) throw new DomainError("duplicate_database_target", "bad_request");
    names.add(database);
    return { ...target, password };
  });
}
