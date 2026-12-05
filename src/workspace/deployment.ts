import { and, asc, eq, sql } from "drizzle-orm";

import type { DatabaseReader } from "../db/client.ts";
import { serviceDeploymentRepositories, serviceDeployments, serviceRepositories, environments } from "../db/schema.ts";
import { DomainError } from "../domain/errors.ts";

// Deployment-shape conditions the operator corrects in configuration; never server failures.
function deploymentRefusal(code: string): DomainError {
  return new DomainError(code, "conflict");
}

export interface DeploymentRepository {
  repository: typeof serviceRepositories.$inferSelect;
  baseBranch: string;
}

export function loadDeploymentRepositories(
  database: DatabaseReader,
  input: { serviceId: string; environmentId: string },
): { deployment: typeof serviceDeployments.$inferSelect; repositories: DeploymentRepository[] } {
  const scope = database
    .select({ deployment: serviceDeployments, kind: environments.kind })
    .from(serviceDeployments)
    .innerJoin(environments, eq(environments.id, serviceDeployments.environmentId))
    .where(and(eq(serviceDeployments.serviceId, input.serviceId), eq(serviceDeployments.environmentId, input.environmentId)))
    .get();
  const repositories = database
    .select()
    .from(serviceRepositories)
    .where(eq(serviceRepositories.serviceId, input.serviceId))
    .orderBy(asc(serviceRepositories.createdAt), sql`${serviceRepositories}.rowid`)
    .all();
  const deployment = scope?.deployment;
  if (!deployment) throw deploymentRefusal("issue_service_deployment_not_found");
  let branchDeployment = deployment;
  if (scope.kind === "dev") {
    const production = database
      .select({ deployment: serviceDeployments })
      .from(serviceDeployments)
      .innerJoin(environments, eq(environments.id, serviceDeployments.environmentId))
      .where(and(eq(serviceDeployments.serviceId, input.serviceId), eq(environments.kind, "prod")))
      .get();
    if (!production) throw deploymentRefusal("development_production_deployment_required");
    branchDeployment = production.deployment;
  }
  if (!repositories.length) throw deploymentRefusal("selected_service_has_no_repository");

  const configured = database
    .select({ repository: serviceRepositories, baseBranch: serviceDeploymentRepositories.baseBranch })
    .from(serviceDeploymentRepositories)
    .innerJoin(serviceRepositories, eq(serviceRepositories.id, serviceDeploymentRepositories.repositoryId))
    .where(eq(serviceDeploymentRepositories.deploymentId, branchDeployment.id))
    .all();
  const branchByRepositoryId = new Map(configured.map(({ repository, baseBranch }) => [repository.id, baseBranch]));
  if (
    configured.length !== repositories.length ||
    configured.some(({ repository }) => repository.serviceId !== input.serviceId) ||
    repositories.some((repository) => !branchByRepositoryId.has(repository.id))
  )
    throw deploymentRefusal("deployment_repository_branches_invalid");

  return {
    deployment,
    repositories: repositories.map((repository) => ({ repository, baseBranch: branchByRepositoryId.get(repository.id)! })),
  };
}
