import { DomainError } from "../domain/errors.ts";
import { OperationError } from "../operation-error.ts";
import { createIssue } from "../issues/create-command.ts";
import { IssueCreatedError } from "../issues/creation-receipt.ts";
import { applyIssueEdit, issueEditVersion, parseIssueEdit, relationEdit, sessionBindingVersion } from "../issues/edit-command.ts";
import { currentRelations, relationToken } from "../issues/relations.ts";
import { transitionIssue } from "../issues/status.ts";
import { approveVersionChild, loadVersionRows, pushVersionChild, readOpenVersionMerges, readVersionMerges, versionChildSubject } from "../issues/version.ts";
import { canApproveVersionChild, type IssueStatus } from "../domain/contracts.ts";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";

import { errorCode } from "../diagnostics.ts";
import { readSnapshot, type DatabaseReader } from "../db/client.ts";
import { agentSessions, issueAttachments, issueCcRecipients, issuePins, issueRelations, issueRepositories, issues, issueWorkspaces, subjects } from "../db/schema.ts";
import { issueRepositoryWorkspaceNames } from "../workspace/git.ts";
import { classifyRepositoryState, hasRepositoryView, issueRoot, pathExists } from "../workspace/state.ts";
import { type PendingAttachment, readMultipartAttachment, removePendingAttachments, serializeAttachment } from "../workspace/attachments.ts";
import { participatingServices } from "../workspace/issue-services.ts";
import { choice, record, text } from "../domain/input.ts";
import type { IssueDetail, IssueExecutionItem, VersionPushOutcome } from "./contracts.ts";
import { issueSummaryQuery, serializeIssueSummary, type IssueSummaryRow } from "./issue-summary.ts";
import {
  ensureCurrentSubject,
  authorizeWorkMode,
  requireAdmin,
  requireCurrentUser,
  requireDeveloper,
  requireDeveloperUser,
  requireIssue,
  runIssueExclusive,
  serializePerson,
  type ApiRouteContext,
} from "./route-context.ts";

const MANUAL_ISSUE_STATUSES = ["open", "resolved"] as const;

/** The content revision an approval or merge names: the one the user saw. */
function contentRevisionInput(body: unknown): number {
  const contentRevision = record(body).contentRevision;
  if (typeof contentRevision !== "number" || !Number.isSafeInteger(contentRevision) || contentRevision < 0) throw new DomainError("invalid_content_revision", "bad_request");
  return contentRevision;
}

/** Merging needs a child whose current content, the revision the user saw, is approved; reverting only a child. */
function assertVersionPushable(issue: { parentIssueId: string | null; contentRevision: number; approvedContentRevision: number | null }, contentRevision?: number): void {
  if (!issue.parentIssueId) throw new DomainError("version_merge_not_allowed", "conflict");
  if (contentRevision === undefined) return;
  if (issue.contentRevision !== contentRevision) throw new DomainError("issue_content_changed", "conflict");
  if (issue.approvedContentRevision !== issue.contentRevision) throw new DomainError("version_merge_requires_approval", "conflict");
}

async function readIssueInput(stateRoot: string, request: FastifyRequest): Promise<{ input: Record<string, unknown>; attachments: PendingAttachment[] }> {
  if (!request.isMultipart()) return { input: record(request.body), attachments: [] };
  const attachments: PendingAttachment[] = [];
  let issueField: unknown;
  try {
    for await (const part of request.parts()) {
      if (part.type === "file") attachments.push(await readMultipartAttachment(stateRoot, part));
      else if (part.fieldname === "issue") issueField = part.value;
    }
    return { input: record(JSON.parse(text(issueField, "issue", 100_000))), attachments };
  } catch (error) {
    const failure = error instanceof SyntaxError ? new DomainError("invalid_issue", "bad_request") : error;
    await removePendingAttachments(attachments, [failure]);
    throw failure;
  }
}

