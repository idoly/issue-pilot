import type { WebSocket } from "@fastify/websocket";
import { z } from "zod";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { applicationParameters } from "../configuration/parameters.ts";
import type { TerminalFeed } from "../agent/terminal/feed.ts";
import { openPiPty, type PiPty } from "../agent/terminal/pty.ts";
import { requireCurrentUser, requireIssue, type ApiRouteContext } from "./route-context.ts";

const { sseQueuedBytes, sseHeartbeatMs } = issuePilotConfig.http;
const size = { cols: z.int().min(1).max(1000), rows: z.int().min(1).max(500) };
const draft = z.string().max(issuePilotConfig.limits.agentMessageChars * 2);
const attach = z.strictObject({ type: z.literal("attach"), id: z.uuid(), view: z.string().regex(/^[a-f0-9]{32}$/), ...size, draft, dark: z.boolean() });
const command = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("input"), text: z.string().max(131072) }),
  z.strictObject({ type: z.literal("resize"), ...size }),
  z.strictObject({ type: z.literal("draft"), text: draft }),
  z.strictObject({ type: z.literal("theme"), dark: z.boolean() }),
  z.strictObject({ type: z.literal("accepted"), accepted: z.boolean() }),
]);
const response = z.discriminatedUnion("type", [
  z.strictObject({ type: z.enum(["mounted", "interrupt"]), id: z.uuid() }),
  z.strictObject({ type: z.enum(["submit", "draft"]), id: z.uuid(), text: z.string() }),
]);

interface Viewer {
  socket: WebSocket;
  feed: TerminalFeed;
  deadline: NodeJS.Timeout;
  painting: boolean;
  mounted: boolean;
}
interface Desk {
  view: string;
  subject: string;
  version: string;
  controller: AbortController;
  opening: Promise<PiPty>;
  viewer: Viewer | undefined;
  timer?: NodeJS.Timeout;
}
function deliver(socket: WebSocket, message: unknown) {
  if (socket.readyState !== socket.OPEN) return;
  if (socket.bufferedAmount > sseQueuedBytes) socket.terminate();
  else socket.send(JSON.stringify(message));
}

/** One offline CLI per Issue. A reattachment replaces only its projection, never
 * the engine session. A different browser must not inherit editor undo/history. */
