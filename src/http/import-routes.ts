import { DomainError } from "../domain/errors.ts";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { applicationParameters } from "../configuration/parameters.ts";
import { loadDingtalkUserSettings } from "../configuration/user-preferences.ts";
import { issueImports, issues, mcpServices, subjects, userCredentials } from "../db/schema.ts";
import { ISSUE_PRIORITIES, ISSUE_WORK_MODES } from "../domain/contracts.ts";
import { connectMcp, type McpConnector, type McpSession } from "../mcp/client.ts";
import {
  DingtalkError,
  checkDingtalkAttachments,
  dingtalkIssueRecord,
  dingtalkAttachments,
  parseDingtalkTable,
  readDingtalkFields,
  readDingtalkRecord,
  resolveDingtalkColumns,
} from "../mcp/dingtalk.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { ticketOpsCredentials } from "../configuration/ticketops.ts";
import { readTicketOps } from "../issues/ticketops.ts";
import type { IssueImportClaim } from "../issues/create.ts";
import type { PendingAttachment } from "../workspace/attachments.ts";
import type { ImportProvider, IssueImportResponse, ImportSourceResponse } from "./contracts.ts";
import { downloadDingtalkAttachments, downloadImportAttachments } from "./import-attachments.ts";
import { choice, closedRecord, text } from "../domain/input.ts";
import { createIssue, findImportedIssue, resolveCreationScope } from "../issues/create-command.ts";
import { IssueCreatedError } from "../issues/creation-receipt.ts";
import { errorChain, errorCode } from "../diagnostics.ts";
import { authorizeWorkMode, requireCurrentUser, serializePerson, type ApiRouteContext } from "./route-context.ts";

