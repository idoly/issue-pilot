import { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import { errorDiagnostic } from "../diagnostics.ts";

/** A successful read that takes at least this long is logged as slow. */
const slowRequestMs = 1000;

/**
 * Fastify's request lifecycle logging, reduced to one line per request an operator needs: a response error, a status
 * of 400 or more, any method other than GET/HEAD, or a slow non-SSE read. Fastify's default writes an incoming and a
 * completed line for every request, which buried the application's own lines. The line goes through the reply's
 * logger, so routes registered with logLevel "silent" stay out of the log.
 */
export class RequestLogController extends LogController {
  override incomingRequest(): void {}

  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply): void {
    if (this.isLogDisabled(request)) return;
    const responseTime = reply.elapsedTime;
    // EventSource asks for text/event-stream; such a stream is open for the whole page visit, so its duration is not slowness.
    const slow = responseTime >= slowRequestMs && !request.headers.accept?.includes("text/event-stream");
    if (!error && reply.statusCode < 400 && (request.method === "GET" || request.method === "HEAD") && !slow) return;
    // The matched pattern keeps Issue keys and other parameters out; an unmatched request logs its path without the query.
    const line = { method: request.method, route: request.routeOptions.url ?? request.url.split("?", 1)[0], statusCode: reply.statusCode, responseTime: Math.round(responseTime) };
    if (error) reply.log.error({ ...line, err: errorDiagnostic(error) }, "request errored");
    else reply.log.info(line, "request completed");
  }
}