export function registerIssueRoutes(context: ApiRouteContext, now: () => Date = () => new Date()) {
  const { app, database, engine, stateRoot, workspaces, scopeTransitions, runScopeExclusive, events } = context;

  app.delete<{ Params: { key: string } }>("/api/issues/:key", async (request, reply) => {
    await requireAdmin(database, request);
    const issue = requireIssue(database, request.params.key);
    await runScopeExclusive(async () => {
      await workspaces.deleteIssue(issue.id, async () => {
        await requireAdmin(database, request);
        requireIssue(database, issue.key);
      });
    });
    return reply.code(204).send();
  });
  const serializeIssueSummaryRow = (row: IssueSummaryRow): IssueExecutionItem => serializeIssueSummary(row, engine.getRunState(row.issue.id));
  const readIssueSummary = (issueId: string, reader?: DatabaseReader) => {
    const row = issueSummaryQuery(reader ?? database.db)
      .where(eq(issues.id, issueId))
      .get();
    if (!row) throw new DomainError("issue_not_found", "not_found");
    return serializeIssueSummaryRow(row);
  };
  app.get("/api/issues", async () => {
    // A single SQLite snapshot for the list, without large description columns.
    const rows = await issueSummaryQuery(database.db).orderBy(desc(issues.createdAt), desc(issues.key));
    return rows.map(serializeIssueSummaryRow);
  });

  app.get("/api/issue-pins", async (request, _reply) => {
    const subject = await ensureCurrentSubject(database, request);
    const pinned = await database.db
      .select({ key: issues.key })
      .from(issuePins)
      .innerJoin(issues, eq(issues.id, issuePins.issueId))
      .where(and(eq(issuePins.subject, subject), eq(issues.assigneeSubject, subject)))
      .orderBy(desc(issues.createdAt), desc(issues.key));
    return pinned.map(({ key }) => key);
  });

  app.put<{ Params: { key: string } }>("/api/issues/:key/pin", async (request, reply) => {
    const [issue, subject] = await Promise.all([requireIssue(database, request.params.key), ensureCurrentSubject(database, request)]);
    if (issue.assigneeSubject !== subject) throw new DomainError("issue_not_assigned_to_current_user", "conflict");
    await database.db.insert(issuePins).values({ subject, issueId: issue.id }).onConflictDoNothing();
    return reply.code(204).send();
  });

  app.delete<{ Params: { key: string } }>("/api/issues/:key/pin", async (request, reply) => {
    const [issue, subject] = await Promise.all([requireIssue(database, request.params.key), ensureCurrentSubject(database, request)]);
    await database.db.delete(issuePins).where(and(eq(issuePins.subject, subject), eq(issuePins.issueId, issue.id)));
    return reply.code(204).send();
  });

  // Staging files are temporary. After a committed operation, a failed cleanup is logged so the client
  // does not retry (and duplicate) work that already succeeded; on failure it joins the primary error.
  const removeStagedAttachments = async (request: FastifyRequest, pending: PendingAttachment[], failures: unknown[]): Promise<void> => {
    if (failures.length) return removePendingAttachments(pending, failures);
    await removePendingAttachments(pending).catch((error: unknown) => request.log.error({ code: errorCode(error) }, "attachment_staging_cleanup_failed"));
  };
  app.post("/api/issues", async (request, reply) => {
    await ensureCurrentSubject(database, request);
    const { input, attachments } = await readIssueInput(stateRoot, request);
    const { issue } = await createIssue(context, input, {
      authorize: (mode) => authorizeWorkMode(database, request, mode),
      attachments,
      now,
      onCleanupError: (error) => request.log.error({ code: errorCode(error) }, "attachment_staging_cleanup_failed"),
    });
    let summary: IssueExecutionItem;
    try {
      summary = readIssueSummary(issue.id);
    } catch (cause) {
      throw new IssueCreatedError("issue_created_summary_unavailable", issue.key, { cause });
    }
    return reply.code(201).send(summary);
  });

  const requestedRelationIds = (keys: string[]) =>
    keys.length
      ? database.db
          .select({ id: issues.id })
          .from(issues)
          .where(inArray(issues.key, keys))
          .all()
          .map(({ id }) => id)
      : [];
  app.patch<{ Params: { key: string } }>("/api/issues/:key", async (request) => {
    await ensureCurrentSubject(database, request);
    const issue = requireIssue(database, request.params.key);
    const { input, attachments: pendingAttachments } = await readIssueInput(stateRoot, request);
    const failures: unknown[] = [];
    try {
      const edit = parseIssueEdit(input);
      if (edit.expectedResetVersion) await requireDeveloper(database, request);
      return await runScopeExclusive(() => {
        // Relation changes are serialized by the scope queue, so this read decides the reservation.
        const relations = relationEdit(database.db, issue, edit);
        const reserved = relations.changed ? [issue.id, ...relations.current.map(({ id }) => id), ...requestedRelationIds(relations.requested.map(({ key }) => key))] : [issue.id];
        return runIssueExclusive(engine, reserved, async (reservation) => {
          const editor = edit.expectedResetVersion ? await requireDeveloperUser(database, request) : await requireCurrentUser(database, request);
          const currentIssue = requireIssue(database, issue.key);
          await applyIssueEdit({
            database: database.db,
            stateRoot,
            reservation,
            events,
            issue: currentIssue,
            editor,
            edit,
            uploads: pendingAttachments,
            onFinalizeError: (error) => request.log.error({ issueKey: issue.key, code: errorCode(error) }, "attachment_finalize_failed"),
          });
          try {
            return readIssueSummary(issue.id);
          } catch (cause) {
            throw new OperationError("issue_edit_summary_unavailable", "committed", { cause });
          }
        });
      });
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      await removeStagedAttachments(request, pendingAttachments, failures);
    }
  });

  app.patch<{ Params: { key: string } }>("/api/issues/:key/status", async (request) => {
    await ensureCurrentSubject(database, request);
    const issue = requireIssue(database, request.params.key);
    const targetStatus = choice(record(request.body).status, "status", MANUAL_ISSUE_STATUSES);
    if (targetStatus === "open") {
      const reopened = await workspaces.reopenIssue(issue.id, () => ensureCurrentSubject(database, request));
      return readIssueSummary(reopened.id);
    }
    return runIssueExclusive(engine, [issue.id], async (reservation) => {
      await ensureCurrentSubject(database, request);
      const currentIssue = requireIssue(database, issue.key);
      // Completing a version needs no Agent conclusion: its main Issue may never have run a round.
      const from: IssueStatus[] = currentIssue.versionName ? ["open", "pending"] : ["pending"];
      if (!from.includes(currentIssue.status)) throw new DomainError("invalid_issue_status_transition", "conflict");
      await reservation.closeSession(issue.id);
      const updatedIssue = transitionIssue(database.db, issue.id, { from, to: "resolved", resolvedAt: new Date() });
      if (!updatedIssue) throw new DomainError("invalid_issue_status_transition", "conflict");
      return readIssueSummary(updatedIssue.id);
    });
  });

  // Approval names the content revision the approver saw; it changes no session state and enqueues nothing.
  app.post<{ Params: { key: string } }>("/api/issues/:key/approval", async (request) => {
    const user = await requireCurrentUser(database, request);
    if (!canApproveVersionChild(user.role)) throw new DomainError("version_approval_role_required", "forbidden");
    const contentRevision = contentRevisionInput(request.body);
    const issue = requireIssue(database, request.params.key);
    approveVersionChild(database.db, issue.id, user.subject, contentRevision);
    return readIssueSummary(issue.id);
  });

  // A developer merges an approved child into its version branch, or reverts its merges, under the child's
  // reservation; the push uses the child's credential owner's SSH key, never the actor's or a shared one.
  for (const operation of ["merge", "revert"] as const)
    app.post<{ Params: { key: string } }>(`/api/issues/:key/version-${operation}`, async (request, reply) => {
      await requireDeveloperUser(database, request);
      const contentRevision = operation === "merge" ? contentRevisionInput(request.body) : undefined;
      const issue = requireIssue(database, request.params.key);
      assertVersionPushable(issue, contentRevision);
      const outcome = await runIssueExclusive(engine, [issue.id], async () => {
        await requireDeveloperUser(database, request);
        assertVersionPushable(requireIssue(database, issue.key), contentRevision);
        return pushVersionChild(database.db, stateRoot, issue.id, operation, (error) => request.log.error({ issueKey: issue.key, code: errorCode(error) }, "version_push_failed"));
      });
      if ("conflicts" in outcome) return reply.code(409).send({ error: "version_merge_conflict", repositories: outcome.conflicts });
      return outcome satisfies VersionPushOutcome;
    });

  // The version tree's child states; like the summaries it carries no per-identity data.
  app.get("/api/version-merges", async () => readOpenVersionMerges(database.db, stateRoot));

  app.get<{ Params: { key: string } }>("/api/issues/:key", async (request, _reply) => {
    const {
      issue,
      summary,
      repositoryRows,
      attachmentRows,
      workspaceRows,
      ccRows,
      sessionRows,
      reporterRows,
      relatedIssueRows,
      relationTokens,
      scopeHistory,
      collaboratingServices,
      versionRows,
      versionChild,
    } = readSnapshot(database.db, (reader) => {
      const issue = requireIssue({ db: reader }, request.params.key);
      const summary = readIssueSummary(issue.id, reader);
      const repositoryRows = reader.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue.id)).all();
      const attachmentRows = reader.select().from(issueAttachments).where(eq(issueAttachments.issueId, issue.id)).all();
      const workspaceRows = reader.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, issue.id)).all();
      const ccRows = reader
        .select({ person: subjects })
        .from(issueCcRecipients)
        .innerJoin(subjects, eq(issueCcRecipients.subject, subjects.subject))
        .where(eq(issueCcRecipients.issueId, issue.id))
        .all();
      const sessionRows = reader.select().from(agentSessions).where(eq(agentSessions.issueId, issue.id)).all();
      const reporterRows = reader.select().from(subjects).where(eq(subjects.subject, issue.reporterSubject)).all();
      // Dependencies reach the Web through the summaries; the detail lists references only.
      const relatedIssueRows = issueSummaryQuery(reader)
        .innerJoin(issueRelations, eq(issueRelations.relatedIssueId, issues.id))
        .where(and(eq(issueRelations.issueId, issue.id), eq(issueRelations.kind, "reference")))
        .orderBy(asc(issueRelations.createdAt), asc(issueRelations.relatedIssueId))
        .all();
      const relationTokens = currentRelations(reader, issue.id).map(relationToken);
      const scopeHistory = scopeTransitions.history(issue.id, reader);
      const collaboratingServices = participatingServices(reader, issue);
      const versionId = issue.versionName ? issue.id : issue.parentIssueId;
      const versionRows = versionId ? loadVersionRows(reader, versionId) : undefined;
      const versionChild = issue.parentIssueId ? versionChildSubject(reader, issue) : undefined;
      return {
        issue,
        summary,
        repositoryRows,
        attachmentRows,
        workspaceRows,
        ccRows,
        sessionRows,
        reporterRows,
        relatedIssueRows,
        relationTokens,
        scopeHistory,
        collaboratingServices,
        versionRows,
        versionChild,
      };
    });
    const workspace = workspaceRows[0];
    // Every Issue owns exactly one Workspace. A missing row is storage damage, not a fresh workspace:
    // reporting it as not_created would offer a retry that can only fail with the same code.
    if (!workspace) throw new Error(`issue_workspace_missing:${issue.key}`);
    const sessionBinding = sessionRows[0];
    const reporter = reporterRows[0];
    const workspaceStatus = workspace.status;
    const sessionReady = sessionBinding ? await pathExists(sessionBinding.sessionFile) : false;
    const repositoryState = classifyRepositoryState(repositoryRows);
    let repositoryNames = new Map<string, string>();
    if (repositoryState !== "invalid") repositoryNames = issueRepositoryWorkspaceNames(repositoryRows);
    const sourceAvailable = Boolean(repositoryState !== "invalid" && hasRepositoryView(repositoryState, workspace) && (await pathExists(issueRoot(stateRoot, issue.key))));
    const detail: IssueDetail = {
      ...summary,
      ...(sessionBinding ? { resetVersion: sessionBindingVersion(issue.id, sessionBinding.sessionFile) } : {}),
      editVersion: issueEditVersion(
        issue,
        attachmentRows,
        ccRows.map(({ person }) => person.subject),
        relationTokens,
      ),
      description: issue.description,
      repositories: repositoryRows.map((repository) => ({
        name: repositoryNames.get(repository.url) ?? "",
        url: repository.url,
        baseBranch: repository.baseBranch,
        workingBranch: repository.workingBranch,
      })),
      workingDirectory: issueRoot(stateRoot, issue.key),
      attachments: attachmentRows.map(serializeAttachment),
      collaboratingServices,
      relatedIssues: relatedIssueRows.map(serializeIssueSummaryRow),
      scopeTransitions: scopeHistory,
      workspace: {
        status: workspaceStatus,
        sourceAvailable,
        runtimeReady: workspace.runtimeReady,
        lastError: workspace.lastError,
        retryable:
          issue.status !== "resolved" && !summary.agentRunning && (workspaceStatus !== "ready" || !workspace.runtimeReady || (!sessionReady && ["open", "in_progress"].includes(issue.status))),
      },
      reporter: reporter ? serializePerson(reporter) : undefined,
      ccRecipients: ccRows.map(({ person }) => serializePerson(person)),
      ...(versionRows ? { version: await readVersionMerges(stateRoot, versionRows, versionChild) } : {}),
    };
    return detail;
  });
}
