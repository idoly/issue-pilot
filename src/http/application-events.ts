import { desc } from "drizzle-orm";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import type { RunEvent } from "../agent/events.ts";
import type { IssueExecutionItem } from "./contracts.ts";
import { issues } from "../db/schema.ts";
import { issueSummaryQuery, serializeIssueSummary } from "./issue-summary.ts";
import type { ApiRouteContext } from "./route-context.ts";
import { createOrderedSseWriter } from "./sse.ts";

/**
 * Events that can change an Issue summary outside a request: run state, round outcome and session resets, the
 * start of a prompt, which follows the round's own Issue and Workspace status writes, and the end of a workspace
 * tool call, which can change the Issue's service scope and repositories during a round.
 */
const summaryEvents = new Set(["issue_run_state", "issue_status", "session_reset", "agent_start"]);
const changesSummary = (event: RunEvent["event"]) => summaryEvents.has(event.type) || (event.type === "tool_execution_end" && event.toolName === "workspace");
/** Bursts of changes (a round ending, a batch import) collapse into one summary comparison. */
const coalesceMs = 100;

export type IssueListChange = { changed: IssueExecutionItem[]; removed: string[] };

declare module "fastify" {
  interface FastifyInstance {
    /**
     * Requests a summary comparison after in-process writes that bypass requests, Agent events and
     * workspace maintenance (test harnesses writing the database directly, for example).
     */
    issueSummariesChanged(): void;
  }
}

/**
 * The application event stream for open Web pages: changed Issue summaries and workspace statistics
 * activity, so pages do not poll.
 *
 * Summaries change in requests, in Agent rounds and in workspace maintenance. Rather than every writer
 * announcing its rows, each of those three origins asks for a comparison: the summaries are re-read in
 * one statement and only rows whose revision changed are sent. Every connection starts with a `snapshot`
 * of all summaries, serialized like GET /api/issues. Connecting runs a comparison first, sending pending
 * changes to the pages already connected, and registers the page in the same synchronous step, so the
 * snapshot is exactly what later comparisons are relative to and no change can fall between them.
 * Without connected pages nothing is compared.
 */
export function registerApplicationEvents({ app, database, engine, events, workspaces }: ApiRouteContext): void {
  const clients = new Set<{ send(frame: string): void; end(): void }>();
  let sent: Map<string, string> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;

  const summaries = () =>
    issueSummaryQuery(database.db)
      .orderBy(desc(issues.createdAt), desc(issues.key))
      .all()
      .map((row) => serializeIssueSummary(row, engine.getRunState(row.issue.id)));
  const broadcast = (frame: string) => {
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove listeners.
    for (const client of [...clients]) client.send(frame);
  };
  /** Reads every summary, sends connected pages what changed since the last read and makes it the new baseline. */
  const read = () => {
    const current = summaries();
    const next = new Map(current.map((summary) => [summary.id, summary.revision]));
    if (sent) {
      const previous = sent;
      const change: IssueListChange = { changed: current.filter((summary) => previous.get(summary.id) !== summary.revision), removed: [...previous.keys()].filter((id) => !next.has(id)) };
      if (change.changed.length || change.removed.length) broadcast(`event: issues\ndata: ${JSON.stringify(change)}\n\n`);
    }
    sent = next;
    return current;
  };
  const compare = () => {
    timer = undefined;
    if (clients.size) read();
  };
  const scheduleComparison = () => {
    if (!clients.size || timer || closing) return;
    timer = setTimeout(() => {
      try {
        compare();
      } catch (error) {
        app.log.error(error, "application_event_comparison_failed");
      }
    }, coalesceMs);
    timer.unref();
  };

  app.decorate("issueSummariesChanged", scheduleComparison);
  app.addHook("onResponse", async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") scheduleComparison();
  });
  const stopObserving = events.observe(({ event }) => {
    if (changesSummary(event)) scheduleComparison();
  });
  const stopStatistics = workspaces.subscribeStatistics(() => {
    broadcast("event: workspace_stats\ndata: {}\n\n");
    scheduleComparison();
  });
  app.addHook("preClose", async () => {
    closing = true;
    stopObserving();
    stopStatistics();
    if (timer) clearTimeout(timer);
    // oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot registrations before callbacks can add or remove listeners.
    for (const client of [...clients]) client.end();
  });

  // Like GET /api/issues, the stream carries no per-identity data, so it needs no current user.
  app.get("/api/events", async (request, reply) => {
    if (closing) return reply.code(503).send({ error: "application_events_closing" });
    // From this read until the page is registered below nothing awaits, so no comparison can run in between.
    const snapshot = read();
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const client = {
      send: (frame: string) => writer.write(frame),
      end: () => {
        if (!reply.raw.destroyed) reply.raw.end();
      },
    };
    const cleanup = () => {
      clients.delete(client);
      if (heartbeat) clearInterval(heartbeat);
      if (!clients.size) sent = undefined;
    };
    const writer = createOrderedSseWriter(reply.raw, (error) => {
      request.log.error(error, "application_event_write_failed");
      cleanup();
      reply.raw.destroy();
    });
    reply.raw.once("close", cleanup);
    clients.add(client);
    writer.write(`event: snapshot\ndata: ${JSON.stringify({ issues: snapshot })}\n\n`);
    heartbeat = setInterval(() => writer.write("event: heartbeat\ndata: {}\n\n"), issuePilotConfig.http.sseHeartbeatMs);
    heartbeat.unref();
  });
}
