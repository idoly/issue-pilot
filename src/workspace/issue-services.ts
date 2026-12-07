import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database, DatabaseReader } from "../db/client.ts";
import { issues, issueServiceScopes, environments, services, serviceDeployments, serviceRepositories } from "../db/schema.ts";
import { ENVIRONMENT_KINDS, isDevelopmentEnvironment } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { loadDeploymentRepositories } from "./deployment.ts";

type IssueScope = { id: string; serviceId: string; environmentId: string };
export type ServiceScopeChange = { before: string[]; serviceId: string; operation: "include" | "remove" };

export function proposedServiceIds({ before, serviceId, operation }: ServiceScopeChange): string[] {
  return operation === "include" ? [...new Set([...before, serviceId])] : before.filter((id) => id !== serviceId);
}

export function currentIssueScope(reader: DatabaseReader, issue: IssueScope) {
  const [current] = reader.select().from(issues).where(eq(issues.id, issue.id)).limit(1).all();
  if (!current || current.status === "resolved" || current.environmentId !== issue.environmentId || current.serviceId !== issue.serviceId) throw new Error("issue_scope_changed");
  return current;
}

export function setServiceIncluded(writer: Pick<Database, "insert" | "delete">, issueId: string, serviceId: string, included: boolean) {
  if (included) writer.insert(issueServiceScopes).values({ issueId, serviceId }).onConflictDoNothing().run();
  else
    writer
      .delete(issueServiceScopes)
      .where(and(eq(issueServiceScopes.issueId, issueId), eq(issueServiceScopes.serviceId, serviceId)))
      .run();
}

export function listEnvironmentServices(database: DatabaseReader, environmentId: string) {
  const [current] = database.select().from(environments).where(eq(environments.id, environmentId)).limit(1).all();
  const includeSources = isDevelopmentEnvironment(current?.kind);
  return database
    .select({ service: services, deployment: serviceDeployments, environment: environments })
    .from(serviceDeployments)
    .innerJoin(services, eq(services.id, serviceDeployments.serviceId))
    .innerJoin(environments, eq(environments.id, serviceDeployments.environmentId))
    .where(includeSources ? inArray(environments.kind, ENVIRONMENT_KINDS) : eq(serviceDeployments.environmentId, environmentId))
    .orderBy(asc(environments.key), asc(services.createdAt), asc(services.key))
    .all();
}
export function issueServiceIds(database: DatabaseReader, issue: IssueScope) {
  const extra = database.select().from(issueServiceScopes).where(eq(issueServiceScopes.issueId, issue.id)).orderBy(asc(issueServiceScopes.createdAt), asc(issueServiceScopes.serviceId)).all();
  return [...new Set([issue.serviceId, ...extra.map((row) => row.serviceId)])];
}
/** Repository URLs the Issue's entry and included services bind now, without the deployment and branch checks preparation makes. */
export function issueServiceRepositoryUrls(database: DatabaseReader, issue: IssueScope): Set<string> {
  const rows = database
    .select({ url: serviceRepositories.url })
    .from(serviceRepositories)
    .where(inArray(serviceRepositories.serviceId, issueServiceIds(database, issue)))
    .all();
  return new Set(rows.map((row) => row.url));
}
export function loadServiceRepositorySet(database: DatabaseReader, serviceIds: string[], environmentId: string) {
  const primary = loadDeploymentRepositories(database, { serviceId: serviceIds[0]!, environmentId });
  const repositories = [...primary.repositories];
  const byUrl = new Map(repositories.map((row) => [row.repository.url, row]));
  for (const serviceId of serviceIds.slice(1)) {
    const additional = loadDeploymentRepositories(database, { serviceId, environmentId });
    for (const row of additional.repositories) {
      const existing = byUrl.get(row.repository.url);
      if (existing && existing.baseBranch !== row.baseBranch) throw new DomainError("cross_service_repository_branch_conflict", "conflict");
      if (!existing) {
        byUrl.set(row.repository.url, row);
        repositories.push(row);
      }
    }
  }
  return { deployment: primary.deployment, repositories };
}
export function loadIssueDeployments(database: DatabaseReader, issue: IssueScope) {
  return loadServiceRepositorySet(database, issueServiceIds(database, issue), issue.environmentId);
}
export function participatingServices(database: DatabaseReader, issue: IssueScope) {
  const rows = database
    .select({ id: services.id, key: services.key, name: services.name })
    .from(issueServiceScopes)
    .innerJoin(services, eq(services.id, issueServiceScopes.serviceId))
    .where(eq(issueServiceScopes.issueId, issue.id))
    .all();
  return rows.filter((row) => row.id !== issue.serviceId).map(({ key, name }) => ({ key, name }));
}
