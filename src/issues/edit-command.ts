import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AgentReservation } from "../agent/contracts.ts";
import type { AgentEventBus } from "../agent/events.ts";
import { issueMetadataUpdatePrompt } from "../agent/prompts.ts";
import { issueSessionHistory, resetIssueSession } from "../agent/session-reset.ts";
import type { Database } from "../db/client.ts";
import { environments, issueAttachments, issueCcRecipients, type issues, issueWorkspaces, services, type subjects } from "../db/schema.ts";
import { canWriteIssueCode, credentialOwnerSubject, relatedIssueUpdateRefusal, requiresDeveloperOwner } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { strings } from "../domain/input.ts";
import { OperationError } from "../operation-error.ts";
import { type PendingAttachment, resolveSecureAttachmentFile, serializeAttachment } from "../workspace/attachments.ts";
import { issueRoot } from "../workspace/state.ts";
import { updateIssueRecord } from "./edit.ts";
import { assertRelationSets, parseDependencyIssueKeys, parseIssueMetadataInput, parseRelatedIssueKeys, requireDevelopmentOwner, validateRelatedIssues } from "./form-input.ts";
import { currentRelations, relationToken, writeIssueRelations, type IssueRelation } from "./relations.ts";
import { validateDependencies } from "./version.ts";

type Issue = typeof issues.$inferSelect;

/** Version only the edited state; Agent progress must not invalidate a draft. Relations enter as relationToken values. */
export function issueEditVersion(issue: Issue, attachments: readonly { id: string }[], ccSubjects: readonly string[], relationTokens: readonly string[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        issue.id,
        issue.title,
        issue.description,
        issue.priority,
        issue.assigneeSubject,
        issue.serviceId,
        issue.environmentId,
        issue.type,
        attachments.map(({ id }) => id).sort(),
        [...ccSubjects].sort(),
        [...relationTokens].sort(),
      ]),
    )
    .digest("hex");
}

/** Reset replaces the bound file. Appending a message changes neither this token nor the metadata version. */
export function sessionBindingVersion(issueId: string, file: string): string {
  return createHash("sha256")
    .update(JSON.stringify([issueId, file]))
    .digest("hex");
}

function version(value: unknown, code: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new DomainError(code, "bad_request");
  return value;
}

export function parseIssueEdit(input: Record<string, unknown>) {
  const expectedEditVersion = version(input.expectedEditVersion, "invalid_issue_edit_version");
  if (input.resetSession !== undefined && typeof input.resetSession !== "boolean") throw new DomainError("invalid_reset_session", "bad_request");
  const expectedResetVersion = input.resetSession === true ? version(input.expectedResetVersion, "invalid_reset_version") : undefined;
  const removedIds = new Set(strings(input.removedAttachmentIds ?? [], "attachment_ids"));
  if (["serviceKey", "environmentKey", "type", "workMode"].some((field) => Object.hasOwn(input, field))) throw new DomainError("issue_scope_update_not_allowed", "bad_request");
  // Unlike the other complete-form fields, an omitted relation set is kept, so a caller editing only
  // metadata cannot detach relations by accident; [] clears it.
  const relatedIssueKeys = Object.hasOwn(input, "relatedIssueKeys") ? parseRelatedIssueKeys(input) : undefined;
  const dependencyIssueKeys = Object.hasOwn(input, "dependencyIssueKeys") ? parseDependencyIssueKeys(input) : undefined;
  return { input, expectedEditVersion, expectedResetVersion, removedIds, relatedIssueKeys, dependencyIssueKeys };
}

/**
 * Whether an edit changes the relation set (references and dependencies). A change reserves the old and new
 * related Issues too and follows the relation refusal rule; an unchanged set leaves related Issues out of the
 * edit entirely. An omitted kind keeps its current members.
 */
export function relationEdit(reader: Database, issue: Pick<Issue, "id">, edit: Pick<ReturnType<typeof parseIssueEdit>, "relatedIssueKeys" | "dependencyIssueKeys">) {
  const current = currentRelations(reader, issue.id);
  if (!edit.relatedIssueKeys && !edit.dependencyIssueKeys) return { current, requested: [], changed: false, onlyRemoves: true, dependenciesChanged: false };
  const keysOf = (kind: IssueRelation["kind"]) => current.filter((relation) => relation.kind === kind).map(({ key }) => key);
  const related = edit.relatedIssueKeys ?? keysOf("reference");
  const dependencies = edit.dependencyIssueKeys ?? keysOf("depends_on");
  assertRelationSets(related, dependencies);
  const requested = [...related.map((key) => ({ key, kind: "reference" as const })), ...dependencies.map((key) => ({ key, kind: "depends_on" as const }))];
  const token = ({ key, kind }: { key: string; kind: IssueRelation["kind"] }) => `${kind}:${key}`;
  const currentTokens = new Set(current.map(token));
  const requestedTokens = new Set(requested.map(token));
  const changed = currentTokens.size !== requestedTokens.size || requested.some((relation) => !currentTokens.has(token(relation)));
  const currentDependencies = keysOf("depends_on");
  const dependenciesChanged = currentDependencies.length !== dependencies.length || dependencies.some((key) => !currentDependencies.includes(key));
  // Only added references need the prepared runtime view rebuilt now. A dependency is a hint plus readable context
  // that the next preparation mounts, so a never-run child can be ordered before its first round.
  const onlyRemoves = requested.filter(({ kind }) => kind === "reference").every((relation) => currentTokens.has(token(relation)));
  return { current, requested, changed, onlyRemoves, dependenciesChanged };
}

