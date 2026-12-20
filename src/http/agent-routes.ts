import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { ImageContent } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { loadGlobalAgentConfiguration, selectAgentConfiguration } from "../configuration/agent.ts";
import { loadIssueCredentialOwner } from "../configuration/user-credentials.ts";
import { sessionTranscript, sessionTranscriptPage, subscribeBufferedAgentDisplayEvents, type RunEvent } from "../agent/events.ts";
import { webAgentEvent, webDisplayEvent } from "../agent/event-display.ts";
import { assertBoundSessionPath, openBoundSession } from "../agent/session-file.ts";
import { resetIssueSession, issueSessionHistory, readIssueSessionHistory } from "../agent/session-reset.ts";
import { sessionFooterStats } from "../agent/footer.ts";
import { readQueryResult } from "../agent/query-results.ts";
import { agentSessions, issues } from "../db/schema.ts";
import { sessionBindingVersion } from "../issues/edit-command.ts";
import { issueRoot, pathExists } from "../workspace/state.ts";
import { canWriteIssueCode, personGitIdentity, type AccessHolder, type EnvironmentKind } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { record, text } from "../domain/input.ts";
import { issueSummaryQuery, serializeIssueSummary } from "./issue-summary.ts";
import { issueEnvironmentKind, requireCurrentUser, requireDeveloper, requireIssue, runIssueExclusive, type ApiRouteContext } from "./route-context.ts";
import { openEventStream } from "./compression.ts";
import { TerminalFeed } from "../agent/terminal/feed.ts";
import { registerAgentTerminal } from "./agent-terminal.ts";
import { createOrderedSseWriter } from "./sse.ts";

const agentImageMediaTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function agentSessionVersion(request: FastifyRequest): string | undefined {
  const version = request.headers["x-issue-pilot-session-version"];
  if (version === undefined || version === "unbound" || (typeof version === "string" && /^[0-9a-f]{64}$/.test(version))) return version;
  throw new DomainError("invalid_agent_session_version", "bad_request");
}

function agentMessageText(value: unknown): string {
  if (typeof value === "string" && value.length > issuePilotConfig.limits.agentMessageChars) throw new DomainError("agent_message_too_long", "bad_request");
  return text(value, "agent_message", issuePilotConfig.limits.agentMessageChars);
}

async function readAgentMessage(request: FastifyRequest): Promise<{ message: string; images: ImageContent[] }> {
  if (!request.isMultipart()) return { message: agentMessageText(record(request.body).message), images: [] };
  const limits = issuePilotConfig.limits.agentImage;
  const images: ImageContent[] = [];
  let message: string | undefined;
  let totalBytes = 0;
  for await (const part of request.parts()) {
    if (part.type === "field") {
      if (part.fieldname !== "message" || message !== undefined) throw new DomainError("invalid_agent_message", "bad_request");
      message = agentMessageText(part.value);
      continue;
    }
    if (part.fieldname !== "images" || !agentImageMediaTypes.has(part.mimetype) || images.length >= limits.files) throw new DomainError("invalid_agent_image", "bad_request");
    const chunks: Buffer[] = [];
    let fileBytes = 0;
    for await (const chunk of part.file) {
      const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      fileBytes += content.length;
      totalBytes += content.length;
      if (fileBytes > limits.fileBytes || totalBytes > limits.requestBytes) throw new DomainError("agent_image_limit_exceeded", "payload_too_large");
      chunks.push(content);
    }
    if (part.file.truncated) throw new DomainError("agent_image_limit_exceeded", "payload_too_large");
    images.push({ type: "image", mimeType: part.mimetype, data: Buffer.concat(chunks).toString("base64") });
  }
  if (!message) throw new DomainError("invalid_agent_message", "bad_request");
  return { message, images };
}

