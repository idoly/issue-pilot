import type { ServerResponse } from "node:http";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { FastifyInstance, FastifyRequest } from "fastify";

/** Smaller bodies cost more to compress than they save on the wire. */
const minimumBytes = 32 * 1024;
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

type Encoding = "br" | "gzip";

/** The client's preferred encoding among the offered ones, honouring q-values (q=0 refuses) and `*`. */
export function acceptedEncoding(header: string | string[] | undefined, offers: readonly Encoding[]): Encoding | undefined {
  const weights = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",")) {
    const [name, ...parameters] = part.split(";").map((token) => token.trim().toLowerCase());
    if (!name) continue;
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  let chosen: Encoding | undefined;
  let best = 0;
  for (const offer of offers) {
    const weight = weights.get(offer) ?? weights.get("*") ?? 0;
    // Offers are in server preference order; only a higher client weight overrides it.
    if (weight > best) {
      chosen = offer;
      best = weight;
    }
  }
  return chosen;
}

/**
 * Compresses complete JSON and text responses above 32 KiB with Brotli, else gzip, when the client accepts it.
 * Streams (downloads, static assets) and hijacked SSE responses never pass through here.
 */
export function registerCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    const type = String(reply.getHeader("content-type") ?? "");
    if (!/^(?:application\/json|text\/plain)\b/.test(type) || reply.hasHeader("content-encoding") || reply.hasHeader("content-disposition")) return payload;
    const bytes = Buffer.byteLength(payload);
    if (bytes < minimumBytes) return payload;
    reply.header("vary", "Accept-Encoding");
    const encoding = request.method === "HEAD" ? undefined : acceptedEncoding(request.headers["accept-encoding"], ["br", "gzip"]);
    if (!encoding) return payload;
    // Quality 5 compresses about as well as 11 for this JSON at a fraction of the time; both run off the event loop.
    const compressed = encoding === "br" ? await brotli(payload, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes } }) : await gzip(payload);
    reply.header("content-encoding", encoding);
    reply.removeHeader("content-length");
    return compressed;
  });
}

export interface EventStream {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  write(payload: string, onComplete: (error?: Error | null) => void): boolean;
  once(event: "drain" | "close" | "error", listener: (error?: unknown) => void): unknown;
  off(event: "drain" | "close" | "error", listener: (error?: unknown) => void): unknown;
  /** Ends the stream after everything written so far, including the gzip trailer. */
  end(): void;
}

/**
 * Sends the event-stream head and returns the target for the ordered SSE writer. A gzip client gets every write
 * flushed as its own block (Z_SYNC_FLUSH), so a frame is never held back for a fuller one. Backpressure reaches
 * the writer through gzip's write return value, drain and delayed write callbacks; its byte budget still counts the
 * uncompressed frames it queues.
 */
export function openEventStream(request: FastifyRequest, raw: ServerResponse): EventStream {
  const head = { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no", vary: "Accept-Encoding" };
  let sink: Writable = raw;
  if (acceptedEncoding(request.headers["accept-encoding"], ["gzip"])) {
    raw.writeHead(200, { ...head, "content-encoding": "gzip" });
    const encoder = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
    encoder.pipe(raw);
    // The response owns the connection: its close (a disconnect or a finished end) releases the encoder, and an
    // encoder failure closes the response, which the writer observes.
    raw.once("close", () => encoder.destroy());
    encoder.on("error", () => raw.destroy());
    sink = encoder;
  } else raw.writeHead(200, head);
  return {
    get destroyed() {
      return raw.destroyed || sink.destroyed;
    },
    get writableEnded() {
      return raw.writableEnded || sink.writableEnded;
    },
    write: (payload, onComplete) => sink.write(payload, onComplete),
    once: (event, listener) => (event === "drain" ? sink : raw).once(event, listener),
    off: (event, listener) => (event === "drain" ? sink : raw).off(event, listener),
    end: () => {
      if (!raw.destroyed) sink.end();
    },
  };
}