export function registerAgentTerminal({ app, database }: Pick<ApiRouteContext, "app" | "database">) {
  const offers = new Map<string, { feed: TerminalFeed; timer: NodeJS.Timeout }>();
  const desks = new Map<string, Desk>();
  const closing = new Map<string, Promise<void>>();
  let stopping = false;
  function release(id: string, desk: Desk) {
    if (desks.get(id) !== desk) return;
    desks.delete(id);
    clearTimeout(desk.timer);
    desk.viewer?.feed.close();
    desk.controller.abort();
    const shutdown = desk.opening
      .then(
        (pty) => pty.close(),
        () => {},
      )
      .catch(() => app.log.error("terminal_close_failed"))
      .finally(() => closing.delete(id));
    closing.set(id, shutdown);
  }
  function create(view: string, viewer: Viewer, cols: number, rows: number): Desk {
    const { issueId, subject, version } = viewer.feed;
    const controller = new AbortController();
    const desk: Desk = {
      view,
      subject,
      version,
      viewer,
      controller,
      opening: openPiPty({
        cols,
        rows,
        signal: controller.signal,
        onOutput(text) {
          const active = desk.viewer;
          if (!active?.painting || !text) return;
          if (!active.mounted) {
            active.mounted = true;
            clearTimeout(active.deadline);
            deliver(active.socket, { type: "mounted", id: active.feed.id });
          }
          deliver(active.socket, { type: "output", text });
        },
        onMessage(raw) {
          const active = desk.viewer;
          if (!active) return;
          const message = response.parse(raw);
          if (message.id !== active.feed.id) return;
          if (message.type === "mounted") {
            active.painting = true;
            void desk.opening.then((pty) => {
              if (desk.viewer === active) pty.send({ type: "redraw" });
            });
            return;
          }
          if (active.mounted) deliver(active.socket, message);
        },
        onExit() {
          release(issueId, desk);
        },
      }),
    };
    desks.set(issueId, desk);
    return desk;
  }
  function detach(viewer: Viewer) {
    const desk = desks.get(viewer.feed.issueId);
    if (!desk || desk.viewer !== viewer) return;
    desk.viewer = undefined;
    // A half-mounted replay must not race the next attachment.
    if (!viewer.mounted) return release(viewer.feed.issueId, desk);
    desk.version = viewer.feed.version;
    desk.timer = setTimeout(() => release(viewer.feed.issueId, desk), applicationParameters().sessionIdleMs);
    desk.timer.unref();
  }
  async function acquire(viewer: Viewer, request: z.infer<typeof attach>) {
    const { issueId, subject } = viewer.feed;
    // No global lock: wait only for this Issue's outgoing child or a retiring
    // slot. After every wait recheck ownership and the live capacity limit.
    while (!stopping && viewer.socket.readyState === viewer.socket.OPEN) {
      const retiring = closing.get(issueId);
      if (retiring) {
        await retiring;
        continue;
      }
      const existing = desks.get(issueId);
      if (existing) {
        if (existing.viewer && existing.view !== request.view) return;
        if (existing.viewer) {
          existing.viewer.feed.close();
          continue;
        }
        if (existing.view === request.view && existing.subject === subject && existing.version === viewer.feed.version) {
          clearTimeout(existing.timer);
          existing.viewer = viewer;
          return existing;
        }
        release(issueId, existing);
        continue;
      }
      if (desks.size + closing.size < applicationParameters().maxConcurrentIssues) return create(request.view, viewer, request.cols, request.rows);
      if (closing.size) {
        await Promise.race(closing.values());
        continue;
      }
      const idle = Array.from(desks).find(([, desk]) => !desk.viewer);
      if (!idle) return;
      release(...idle);
    }
  }
  app.get<{ Params: { key: string } }>(
    "/api/issues/:key/terminal",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (!request.ws || request.headers.origin !== request.protocol + "://" + request.host || (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin"))
          return reply.code(403).send({ error: "terminal_origin_required" });
        await requireCurrentUser(database, request);
        requireIssue(database, request.params.key);
      },
    },
    (socket, request) => {
      let viewer: Viewer | undefined;
      let pty: PiPty | undefined;
      const timer = setTimeout(() => {
        socket.terminate();
        cleanup();
      }, sseHeartbeatMs);
      timer.unref();
      function cleanup() {
        clearTimeout(timer);
        viewer?.feed.close();
      }
      socket.once("close", cleanup);
      socket.on("error", cleanup);
      async function start(first: z.infer<typeof attach>) {
        const offer = offers.get(first.id);
        if (!offer) return socket.close(4001);
        offers.delete(first.id);
        clearTimeout(offer.timer);
        const { feed } = offer;
        const current: Viewer = { socket, feed, mounted: false, painting: false, deadline: timer };
        viewer = current;
        feed.listen(() => {
          detach(current);
          if (socket.readyState === socket.OPEN) socket.close(4001);
        });
        const authorized = async () => (await requireCurrentUser(database, request)).subject === feed.subject && requireIssue(database, request.params.key).id === feed.issueId;
        if (!(await authorized()) || socket.readyState !== socket.OPEN || stopping) return socket.close(4001);
        const desk = await acquire(current, first);
        if (!desk) return socket.close(4002);
        try {
          pty = await desk.opening;
          if (!(await authorized()) || socket.readyState !== socket.OPEN || stopping || desk.viewer !== current) return socket.close(4001);
          feed.mount(pty, first);
        } catch {
          socket.close(4003);
          if (desks.get(feed.issueId) === desk && !pty) release(feed.issueId, desk);
        }
      }
      socket.on("message", (bytes, binary) => {
        try {
          if (binary) return socket.close(1003);
          const frame: unknown = JSON.parse(bytes.toString());
          if (!viewer) {
            void start(attach.parse(frame)).catch(() => socket.close(4001));
            return;
          }
          if (!pty || !viewer.mounted || socket.readyState !== socket.OPEN || desks.get(viewer.feed.issueId)?.viewer !== viewer) return socket.close(1008);
          const data = command.parse(frame);
          if (data.type === "resize") pty.resize(data.cols, data.rows);
          else if (data.type === "input") pty.write(data.text);
          else pty.send(data);
        } catch {
          socket.close(1008);
        }
      });
    },
  );
  app.addHook("preClose", async () => {
    stopping = true;
    for (const { feed } of offers.values()) feed.close();
    for (const [id, desk] of desks) release(id, desk);
    await Promise.all(closing.values());
  });
  return (feed: TerminalFeed) => {
    if (stopping) return feed.close();
    const timer = setTimeout(() => {
      if (offers.delete(feed.id)) feed.close();
    }, sseHeartbeatMs * 2);
    timer.unref();
    offers.set(feed.id, { feed, timer });
    feed.listen(() => {
      clearTimeout(timer);
      offers.delete(feed.id);
    });
  };
}