/** A code-writable Issue runs the Agent with its developer owner's SSH identity, so only a developer may start its rounds. */
function requireAgentCodeAccess(person: AccessHolder, environmentKind: EnvironmentKind): void {
  if (!canWriteIssueCode(person, environmentKind)) throw new DomainError("developer_role_required", "forbidden");
}

export function registerAgentRoutes(context: Pick<ApiRouteContext, "app" | "database" | "engine" | "events" | "modelCatalog" | "runScopeExclusive" | "stateRoot">): void {
  const { app, database, engine, events, modelCatalog, runScopeExclusive, stateRoot } = context;
  const recentEventLimit = issuePilotConfig.http.sseRecentEventIds;
  if (!Number.isSafeInteger(recentEventLimit) || recentEventLimit < 1) throw new Error("invalid_sse_event_id_budget");

  app.get<{ Params: { key: string } }>("/api/issues/:key/sessions", async (request, _reply) => {
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    return runScopeExclusive(async () => {
      await requireCurrentUser(database, request);
      return (await issueSessionHistory(database.db, stateRoot, issue)).map(({ file: _file, ...entry }) => entry);
    });
  });

  app.get<{ Params: { key: string; sessionId: string }; Querystring: { offset?: string } }>("/api/issues/:key/sessions/:sessionId", async (request, _reply) => {
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    const offset = request.query.offset === undefined ? 0 : Number(request.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new DomainError("invalid_offset", "bad_request");
    const manager = await runScopeExclusive(async () => {
      await requireCurrentUser(database, request);
      return readIssueSessionHistory(database.db, stateRoot, issue, request.params.sessionId);
    });
    const page = sessionTranscriptPage(manager, issue.id, offset, 50);
    return { events: page.events.map(webDisplayEvent), nextOffset: page.nextOffset };
  });

  app.get<{ Params: { key: string; sessionId: string; entryId: string } }>("/api/issues/:key/sessions/:sessionId/query-results/:entryId", async (request, reply) => {
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    const text = await runScopeExclusive(async () => {
      await requireCurrentUser(database, request);
      const manager = await readIssueSessionHistory(database.db, stateRoot, issue, request.params.sessionId);
      await requireCurrentUser(database, request);
      return readQueryResult(manager, request.params.entryId);
    });
    return reply.type("text/plain; charset=utf-8").send(text);
  });

  app.post<{ Params: { key: string } }>("/api/issues/:key/reset-session", async (request, reply) => {
    await requireDeveloper(database, request);
    const input = record(request.body),
      expectedSessionId = text(input.expectedSessionId, "session_id", 255);
    const issue = requireIssue(database, request.params.key);
    const result = await runScopeExclusive(() =>
      runIssueExclusive(engine, [issue.id], async (reservation) => {
        const actor = await requireDeveloper(database, request);
        const current = requireIssue(database, issue.key);
        if (current.status === "resolved") throw new DomainError("resolved_issue_cannot_reset_session", "conflict");
        const history = await issueSessionHistory(database.db, stateRoot, current);
        if (history[0]?.sessionId !== expectedSessionId) throw new DomainError("agent_session_changed", "conflict");
        await reservation.closeSession(issue.id);
        const reset = await resetIssueSession(database.db, stateRoot, current, actor, expectedSessionId);
        events.publish({ id: crypto.randomUUID(), issueId: issue.id, createdAt: new Date().toISOString(), event: { type: "session_reset" } });
        return reset;
      }),
    );
    return reply.send(result);
  });

  app.post<{ Params: { key: string } }>("/api/issues/:key/abort", async (request, reply) => {
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    await engine.abort(
      issue.id,
      async () => {
        await requireCurrentUser(database, request);
        requireIssue(database, issue.key);
      },
      agentSessionVersion(request),
    );
    return reply.send({ ok: true });
  });

  app.post<{ Params: { key: string } }>("/api/issues/:key/retry", async (request, reply) => {
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    await runIssueExclusive(engine, [issue.id], async (reservation) => {
      const currentIssue = requireIssue(database, issue.key);
      const actor = await requireCurrentUser(database, request);
      requireAgentCodeAccess(actor, await issueEnvironmentKind(database, currentIssue));
      // The engine can start any unresolved Issue; the detail view offers the same retry for pending ones.
      if (currentIssue.status === "resolved") throw new DomainError("issue_not_retryable", "conflict");
      reservation.enqueue(issue.id);
    });
    return reply.code(202).send({ ok: true });
  });

  // Long-lived SSE streams keep a graceful stop from completing; end them when the server closes.
  const offerTerminal = registerAgentTerminal(context);
  const activeStreams = new Set<() => void>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove listeners.
    for (const end of [...activeStreams]) end();
  });
  app.get<{ Params: { key: string }; Querystring: { terminal?: string } }>("/api/issues/:key/agent-stream", async (request, reply) => {
    if (closing) throw new DomainError("agent_stream_closing", "unavailable");
    // Validate an explicitly selected identity. Browser EventSource sends no subject header, so the
    // default active user applies; an inactive explicit subject is refused here like other routes.
    await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    const sharedConfiguration = loadGlobalAgentConfiguration(database.db);
    // Same owner rule as execution; an inactive owner has no usable personal group, so this view falls back to the shared one.
    const owner = await loadIssueCredentialOwner(database.db, issue.id).catch((error: unknown) => {
      if (error instanceof Error && error.message === "issue_credential_owner_inactive") return undefined;
      throw error;
    });
    const configured = selectAgentConfiguration(sharedConfiguration, owner?.credentials?.modelCredentials);
    const autoCompact = SettingsManager.inMemory(configured.runtime.settings).getCompactionEnabled();
    const models = await modelCatalog.list();
    if (reply.raw.destroyed) {
      reply.hijack();
      return;
    }
    // A reset during asynchronous file preparation can make the selected binding obsolete.
    let sessionReset = false;
    let stopWatchingBinding: (() => void) | undefined;
    let awaitingBinding = false;
    let firstBound: { id: string; sessionVersion: string } | undefined;
    let liveEvents: ReturnType<typeof subscribeBufferedAgentDisplayEvents> | undefined;
    let terminal: TerminalFeed | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let hijacked = false;
    let cleaned = false;
    let stopStream: (() => void) | undefined;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (stopStream) activeStreams.delete(stopStream);
      reply.raw.off("close", cleanup);
      if (heartbeat) clearInterval(heartbeat);
      stopWatchingBinding?.();
      stopWatchingBinding = undefined;
      liveEvents?.unsubscribe();
      terminal?.close();
    };
    const failStream = (error: unknown) => {
      try {
        app.log.error(error);
      } finally {
        cleanup();
        reply.raw.destroy();
      }
    };
    reply.raw.once("close", cleanup);
    try {
      const bindingQuery = () => database.db.select().from(agentSessions).where(eq(agentSessions.issueId, issue.id)).limit(1);
      // Observe publication, not buffer drain: by activation the DB may already point at a replacement.
      stopWatchingBinding = events.subscribe(issue.id, ({ id, event }) => {
        if (event.type === "session_reset") sessionReset = true;
        if (!awaitingBinding || sessionReset || firstBound || cleaned || reply.raw.destroyed) return;
        if (event.type === "session_bound") {
          firstBound = { id, sessionVersion: event.sessionVersion };
          return;
        }
        // A durable admission or prompt start can also establish an existing binding. Never poll on deltas.
        if (event.type !== "issue_user" && event.type !== "agent_start") return;
        try {
          const current = bindingQuery().get();
          if (current) firstBound = { id, sessionVersion: sessionBindingVersion(issue.id, current.sessionFile) };
        } catch (error) {
          failStream(error);
        }
      });
      // Close the first-bind race across the async read before taking an empty snapshot.
      const binding = (await bindingQuery())[0] ?? bindingQuery().get();
      const root = issueRoot(stateRoot, issue.key);
      if (binding) assertBoundSessionPath(binding.sessionFile, root);
      const sessionReady = Boolean(binding && (await pathExists(binding.sessionFile)));
      const manager = binding && sessionReady && !cleaned && !reply.raw.destroyed ? await openBoundSession(binding.sessionFile, root) : undefined;
      // Opening the file can outlive the reader. Never subscribe after disconnect cleanup has run.
      if (cleaned || reply.raw.destroyed) {
        cleanup();
        reply.hijack();
        return;
      }
      // Capture the transcript, coalesced deltas and execution state with no await before
      // starting the live buffer. Buffering earlier would append already coalesced deltas again.
      const transcript = manager ? sessionTranscript(manager, issue.id) : [];
      const sessionContext = manager?.buildSessionContext();
      // A persisted session describes the displayed conversation, even if its owner has since changed models.
      const { provider, model, thinkingLevel } = sessionContext?.model
        ? { provider: sessionContext.model.provider, model: sessionContext.model.modelId, thinkingLevel: sessionContext.thinkingLevel }
        : configured;
      const contextWindow = models.find((candidate) => candidate.provider === provider && candidate.id === model)?.contextWindow ?? 0;
      const footer = sessionFooterStats(manager, contextWindow, autoCompact, sessionContext);
      const currentEvents = events.replayCurrent(issue.id);
      const runState = engine.getRunState(issue.id);
      awaitingBinding = !binding;
      liveEvents = subscribeBufferedAgentDisplayEvents(events, issue.id, { maxPendingBytes: issuePilotConfig.http.sseQueuedBytes, onFailure: failStream });
      if (cleaned) {
        liveEvents.unsubscribe();
        reply.hijack();
        return;
      }
      const [current] = await issueSummaryQuery(database.db).where(eq(issues.id, issue.id)).limit(1);
      if (!current) throw new DomainError("issue_not_found", "not_found");
      // Catalog loading and transcript validation can outlive the reader's authorization.
      // Refuse before sending SSE headers; the request keeps its initially selected identity.
      const viewer = await requireCurrentUser(database, request);
      if (cleaned) {
        reply.hijack();
        return;
      }
      // Preparation can overlap preClose; only a stream registered before that hook may start.
      if (closing) throw new DomainError("agent_stream_closing", "unavailable");
      if (sessionReset) throw new DomainError("agent_session_changed", "conflict");
      if (binding) {
        stopWatchingBinding();
        stopWatchingBinding = undefined;
      }
      reply.hijack();
      hijacked = true;
      const stream = openEventStream(request, reply.raw);
      stopStream = () => stream.end();
      activeStreams.add(stopStream);
      const writer = createOrderedSseWriter(stream, failStream);
      const version = binding ? sessionBindingVersion(issue.id, binding.sessionFile) : "unbound";
      if (request.query.terminal === "1") terminal = new TerminalFeed(issue.id, viewer.subject, version, runState !== "idle", current.workspace?.lastError ?? null);
      const sentEntries = new Set<string>();
      const sentTransient = new Set<string>();
      let replayComplete = false;
      let recentIds: string[] = [];
      let nextRecent = 0;
      const send = (event: RunEvent) => {
        if (event.event.type === "entry_appended") {
          if (sentEntries.has(event.event.entry.id)) return;
          sentEntries.add(event.event.entry.id);
        } else {
          if (sentTransient.has(event.id)) return;
          if (replayComplete) {
            if (recentIds.length === recentEventLimit) {
              sentTransient.delete(recentIds[nextRecent]!);
              recentIds[nextRecent] = event.id;
              nextRecent = (nextRecent + 1) % recentEventLimit;
            } else recentIds.push(event.id);
          }
          sentTransient.add(event.id);
        }
        let serialized: string;
        try {
          serialized = JSON.stringify(event);
        } catch (error) {
          cleanup();
          reply.raw.destroy();
          throw error;
        }
        writer.write(`id: ${event.id}\ndata: ${serialized}\n\n`);
        terminal?.push(event);
      };
      // Pace replay instead of queueing the entire transcript behind a slow socket.
      for (const event of transcript) {
        send(webDisplayEvent(event));
        await writer.drain();
        if (cleaned) return;
      }
      // Snapshot totals also include hidden entries, such as cache-warming usage.
      for (const entry of manager?.getEntries() ?? []) sentEntries.add(entry.id);
      for (const event of currentEvents) {
        if (!webAgentEvent(event.event)) continue;
        send(webDisplayEvent(event));
        await writer.drain();
        if (cleaned) return;
      }
      if (terminal) offerTerminal(terminal);
      writer.write(
        `event: snapshot_ready\ndata: ${JSON.stringify({
          sessionVersion: version,
          ...(terminal ? { terminalId: terminal.id } : {}),
          agent: { provider, model, thinkingLevel },
          footer,
          runState,
          issueStatus: current.issue.status,
          issueRevision: serializeIssueSummary(current, runState).revision,
        })}\n\n`,
      );
      if (cleaned) return;
      heartbeat = setInterval(() => writer.write("event: heartbeat\ndata: {}\n\n"), issuePilotConfig.http.sseHeartbeatMs);
      heartbeat.unref();
      liveEvents.activate((event) => {
        if (awaitingBinding && (event.event.type === "session_reset" || firstBound?.id === event.id)) {
          awaitingBinding = false;
          stopWatchingBinding?.();
          stopWatchingBinding = undefined;
          if (terminal && firstBound) terminal.version = firstBound.sessionVersion;
          if (firstBound && event.event.type !== "session_reset") writer.write(`event: session_bound\ndata: ${JSON.stringify({ sessionVersion: firstBound.sessionVersion })}\n\n`);
        }
        if (event.event.type !== "session_bound") send(event);
      });
      // Replay can exceed the live window; prune only after its buffered overlap is deduplicated.
      replayComplete = true;
      recentIds = [...sentTransient].slice(-recentEventLimit);
      sentTransient.clear();
      for (const id of recentIds) sentTransient.add(id);
    } catch (error) {
      cleanup();
      if (hijacked && !reply.raw.destroyed) reply.raw.destroy();
      throw error;
    }
  });

  app.get<{ Params: { key: string; id: string } }>("/api/issues/:key/agent-messages/:id", async (request) => {
    const person = await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.params.id)) throw new DomainError("invalid_agent_message_id", "bad_request");
    // The engine's admission lane and reservation already exclude reset and deletion; waiting on one Issue's
    // lane must not hold the application-wide scope queue.
    return engine.messageReceipt(issue, { id: request.params.id, subject: person.subject }, () => requireCurrentUser(database, request));
  });

  app.post<{ Params: { key: string } }>("/api/issues/:key/agent-messages", async (request, reply) => {
    // Refuse an invalid identity, role or message ID before reading a possibly large multipart body.
    const initial = await requireCurrentUser(database, request);
    const issue = requireIssue(database, request.params.key);
    requireAgentCodeAccess(initial, await issueEnvironmentKind(database, issue));
    const id = request.headers["x-issue-pilot-message-id"] ?? crypto.randomUUID();
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new DomainError("invalid_agent_message_id", "bad_request");
    const expectedSessionVersion = agentSessionVersion(request);
    const { message, images } = await readAgentMessage(request);
    // Reading the body and admission waits can outlive the sender's authorization and role, so the
    // engine's reauthorize callback reloads both the person and the Issue environment before admitting.
    const authorize = async () => {
      const person = await requireCurrentUser(database, request);
      requireAgentCodeAccess(person, await issueEnvironmentKind(database, requireIssue(database, request.params.key)));
      return person;
    };
    const person = await requireCurrentUser(database, request);
    await engine.send(issue.id, message, personGitIdentity(person), images, authorize, { id, subject: person.subject }, expectedSessionVersion);
    return reply.code(202).send();
  });
}
