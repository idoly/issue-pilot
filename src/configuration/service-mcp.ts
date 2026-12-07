import { dbHubConnections, isGeneratedDbHubConnection } from "./dbhub.ts";
import { mcpServices, serviceDeployments } from "../db/schema.ts";
import type { Database } from "../db/client.ts";

type McpRow = typeof mcpServices.$inferSelect;

/** Service tools are enabled deployment-owned rows in scope; global rows (no deployment, no owner) serve application imports only. */
export function serviceMcpConnections<Row extends { enabled: boolean; deploymentId?: string | null }>(rows: readonly Row[], deploymentIds: readonly string[]): Row[] {
  const scope = new Set(deploymentIds);
  return rows.filter((row) => row.enabled && row.deploymentId != null && scope.has(row.deploymentId));
}

/** A credential owner's enabled personal connections; they join every Issue that person owns, in any environment. */
export function personalMcpConnections<Row extends { enabled: boolean; ownerSubject?: string | null }>(rows: readonly Row[], ownerSubject: string): Row[] {
  return rows.filter((row) => row.enabled && row.ownerSubject === ownerSubject);
}

/**
 * Read within the caller's configuration scope/snapshot. Generated DBHub connections are never persisted; their names
 * share one namespace with deployment and application rows, while personal rows are unique per owner only.
 */
export function loadMcpConnections(database: Pick<Database, "select">): McpRow[] {
  const connections = database.select().from(mcpServices).all();
  const deployments = database.select().from(serviceDeployments).all();
  return [
    ...connections,
    ...dbHubConnections(
      deployments,
      connections.filter((row) => row.ownerSubject == null),
    ),
  ];
}

/**
 * Pi registers a server's tools as mcp__<server>__<tool> and truncates long names with a hash, so a session names each
 * connection by a short slug of its configured name instead of its row id. Generated DBHub connections keep their
 * stable ids. A slug already used in the session gets the row id's first characters appended.
 */
export function mcpServerNames(rows: readonly Pick<McpRow, "id" | "name" | "transport" | "deploymentId">[]): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  // Pi treats "-" and "_" alike in namespaces, so compare normalised names.
  const key = (name: string) => name.replace(/-/g, "_");
  for (const row of rows) {
    const slug = isGeneratedDbHubConnection(row)
      ? row.id
      : row.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 24) || "mcp";
    const name = used.has(key(slug))
      ? `${slug}_${row.id
          .replace(/[^a-z0-9]/gi, "")
          .slice(0, 6)
          .toLowerCase()}`
      : slug;
    used.add(key(name));
    names.set(row.id, name);
  }
  return names;
}