/** The caller holds the scope and Issue reservation and has reauthorized the editor (developer for reset). */
export async function applyIssueEdit({
  database,
  stateRoot,
  reservation,
  events,
  issue,
  editor,
  edit,
  uploads,
  onFinalizeError,
}: {
  database: Database;
  stateRoot: string;
  reservation: AgentReservation;
  events: AgentEventBus;
  issue: Issue;
  editor: typeof subjects.$inferSelect;
  edit: ReturnType<typeof parseIssueEdit>;
  uploads: PendingAttachment[];
  onFinalizeError: (error: unknown) => void;
}): Promise<void> {
  const attachments = await database.select().from(issueAttachments).where(eq(issueAttachments.issueId, issue.id));
  const recipients = await database.select({ subject: issueCcRecipients.subject }).from(issueCcRecipients).where(eq(issueCcRecipients.issueId, issue.id));
  const relations = relationEdit(database, issue, edit);
  if (
    edit.expectedEditVersion !==
    issueEditVersion(
      issue,
      attachments,
      recipients.map(({ subject }) => subject),
      relations.current.map(relationToken),
    )
  )
    throw new DomainError("issue_edit_conflict", "conflict");
  let requestedRelations: IssueRelation[] = relations.current;
  if (relations.changed) {
    if (relations.requested.some(({ key }) => key === issue.key)) throw new DomainError("invalid_related_issues", "bad_request");
    // Detaching needs no rebuilt runtime view; additions still require one.
    const [workspace] = await database.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, issue.id)).limit(1);
    const refusal = relatedIssueUpdateRefusal({ status: issue.status, workspace }, { onlyRemoves: relations.onlyRemoves });
    if (refusal) throw new DomainError(refusal, "conflict");
    const rows = await validateRelatedIssues(
      database,
      relations.requested.map(({ key }) => key),
    );
    requestedRelations = rows.map(({ id }, index) => ({ id, kind: relations.requested[index]!.kind }));
    if (relations.dependenciesChanged)
      validateDependencies(
        database,
        issue,
        requestedRelations.filter(({ kind }) => kind === "depends_on").map(({ id }) => id),
      );
  }
  const saveRelations = (transaction: Parameters<Parameters<Database["transaction"]>[0]>[0]) => writeIssueRelations(transaction, issue.id, relations.current, requestedRelations);
  if (edit.expectedResetVersion && issue.status === "resolved") throw new DomainError("resolved_issue_cannot_reset_session", "conflict");
  const currentSession = edit.expectedResetVersion ? (await issueSessionHistory(database, stateRoot, issue))[0] : undefined;
  if (edit.expectedResetVersion) {
    if (!currentSession) throw new DomainError("agent_session_not_found", "conflict");
    if (sessionBindingVersion(issue.id, currentSession.file) !== edit.expectedResetVersion) throw new DomainError("agent_session_changed", "conflict");
  }
  const [[environment], [service], values] = await Promise.all([
    database.select({ key: environments.key, kind: environments.kind }).from(environments).where(eq(environments.id, issue.environmentId)).limit(1),
    database.select({ key: services.key, name: services.name }).from(services).where(eq(services.id, issue.serviceId)).limit(1),
    parseIssueMetadataInput(database, edit.input),
  ]);
  if (!environment || !service) throw new DomainError("issue_scope_not_found", "conflict");
  if (requiresDeveloperOwner(environment.kind)) await requireDevelopmentOwner(database, credentialOwnerSubject({ assigneeSubject: values.assigneeSubject, reporterSubject: issue.reporterSubject }));
  const removed = attachments.filter(({ id }) => edit.removedIds.has(id));
  if (removed.length !== edit.removedIds.size) throw new DomainError("attachment_not_found", "not_found");
  const root = issueRoot(stateRoot, issue.key);
  await Promise.all(removed.map(({ objectKey, size }) => resolveSecureAttachmentFile(root, objectKey, size)));
  await reservation.closeSession(issue.id);
  const created = await updateIssueRecord({
    database,
    stateRoot,
    issue,
    values,
    editorSubject: editor.subject,
    removedAttachments: removed,
    addedAttachments: uploads,
    persist: async (save) => {
      const saveAll = (transaction: Parameters<typeof save>[0]) => {
        save(transaction);
        saveRelations(transaction);
      };
      if (currentSession) await resetIssueSession(database, stateRoot, issue, editor.subject, currentSession.sessionId, saveAll);
      else database.transaction(saveAll);
    },
    onFinalizeError,
  });
  // Metadata, attachment rows and the optional session binding have committed. Never re-run the edit to notify observers or schedule work.
  if (currentSession) {
    try {
      events.publish({ id: randomUUID(), issueId: issue.id, createdAt: new Date().toISOString(), event: { type: "session_reset" } });
    } catch (cause) {
      throw new OperationError("issue_edit_reset_notification_failed", "committed", { cause });
    }
  } else if (issue.status !== "resolved" && canWriteIssueCode(editor, environment.kind)) {
    try {
      reservation.enqueue(
        issue.id,
        issueMetadataUpdatePrompt({
          issue: { ...issue, ...values },
          service,
          environmentKey: environment.key,
          attachments: [...attachments.filter(({ id }) => !edit.removedIds.has(id)).map(serializeAttachment), ...created],
          attachmentPath: root,
        }),
      );
    } catch (cause) {
      throw new OperationError("issue_edit_enqueue_unconfirmed", "committed", { cause });
    }
  }
}
