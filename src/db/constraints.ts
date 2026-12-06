import { errorChain, sqliteConstraintCode } from "../diagnostics.ts";
import { DomainError } from "../domain/errors.ts";

/** Codes raised by schema triggers that describe a client-correctable conflict; other trigger codes stay internal. */
const CONFLICT_TRIGGER_CODES: ReadonlySet<string> = new Set([
  "issue_deployment_required",
  "deployment_is_used_by_issues",
  "issue_resolution_state_invalid",
  "version_parent_unavailable",
  "version_has_unresolved_children",
  "version_parent_resolved",
]);

/**
 * The single translation of SQLite constraint failures into conflict DomainErrors. It reads the driver's
 * structured constraint code; only trigger failures read the trigger's exact RAISE message.
 * Drizzle query wrappers are skipped because their message embeds SQL parameters.
 */
export function constraintFailure(error: unknown): DomainError | undefined {
  const chain = errorChain(error);
  // A second failure means cleanup/rollback did not settle normally. Its owner must declare the
  // outcome; finding a constraint in the primary failure cannot make the whole operation retryable.
  if (chain.some((candidate) => candidate instanceof AggregateError || candidate instanceof SuppressedError)) return undefined;
  for (const candidate of chain) {
    const code = sqliteConstraintCode(candidate);
    if (!code) continue;
    if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") return new DomainError("conflict", "conflict", { cause: error });
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") return new DomainError("resource_in_use", "conflict", { cause: error });
    if (code === "SQLITE_CONSTRAINT_TRIGGER" && candidate instanceof Error && CONFLICT_TRIGGER_CODES.has(candidate.message)) return new DomainError(candidate.message, "conflict", { cause: error });
  }
  return undefined;
}