export function registerImportRoutes(context: ApiRouteContext, connect: McpConnector = connectMcp, now = () => new Date()): void {
  const { app, database, runScopeExclusive, stateRoot } = context;
  const handle =
    <T>(provider: ImportProvider, operation: (request: FastifyRequest, signal: AbortSignal) => Promise<T>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const controller = new AbortController(),
        signal = AbortSignal.any([controller.signal, AbortSignal.timeout(provider === "dingtalk" ? applicationParameters().mcpExecutionMs : issuePilotConfig.limits.ticketops.importMs)]);
      const abort = () => controller.abort();
      const close = () => {
        if (!reply.raw.writableEnded) abort();
      };
      request.raw.once("aborted", abort);
      reply.raw.once("close", close);
      try {
        return await operation(request, signal);
      } catch (error) {
        // A cancellation must not hide incomplete cleanup of the response or staged files.
        if (error instanceof Error && [provider + "_attachment_cleanup_failed", "dingtalk_connection_close_failed", "attachment_staging_cleanup_failed"].includes(error.message)) throw error;
        if (errorChain(error).some((cause) => cause instanceof IssueCreatedError)) throw error;
        if (signal.aborted) throw new DomainError(provider + "_request_cancelled_or_timed_out", "timeout");
        throw error;
      } finally {
        request.raw.removeListener("aborted", abort);
        reply.raw.removeListener("close", close);
      }
    };
  const settings = (request: FastifyRequest) =>
    runScopeExclusive(async () => {
      const user = await requireCurrentUser(database, request),
        preferences = await loadDingtalkUserSettings(database.db, user.subject);
      const name = preferences.source?.mcp ?? "dingtalk";
      // Imports use only global connections; a deployment-owned or personal row with the same name is an Agent tool.
      const [server] = await database.db
        .select()
        .from(mcpServices)
        .where(and(eq(mcpServices.name, name), eq(mcpServices.enabled, true), isNull(mcpServices.deploymentId), isNull(mcpServices.ownerSubject)))
        .limit(1);
      return { user, preferences, name, server };
    });
  app.get(
    "/api/dingtalk/source",
    handle("dingtalk", async (request): Promise<ImportSourceResponse> => {
      const state = await settings(request);
      let url = "";
      if (state.preferences.source?.url)
        try {
          url = parseDingtalkTable(state.preferences.source.url).url;
        } catch (error) {
          if (!(error instanceof DingtalkError)) throw error;
        }
      return {
        user: serializePerson(state.user),
        url,
        ...(state.preferences.source?.environment ? { environment: state.preferences.source.environment } : {}),
        connection: { available: Boolean(state.server), name: state.name },
      };
    }),
  );
  const personalTicketOps = (subject: string) => database.db.select({ credentials: userCredentials.ticketops }).from(userCredentials).where(eq(userCredentials.subject, subject)).get()?.credentials;
  app.get("/api/ticketops/source", async (request): Promise<ImportSourceResponse> => {
    const user = await requireCurrentUser(database, request);
    return { user: serializePerson(user), url: "", connection: { name: "ticketops", available: Boolean(personalTicketOps(user.subject)) } };
  });

  for (const provider of ["dingtalk", "ticketops"] as const)
    app.post(
      "/api/" + provider + "/import",
      handle(provider, async (request, signal): Promise<IssueImportResponse> => {
        const input = closedRecord(request.body, ["url", "serviceKey", "workMode", "priority", "startAgent", "assigneeSubject"], "invalid_" + provider + "_import");
        const url = text(input.url, provider + "_url", 4096),
          workMode = choice(input.workMode, "work_mode", ISSUE_WORK_MODES),
          priority = choice(input.priority, "priority", ISSUE_PRIORITIES),
          serviceKey = text(input.serviceKey, "service_key", 100);
        const subject = await authorizeWorkMode(database, request, workMode);
        if (input.startAgent !== undefined && typeof input.startAgent !== "boolean") throw new DomainError("invalid_start_agent", "bad_request");
        const assigneeSubject = input.assigneeSubject === undefined ? subject : input.assigneeSubject === null ? null : text(input.assigneeSubject, "assignee_subject", 255);
        const result = async (issue: Pick<typeof issues.$inferSelect, "key" | "assigneeSubject">, created = false): Promise<IssueImportResponse> => {
          const user = await requireCurrentUser(database, request);
          const assignee = issue.assigneeSubject ? database.db.select().from(subjects).where(eq(subjects.subject, issue.assigneeSubject)).get() : undefined;
          return { user: serializePerson(user), status: created ? "created" : "existing", issueKey: issue.key, ...(assignee ? { assignee: serializePerson(assignee) } : {}) };
        };
        const credentials = provider === "ticketops" ? personalTicketOps(subject) : undefined;
        const authorize = async () => {
          const caller = await authorizeWorkMode(database, request, workMode);
          if (credentials) {
            const current = personalTicketOps(caller);
            if (current?.baseUrl !== credentials.baseUrl || current.token !== credentials.token) throw new DomainError("configuration_changed", "conflict");
          }
          return caller;
        };
        const importRecord = async (
          source: IssueImportClaim,
          data: { title: string; description: string; manualTitles: string[] },
          prepare: () => Promise<{ attachments: PendingAttachment[]; warning: IssueImportResponse["attachmentWarning"] }>,
        ) => {
          const existing = await runScopeExclusive(async () => {
            await authorize();
            signal.throwIfAborted();
            const bound = findImportedIssue(database.db, source);
            if (bound) return bound;
            const scope = await resolveCreationScope(database.db, workMode, serviceKey);
            // Imported Issues belong only to their own source. Manual matches must be unique within this scope.
            const matches = database.db
              .select({ key: issues.key, assigneeSubject: issues.assigneeSubject })
              .from(issues)
              .leftJoin(issueImports, eq(issueImports.issueId, issues.id))
              .where(and(inArray(issues.title, data.manualTitles.filter(Boolean)), eq(issues.serviceId, scope.serviceId), eq(issues.environmentId, scope.environment.id), isNull(issueImports.issueId)))
              .limit(2)
              .all();
            if (matches.length > 1) throw new DomainError(provider + "_manual_match_ambiguous", "conflict");
            return matches[0];
          });
          if (existing) return result(existing);
          const { attachments, warning } = await prepare();
          const created = await createIssue(
            context,
            { title: data.title, description: data.description, priority, workMode, serviceKey, assigneeSubject, ccSubjects: [] },
            {
              authorize,
              attachments,
              now,
              importSource: source,
              signal,
              startAgent: input.startAgent === true,
              onCleanupError: (error) => request.log.error({ code: errorCode(error) }, "attachment_staging_cleanup_failed"),
            },
          );
          try {
            const outcome = await result(created.issue, created.created);
            if (created.created && warning) outcome.attachmentWarning = warning;
            return outcome;
          } catch (cause) {
            if (created.created) throw new IssueCreatedError("issue_created_summary_unavailable", created.issue.key, { cause });
            throw cause;
          }
        };

        if (provider === "ticketops") {
          if (!credentials) throw new DomainError("ticketops_not_configured", "bad_request");
          const data = await readTicketOps(ticketOpsCredentials(credentials), url, signal);
          return importRecord(data.source, data, async () => ({
            attachments: await downloadImportAttachments(stateRoot, provider, data.files, signal),
            warning: data.missing.length ? { status: "incomplete", missing: data.missing } : undefined,
          }));
        }
        const table = parseDingtalkTable(url);
        const state = await settings(request);
        if (!state.server) throw new DomainError("dingtalk_mcp_not_configured", "bad_request");
        const source = { provider, namespace: table.baseId, collection: table.tableId, recordId: table.recordId, sourceUrl: table.url };
        const existing = findImportedIssue(database.db, source);
        if (existing) return result(existing);
        let session: McpSession;
        try {
          session = await connect(state.server, signal);
        } catch {
          throw new DingtalkError("dingtalk_connection_failed");
        }
        let outcome: IssueImportResponse | undefined;
        let failure: unknown;
        let failed = false;
        try {
          const fields = await readDingtalkFields(session, table),
            columns = resolveDingtalkColumns(fields, state.preferences.fields ?? {});
          if (!columns.title) throw new DomainError("dingtalk_columns_required", "bad_request");
          const row = await readDingtalkRecord(session, table, columns),
            data = dingtalkIssueRecord(row, columns);
          if (!data.creatable) throw new DomainError("dingtalk_record_invalid", "bad_request");
          outcome = await importRecord(
            source,
            {
              title: data.title,
              description: data.description + "\n\n钉钉来源：" + table.url,
              manualTitles: [data.title, data.number],
            },
            async () => {
              signal.throwIfAborted();
              const warning = await checkDingtalkAttachments(session, table, fields, columns, row);
              signal.throwIfAborted();
              const attachments = await downloadDingtalkAttachments(stateRoot, dingtalkAttachments(row, columns.attachments), signal);
              return { attachments, warning };
            },
          );
        } catch (error) {
          failed = true;
          failure = error;
        }
        try {
          await session.close();
        } catch (closeError) {
          // MCP errors can contain connection secrets; keep the original cause in the failure chain only.
          app.log.warn("dingtalk_connection_close_failed");
          if (failed) throw new Error("dingtalk_connection_close_failed", { cause: new AggregateError([failure, closeError], "dingtalk_connection_close_failed") });
          return { ...outcome!, connectionCleanup: "failed" };
        }
        if (failed) throw failure;
        return outcome!;
      }),
    );
}
