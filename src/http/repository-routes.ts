import { DomainError } from "../domain/errors.ts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { issuesAffectedByRepositoryChange } from "../configuration/impact.ts";
import { assertDevelopmentRepositoryUrls, assertNoOpenDevelopmentBindings } from "../configuration/service-deployments.ts";
import { repositories, serviceRepositories, services, serviceDeployments, environments } from "../db/schema.ts";
import { checkRevision, record, text } from "../domain/input.ts";
import { requireDeveloper, runIssueExclusive, type ApiRouteContext } from "./route-context.ts";
import type { ManagedRepository } from "./contracts.ts";

function repositoryInput(body: unknown) {
  const input = record(body);
  const name = text(input.name, "repository_name", 200);
  const url = text(input.url, "repository_url", 2048);
  const group = typeof input.group === "string" ? input.group.trim().toLowerCase() : "";
  if (!group || group.length > 64 || /\p{Cc}/u.test(group)) throw new DomainError("invalid_repository_group", "bad_request");
  if (/\s|\0/.test(url)) throw new DomainError("invalid_repository_url", "bad_request");
  if (url.startsWith("https://") || url.startsWith("ssh://")) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new DomainError("invalid_repository_url", "bad_request");
    }
    if (!parsed.hostname || parsed.password || parsed.search || parsed.hash || parsed.pathname === "/" || (url.startsWith("https://") && parsed.username))
      throw new DomainError("invalid_repository_url", "bad_request");
  } else if (!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^\s\0]+$/.test(url)) throw new DomainError("invalid_repository_url", "bad_request");
  return { name, url, group };
}

export function registerRepositoryRoutes(context: ApiRouteContext) {
  const { app, database, engine, runScopeExclusive } = context;

  app.get("/api/repositories", async (_request, _reply) => {
    return runScopeExclusive(async () => {
      const rows = await database.db.select().from(repositories).orderBy(asc(repositories.url));
      const uses = await database.db
        .select({ url: serviceRepositories.url, serviceKey: services.key, serviceName: services.name })
        .from(serviceRepositories)
        .innerJoin(services, eq(services.id, serviceRepositories.serviceId));
      return rows.map((row): ManagedRepository => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        services: uses.filter((use) => use.url === row.url).map(({ serviceKey, serviceName }) => ({ key: serviceKey, name: serviceName })),
      }));
    });
  });
  app.post("/api/repositories", async (request, reply) => {
    await requireDeveloper(database, request);
    const input = repositoryInput(request.body);
    const result = await runScopeExclusive(async () => {
      await requireDeveloper(database, request);
      const [saved] = await database.db.insert(repositories).values(input).returning();
      return { id: saved!.id };
    });
    return reply.code(201).send(result);
  });
  app.patch<{ Params: { id: string } }>("/api/repositories/:id", async (request) => {
    await requireDeveloper(database, request);
    const input = repositoryInput(request.body);
    return runScopeExclusive(async () => {
      await requireDeveloper(database, request);
      const [existing] = await database.db.select().from(repositories).where(eq(repositories.id, request.params.id)).limit(1);
      if (!existing) throw new DomainError("repository_not_found", "not_found");
      checkRevision(record(request.body).expectedRevision, existing.revision);
      if (existing.url === input.url) {
        if (existing.name === input.name && existing.group === input.group) return { ok: true };
        await database.db
          .update(repositories)
          .set({ name: input.name, group: input.group, revision: existing.revision + 1, updatedAt: new Date() })
          .where(eq(repositories.id, existing.id));
        return { ok: true };
      }
      const bindings = await database.db.select({ serviceId: serviceRepositories.serviceId }).from(serviceRepositories).where(eq(serviceRepositories.url, existing.url));
      const serviceIds = [...new Set(bindings.map((row) => row.serviceId))];
      if (serviceIds.length) {
        const development = await database.db
          .select({ id: serviceDeployments.id })
          .from(serviceDeployments)
          .innerJoin(environments, eq(environments.id, serviceDeployments.environmentId))
          .where(and(inArray(serviceDeployments.serviceId, serviceIds), eq(environments.kind, "dev")))
          .limit(1);
        if (development.length) assertDevelopmentRepositoryUrls([input.url]);
      }
      await assertNoOpenDevelopmentBindings(database.db, [existing.url]);
      const affected = await issuesAffectedByRepositoryChange(database.db, existing.url);
      return runIssueExclusive(
        engine,
        affected.map(({ id }) => id),
        async (reservation) => {
          for (const { id } of affected) await reservation.closeSession(id);
          await assertNoOpenDevelopmentBindings(database.db, [existing.url]);
          database.db.transaction((tx) => {
            const now = new Date();
            tx.update(repositories)
              .set({ ...input, revision: existing.revision + 1, updatedAt: now })
              .where(eq(repositories.id, existing.id))
              .run();
            if (serviceIds.length) {
              tx.update(services)
                .set({ revision: sql`${services.revision} + 1`, updatedAt: now })
                .where(inArray(services.id, serviceIds))
                .run();
              tx.update(serviceRepositories)
                .set({ updatedAt: now })
                .where(and(inArray(serviceRepositories.serviceId, serviceIds), eq(serviceRepositories.url, input.url)))
                .run();
            }
          });
          return { ok: true };
        },
      );
    });
  });
  app.delete<{ Params: { id: string } }>("/api/repositories/:id", async (request, reply) => {
    await requireDeveloper(database, request);
    await runScopeExclusive(async () => {
      await requireDeveloper(database, request);
      const [row] = await database.db.select().from(repositories).where(eq(repositories.id, request.params.id)).limit(1);
      if (!row) throw new DomainError("repository_not_found", "not_found");
      const [binding] = await database.db.select({ id: serviceRepositories.id }).from(serviceRepositories).where(eq(serviceRepositories.url, row.url)).limit(1);
      if (binding) throw new DomainError("repository_is_used_by_services", "conflict");
      await database.db.delete(repositories).where(eq(repositories.id, row.id));
    });
    return reply.code(204).send();
  });
}
