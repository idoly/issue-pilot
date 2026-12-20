import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database, DatabaseReader } from "../db/client.ts";
import { issueRepositories, issues, issueServiceScopes, issueWorkspaces, environments, services, serviceDeployments, serviceRepositories } from "../db/schema.ts";
import { ENVIRONMENT_KINDS, isDevelopmentEnvironment } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { loadDeploymentRepositories, type DeploymentRepository } from "./deployment.ts";

type IssueScope = { id: string; serviceId: string; environmentId: string };
type ServiceChange = { operation: "include"; repositories?: string[] } | { operation: "remove" };
export type ServiceScopeChange = { before: string[]; serviceId: string } & ({ operation: "include"; selection: { alias: string; url: string; baseBranch: string }[] } | { operation: "remove" });

function proposedServiceIds({ before, serviceId, operation }: ServiceScopeChange): string[] {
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
export function selectedRepositoryUrls(database: DatabaseReader, issueId: string) {
  const recorded = database.select({ url: issueRepositories.url }).from(issueRepositories).where(eq(issueRepositories.issueId, issueId)).all();
  return new Set(recorded.map(({ url }) => url));
}

/** Pin exactly the requested aliases before the first wait, including their configured baseline. */
function repositorySelection(database: DatabaseReader, serviceId: string, environmentId: string, aliases: string[] = []) {
  if (!aliases.length) return [];
  const { repositories } = loadDeploymentRepositories(database, { serviceId, environmentId });
  const byAlias = new Map(repositories.map((row) => [row.repository.alias, row]));
  return [...new Set(aliases)].map((alias) => {
    const row = byAlias.get(alias);
    if (!row) throw new Error("workspace_repository_not_found");
    return { alias, url: row.repository.url, baseBranch: row.baseBranch };
  });
}

/** A repeated include is a no-op unless the previous attempt left the runtime unready. */
export function planServiceChange(database: DatabaseReader, issue: IssueScope, serviceId: string, input: ServiceChange): ServiceScopeChange | undefined {
  const before = issueServiceIds(database, issue);
  if (input.operation === "remove") {
    if (serviceId === issue.serviceId) throw new Error("entry_service_cannot_be_removed");
    return before.includes(serviceId) ? { before, serviceId, operation: "remove" } : undefined;
  }
  const selection = repositorySelection(database, serviceId, issue.environmentId, input.repositories);
  const selected = selectedRepositoryUrls(database, issue.id);
  const changed = !before.includes(serviceId) || selection.some((row) => !selected.has(row.url));
  if (!changed && database.select({ ready: issueWorkspaces.runtimeReady }).from(issueWorkspaces).where(eq(issueWorkspaces.issueId, issue.id)).get()?.ready) return undefined;
  return { before, serviceId, operation: "include", selection };
}

/** Service membership grants a catalog, not a checkout. Re-resolve the proposal at commit. */
export function loadIssueDeployments(database: DatabaseReader, issue: IssueScope, change?: ServiceScopeChange) {
  const serviceIds = change ? proposedServiceIds(change) : issueServiceIds(database, issue);
  if (serviceIds[0] !== issue.serviceId) throw new Error("issue_scope_changed");
  const deployments = serviceIds.map((serviceId) => loadDeploymentRepositories(database, { serviceId, environmentId: issue.environmentId }));
  const selected = selectedRepositoryUrls(database, issue.id);
  if (change?.operation === "include") {
    const target = deployments.find(({ deployment }) => deployment.serviceId === change.serviceId)!;
    const byAlias = new Map(target.repositories.map((row) => [row.repository.alias, row]));
    for (const { alias, url, baseBranch } of change.selection) {
      const current = byAlias.get(alias);
      if (current?.repository.url !== url || current.baseBranch !== baseBranch) throw new DomainError("issue_repository_configuration_changed", "conflict");
      selected.add(url);
    }
  }
  const byUrl = new Map<string, DeploymentRepository>();
  for (const { repositories } of deployments) {
    for (const row of repositories) {
      const { url } = row.repository;
      if (!selected.has(url)) continue;
      const existing = byUrl.get(url);
      if (existing && existing.baseBranch !== row.baseBranch) throw new DomainError("cross_service_repository_branch_conflict", "conflict");
      if (!existing) byUrl.set(url, row);
    }
  }
  return { repositories: [...byUrl.values()] };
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
