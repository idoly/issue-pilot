import type { FastifyRequest } from "fastify";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { personGitIdentity } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { requireCurrentUser, requireDeveloperUser, requireIssue, runIssueExclusive, type ApiRouteContext } from "./route-context.ts";

const sourceFileBodyLimit = issuePilotConfig.limits.sourceBrowser.fileBytes;

function headerValue(value: string | string[] | undefined, required = false): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && !value)) throw new DomainError("invalid_source_request", "bad_request");
  try {
    return decodeURIComponent(value);
  } catch {
    throw new DomainError("invalid_source_request", "bad_request");
  }
}

function booleanHeader(value: string | string[] | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const decoded = headerValue(value, true);
  if (decoded === "true") return true;
  if (decoded === "false") return false;
  throw new DomainError("invalid_source_request", "bad_request");
}

type SourceRequest = FastifyRequest<{ Params: { key: string } }>;
type GitRequest = FastifyRequest<{ Params: { key: string }; Body: { paths?: unknown } }>;
type Issue = Awaited<ReturnType<typeof requireIssue>>;

export function registerSourceBrowserRoutes(context: Pick<ApiRouteContext, "app" | "database" | "engine" | "sourceBrowser">): void {
  const { app, database, engine, sourceBrowser } = context;
  const register = (resource: string, operation: (issue: Issue, request: SourceRequest, signal: AbortSignal) => Promise<unknown>) => {
    app.get<{ Params: { key: string } }>(`/api/issues/:key/source/${resource}`, { logLevel: "silent" }, async (request, reply) => {
      const controller = new AbortController();
      const closed = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once("close", closed);
      try {
        await requireCurrentUser(database, request);
        const issue = requireIssue(database, request.params.key);
        return await operation(issue, request, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) {
          reply.hijack();
          return;
        }
        throw error;
      } finally {
        reply.raw.off("close", closed);
      }
    });
  };
  const repository = (request: SourceRequest) => headerValue(request.headers["x-issue-pilot-repository"], true);
  const relativePath = (request: SourceRequest, required = false) => headerValue(request.headers["x-issue-pilot-path"], required);
  const line = (request: SourceRequest) => {
    const value = headerValue(request.headers["x-issue-pilot-line"], true);
    if (!/^[1-9][0-9]*$/.test(value)) throw new DomainError("invalid_source_request", "bad_request");
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) throw new DomainError("invalid_source_request", "bad_request");
    return parsed;
  };

  register("repositories", (issue) => sourceBrowser.repositories(issue));
  register("tree", (issue, request) => sourceBrowser.tree(issue, repository(request), relativePath(request)));
  register("file", (issue, request) => sourceBrowser.file(issue, repository(request), relativePath(request, true)));
  // Code mutations belong to developers; the repository owner still enforces its own read-only policy.
  // The role, status and identity are re-read after the reservation because the wait can outlive them.
  // A resolved Issue keeps its released worktree metadata, so the route refuses it before any write.
  const mutate = async <T>(request: SourceRequest, operation: (issue: Issue, person: Awaited<ReturnType<typeof requireCurrentUser>>) => Promise<T>) => {
    await requireDeveloperUser(database, request);
    const issue = requireIssue(database, request.params.key);
    return runIssueExclusive(engine, [issue.id], async () => {
      const person = await requireDeveloperUser(database, request);
      const current = requireIssue(database, issue.key);
      if (current.status === "resolved") throw new DomainError("source_read_only", "forbidden");
      return operation(current, person);
    });
  };
  app.put<{ Params: { key: string }; Body: string }>(
    "/api/issues/:key/source/file",
    {
      logLevel: "silent",
      bodyLimit: sourceFileBodyLimit,
    },
    async (request, _reply) => {
      if (typeof request.body !== "string") throw new DomainError("invalid_source_request", "bad_request");
      return mutate(request, (issue) => sourceBrowser.writeFile(issue, repository(request), relativePath(request, true), request.body, headerValue(request.headers["x-issue-pilot-sha256"], true)));
    },
  );
  app.post<{ Params: { key: string }; Body: string }>("/api/issues/:key/source/file", { logLevel: "silent", bodyLimit: sourceFileBodyLimit }, (request) => {
    if (typeof request.body !== "string") throw new DomainError("invalid_source_request", "bad_request");
    return mutate(request, (issue) => sourceBrowser.createFile(issue, repository(request), relativePath(request, true), request.body));
  });
  app.post<{ Params: { key: string } }>("/api/issues/:key/source/directory", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) => sourceBrowser.createDirectory(issue, repository(request), relativePath(request, true))),
  );
  app.delete<{ Params: { key: string } }>("/api/issues/:key/source/path", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) => sourceBrowser.deletePath(issue, repository(request), relativePath(request, true), booleanHeader(request.headers["x-issue-pilot-recursive"], false))),
  );
  app.post<{ Params: { key: string } }>("/api/issues/:key/source/rename", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) =>
      sourceBrowser.renamePath(
        issue,
        repository(request),
        relativePath(request, true),
        headerValue(request.headers["x-issue-pilot-destination"], true),
        booleanHeader(request.headers["x-issue-pilot-overwrite"], false),
      ),
    ),
  );
  const gitPaths = (request: GitRequest) => {
    const paths = request.body?.paths;
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) throw new DomainError("invalid_source_request", "bad_request");
    return paths as string[];
  };
  app.post<{ Params: { key: string }; Body: { paths?: unknown } }>("/api/issues/:key/source/stage", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) => sourceBrowser.stage(issue, repository(request), gitPaths(request))),
  );
  app.post<{ Params: { key: string }; Body: { paths?: unknown } }>("/api/issues/:key/source/unstage", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) => sourceBrowser.unstage(issue, repository(request), gitPaths(request))),
  );
  app.post<{ Params: { key: string }; Body: { paths?: unknown } }>("/api/issues/:key/source/discard", { logLevel: "silent" }, (request) =>
    mutate(request, (issue) => sourceBrowser.discard(issue, repository(request), gitPaths(request))),
  );
  app.post<{ Params: { key: string }; Body: { message?: unknown } }>("/api/issues/:key/source/commit", { logLevel: "silent" }, (request) =>
    mutate(request, (issue, person) => sourceBrowser.createCommit(issue, repository(request), typeof request.body?.message === "string" ? request.body.message : "", personGitIdentity(person))),
  );
  register("search", (issue, request, signal) =>
    sourceBrowser.search(issue, repository(request), headerValue(request.headers["x-issue-pilot-query"], true), {
      signal,
      caseSensitive: booleanHeader(request.headers["x-issue-pilot-case-sensitive"], true),
      wordMatch: booleanHeader(request.headers["x-issue-pilot-word-match"], false),
    }),
  );
  register("blame", (issue, request) => sourceBrowser.blame(issue, repository(request), relativePath(request, true), line(request)));
  const historyCursor = (request: SourceRequest) => {
    const revision = headerValue(request.headers["x-issue-pilot-revision"]),
      offset = headerValue(request.headers["x-issue-pilot-offset"]);
    if (!revision && !offset) return undefined;
    if (!/^[1-9][0-9]*$/.test(offset)) throw new DomainError("invalid_source_history_cursor", "bad_request");
    return { revision, offset: Number(offset) };
  };
  register("history", (issue, request, signal) => sourceBrowser.history(issue, repository(request), relativePath(request), historyCursor(request), signal));
  register("commit", (issue, request) => sourceBrowser.commit(issue, repository(request), headerValue(request.headers["x-issue-pilot-revision"], true), relativePath(request)));
  register("commit-file", (issue, request) => sourceBrowser.commitFile(issue, repository(request), headerValue(request.headers["x-issue-pilot-revision"], true), relativePath(request, true)));
  register("diff", (issue, request) => sourceBrowser.diff(issue, repository(request), relativePath(request), booleanHeader(request.headers["x-issue-pilot-staged"], false)));
  register("diff-file", (issue, request) => sourceBrowser.diffFile(issue, repository(request), relativePath(request, true), booleanHeader(request.headers["x-issue-pilot-staged"], false)));
  register("issue-diff", (issue, request) => sourceBrowser.issueDiff(issue, repository(request)));
  register("issue-diff-file", (issue, request) => sourceBrowser.issueDiffFile(issue, repository(request), relativePath(request, true)));
}
