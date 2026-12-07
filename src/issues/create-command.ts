import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AgentController } from "../agent/contracts.ts";
import type { DatabaseConnection, DatabaseReader } from "../db/client.ts";
import { dingtalkIssueImports, environments, issues, serviceDeployments, services } from "../db/schema.ts";
import { credentialOwnerSubject, issueScopeForWorkMode, ISSUE_WORK_MODES, requiresDeveloperOwner, type IssueWorkMode } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { choice, text } from "../domain/input.ts";
import { IssueCreatedError } from "./creation-receipt.ts";
import { createIssueRecord, type DingtalkImportClaim } from "./create.ts";
import { assertRelationSets, parseDependencyIssueKeys, parseIssueMetadataInput, parseRelatedIssueKeys, requireDevelopmentOwner, validateRelatedIssues } from "./form-input.ts";
import { parseVersionInput, validateDependencies } from "./version.ts";
import { removePendingAttachments, type PendingAttachment } from "../workspace/attachments.ts";

export async function resolveCreationScope(db: DatabaseReader, workMode: IssueWorkMode, serviceKey: string) {
  const scope = issueScopeForWorkMode(workMode);
  const [environment] = await db.select().from(environments).where(eq(environments.kind, scope.environmentKind)).limit(1);
  if (!environment) throw new DomainError("invalid_work_mode", "bad_request");
  const [service] = await db
    .select({ id: services.id })
    .from(services)
    .innerJoin(serviceDeployments, and(eq(serviceDeployments.serviceId, services.id), eq(serviceDeployments.environmentId, environment.id)))
    .where(eq(services.key, serviceKey))
    .limit(1);
  if (!service) throw new DomainError("invalid_service_for_work_mode", "bad_request");
  return { type: scope.issueType, environment, serviceId: service.id };
}

export async function createIssue(
  context: { database: DatabaseConnection; engine: AgentController; stateRoot: string; runScopeExclusive<T>(operation: () => Promise<T>): Promise<T> },
  input: Record<string, unknown>,
  options: {
    authorize: (mode: IssueWorkMode) => Promise<string>;
    attachments: PendingAttachment[];
    onCleanupError: (error: unknown) => void;
    dingtalk?: DingtalkImportClaim;
    startAgent?: boolean;
    signal?: AbortSignal;
    now?: () => Date;
  },
) {
  const db = context.database.db;
  const failures: unknown[] = [];
  try {
    const mode = choice(input.workMode, "work_mode", ISSUE_WORK_MODES);
    // A version's main Issue only analyses production, but creating a version needs the developer role. A falsy
    // versionName that is not absent never creates a version: parseVersionInput refuses it.
    const authorizedMode: IssueWorkMode = input.versionName ? "development_feature" : mode;
    const reporterSubject = await options.authorize(authorizedMode);
    return await context.runScopeExclusive(async () => {
      await options.authorize(authorizedMode);
      options.signal?.throwIfAborted();
      const source = options.dingtalk;
      if (source) {
        const [existing] = await db
          .select({ issue: issues })
          .from(dingtalkIssueImports)
          .innerJoin(issues, eq(issues.id, dingtalkIssueImports.issueId))
          .where(and(eq(dingtalkIssueImports.baseId, source.baseId), eq(dingtalkIssueImports.tableId, source.tableId), eq(dingtalkIssueImports.recordId, source.recordId)))
          .limit(1);
        if (existing) return { created: false, issue: existing.issue };
      }
      if (Object.hasOwn(input, "environmentKey") || Object.hasOwn(input, "type")) throw new DomainError("issue_create_scope_contract_invalid", "bad_request");
      const metadata = await parseIssueMetadataInput(db, input);
      const { environment, type, serviceId } = await resolveCreationScope(db, mode, text(input.serviceKey, "service_key", 100));
      if (requiresDeveloperOwner(environment.kind)) await requireDevelopmentOwner(db, credentialOwnerSubject({ assigneeSubject: metadata.assigneeSubject, reporterSubject }));
      const version = parseVersionInput(db, input, mode);
      const relatedKeys = parseRelatedIssueKeys(input);
      const dependencyKeys = parseDependencyIssueKeys(input);
      assertRelationSets(relatedKeys, dependencyKeys);
      const relatedIssueIds = (await validateRelatedIssues(db, relatedKeys)).map(({ id }) => id);
      const dependencyIssueIds = (await validateRelatedIssues(db, dependencyKeys)).map(({ id }) => id);
      const issueId = randomUUID();
      validateDependencies(db, { id: issueId, parentIssueId: version.parentIssueId }, dependencyIssueIds);
      return context.engine.runExclusive([issueId, ...relatedIssueIds, ...dependencyIssueIds], async (reservation) => {
        options.signal?.throwIfAborted();
        const issue = await createIssueRecord({
          database: db,
          stateRoot: context.stateRoot,
          issueId,
          reporterSubject,
          relatedIssueIds,
          dependencyIssueIds,
          attachments: options.attachments,
          values: { ...metadata, environmentId: environment.id, type, serviceId, ...version },
          now: options.now?.() ?? new Date(),
          ...(source ? { dingtalk: source } : {}),
        });
        // Once the record returns, neither scheduling nor assembling a response can undo creation. A version number
        // is not a task: its main Issue waits for the user's first message.
        try {
          if (options.startAgent !== false && !version.versionName) reservation.enqueue(issue.id);
        } catch (cause) {
          throw new IssueCreatedError("issue_created_enqueue_unconfirmed", issue.key, { cause });
        }
        return { created: true, issue };
      });
    });
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    if (failures.length) await removePendingAttachments(options.attachments, failures);
    else await removePendingAttachments(options.attachments).catch(options.onCleanupError);
  }
}
