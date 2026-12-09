import { loadMcpConnections } from "../configuration/service-mcp.ts";
import { and, eq } from "drizzle-orm";
import { environments, mcpServices, serviceDeployments, services } from "../db/schema.ts";
import { inspectMcp, type McpConfiguration } from "../mcp/client.ts";
import { parseMcpConfiguration, parseMcpImport, publicMcpUrl } from "../configuration/mcp.ts";
import { errorDiagnostic, isClassifiedOwnerFailure } from "../diagnostics.ts";
import { constraintFailure } from "../db/constraints.ts";
import { DomainError } from "../domain/errors.ts";
import { record, text } from "../domain/input.ts";
import { requireAdmin, requireCurrentUser, requireDeveloper, type ApiRouteContext } from "./route-context.ts";
type McpRow = typeof mcpServices.$inferSelect;
type IdentityRequest = Parameters<typeof requireAdmin>[1];
type DeploymentLabel = { serviceKey: string; serviceName: string; environmentKey: string };
const project = (row: McpRow, deployment?: DeploymentLabel) => ({
  id: row.id,
  name: row.name,
  url: publicMcpUrl(row.url),
  transport: row.transport,
  enabled: row.enabled,
  credentialConfigured: row.transport === "stdio" ? Boolean(row.stdio) : Boolean(row.authorization || new URL(row.url).search),
  deploymentId: row.deploymentId,
  // The service and environment a deployment row serves, named as configuration pages name them.
  service: deployment ?? null,
});
const unchanged = (current: McpRow, input: ReturnType<typeof parseMcpConfiguration>) =>
  Object.entries(input).every(([key, value]) => (key === "stdio" ? JSON.stringify(current.stdio) === JSON.stringify(value) : current[key as keyof typeof input] === value));

/**
 * One MCP connection concept with three scopes. Deployment rows are service tools for Issues whose entry or included
 * services own the deployment; personal rows (owner_subject) are tools in every Issue whose credential owner is that
 * user; rows with neither serve application imports such as DingTalk only. Writes never reserve Issues: each Issue's
 * next round reads the change through its round inputs, and a running round keeps the connections it started with.
 */
export function registerMcpRoutes(context: Pick<ApiRouteContext, "app" | "database" | "runScopeExclusive">) {
  const { app, database, runScopeExclusive } = context;
  const requireService = (id: string) => {
    const row = loadMcpConnections(database.db).find((connection) => connection.id === id && connection.ownerSubject == null);
    if (!row) throw new DomainError("mcp_service_not_found", "not_found");
    return row;
  };
  // Global rows carry shared credentials and may launch host processes, so they stay admin-only. Deployment rows are
  // service configuration, which developers manage; they are remote only, since a developer cannot launch host processes.
  const authorizeScope = async (request: IdentityRequest, deploymentId: unknown) => {
    if (deploymentId == null) await requireAdmin(database, request);
    else await requireDeveloper(database, request);
  };
  const assertRemote = (transport: McpRow["transport"]) => {
    if (transport === "stdio") throw new DomainError("mcp_stdio_not_allowed", "bad_request");
  };
  const deploymentLabels = () =>
    new Map(
      database.db
        .select({ id: serviceDeployments.id, serviceKey: services.key, serviceName: services.name, environmentKey: environments.key })
        .from(serviceDeployments)
        .innerJoin(services, eq(services.id, serviceDeployments.serviceId))
        .innerJoin(environments, eq(environments.id, serviceDeployments.environmentId))
        .all()
        .map(({ id, ...label }) => [id, label]),
    );
  // A deployment row names its service and environment; the deployment must exist.
  const requireDeployment = (serviceKey: unknown, environmentKey: unknown) => {
    const service = text(serviceKey, "mcp_service", 100);
    const environment = text(environmentKey, "mcp_environment", 100);
    const match = [...deploymentLabels()].find(([, label]) => label.serviceKey === service && label.environmentKey === environment);
    if (!match) throw new DomainError("service_deployment_not_found", "not_found");
    return match[0];
  };
  const requireEditable = async (request: IdentityRequest, id: string) => {
    const current = requireService(id);
    await authorizeScope(request, current.deploymentId);
    return current;
  };
  const mutate = <T>(operation: () => T) => {
    try {
      return operation();
    } catch (error) {
      // A DomainError already carries its stable code.
      if (error instanceof DomainError) throw error;
      // Connection names are unique per owner; the database boundary reports which constraint failed first, before
      // the generic classified-failure rethrow can turn it into `conflict`.
      if (constraintFailure(error)?.code === "conflict") throw new DomainError("mcp_name_conflict", "conflict", { cause: error });
      if (isClassifiedOwnerFailure(error)) throw error;
      app.log.error(errorDiagnostic(error));
      throw new DomainError("mcp_configuration_save_failed", "internal");
    }
  };
  const test = async (configuration: McpConfiguration) => {
    try {
      return { tools: await inspectMcp(configuration) };
    } catch (error) {
      // The MCP owner classifies its stable mcp_* failures as upstream; those are logged once by the global handler.
      if (error instanceof DomainError && error.category === "upstream") throw error;
      app.log.error({ code: "mcp_connection_failed" }, "mcp_connection_test_failed");
      throw new DomainError("mcp_connection_failed", "upstream");
    }
  };

  app.get("/api/mcp-services", async (_request, _reply) => {
    return runScopeExclusive(async () => {
      const labels = deploymentLabels();
      return loadMcpConnections(database.db)
        .filter((row) => row.ownerSubject == null)
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id))
        .map((row) => project(row, row.deploymentId ? labels.get(row.deploymentId) : undefined));
    });
  });
  app.get<{ Params: { id: string } }>("/api/mcp-services/:id/configuration", { logLevel: "silent" }, async (request, _reply) => {
    return runScopeExclusive(async () => {
      await requireAdmin(database, request);
      const row = requireService(request.params.id);
      const configuration =
        row.transport === "stdio"
          ? { ...(row.stdio ?? { type: "stdio" }) }
          : { url: row.url, ...(row.transport === "sse" ? { type: "sse" } : {}), ...(row.authorization ? { headers: { Authorization: row.authorization } } : {}) };
      return { mcpServers: { [row.name]: { ...configuration, ...(!row.enabled ? { enabled: false } : {}) } } };
    });
  });
  app.post("/api/mcp-services", { logLevel: "silent" }, async (request, reply) => {
    // serviceKey and environmentKey bind the row to that deployment; without them it is an application row.
    const { serviceKey, environmentKey, ...body } = record(request.body);
    const requested = serviceKey ?? environmentKey;
    await authorizeScope(request, requested);
    const result = await runScopeExclusive(async () => {
      await authorizeScope(request, requested);
      const deploymentId = requested == null ? null : requireDeployment(serviceKey, environmentKey);
      const input = parseMcpConfiguration(body);
      if (deploymentId) assertRemote(input.transport);
      return mutate(() =>
        database.db.transaction((transaction) => {
          const [row] = transaction
            .insert(mcpServices)
            .values({ ...input, deploymentId })
            .returning()
            .all();
          loadMcpConnections(transaction);
          return project(row!, deploymentId ? deploymentLabels().get(deploymentId) : undefined);
        }),
      );
    });
    return reply.code(201).send(result);
  });
  app.post("/api/mcp-services/import", { logLevel: "silent" }, async (request, reply) => {
    await requireAdmin(database, request);
    const result = await runScopeExclusive(async () => {
      await requireAdmin(database, request);
      const inputs = parseMcpImport(request.body);
      return mutate(() =>
        database.db.transaction((transaction) => {
          const rows = transaction.insert(mcpServices).values(inputs).returning().all();
          loadMcpConnections(transaction);
          return rows.map((row) => project(row));
        }),
      );
    });
    return reply.code(201).send(result);
  });
  // Admins edit global rows and developers deployment rows; requireEditable decides once the row is known.
  app.patch<{ Params: { id: string } }>("/api/mcp-services/:id", { logLevel: "silent" }, async (request) => {
    await requireCurrentUser(database, request);
    return runScopeExclusive(async () => {
      const current = await requireEditable(request, request.params.id);
      const input = "mcpServers" in record(request.body) ? parseMcpImport(request.body, current)[0]! : parseMcpConfiguration(request.body, current);
      if (current.deploymentId) assertRemote(input.transport);
      const label = current.deploymentId ? deploymentLabels().get(current.deploymentId) : undefined;
      if (unchanged(current, input)) return project(current, label);
      return mutate(() =>
        database.db.transaction((transaction) => {
          const [row] = transaction
            .update(mcpServices)
            .set({ ...input, updatedAt: new Date() })
            .where(eq(mcpServices.id, current.id))
            .returning()
            .all();
          loadMcpConnections(transaction);
          return project(row!, label);
        }),
      );
    });
  });
  app.delete<{ Params: { id: string } }>("/api/mcp-services/:id", async (request, reply) => {
    await requireCurrentUser(database, request);
    await runScopeExclusive(async () => {
      const current = await requireEditable(request, request.params.id);
      mutate(() => database.db.delete(mcpServices).where(eq(mcpServices.id, current.id)).run());
    });
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/mcp-services/:id/test", { logLevel: "silent" }, async (request, _reply) => {
    await requireCurrentUser(database, request);
    const configuration: McpConfiguration = await runScopeExclusive(async () => {
      const row = requireService(request.params.id);
      // Testing a global or stdio connection uses shared credentials or launches a host process: administrators only.
      if (row.deploymentId == null || row.transport === "stdio") await requireAdmin(database, request);
      else await requireDeveloper(database, request);
      return row;
    });
    return test(configuration);
  });

  // Personal connections: every active user manages their own, remote only, and never sees another user's rows.
  const requirePersonal = (subject: string, id: string) => {
    const [row] = database.db
      .select()
      .from(mcpServices)
      .where(and(eq(mcpServices.id, id), eq(mcpServices.ownerSubject, subject)))
      .limit(1)
      .all();
    if (!row) throw new DomainError("mcp_service_not_found", "not_found");
    return row;
  };
  app.get("/api/me/mcp-services", async (request, _reply) => {
    const { subject } = await requireCurrentUser(database, request);
    return database.db
      .select()
      .from(mcpServices)
      .where(eq(mcpServices.ownerSubject, subject))
      .all()
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((row) => project(row));
  });
  // The owner reads their own connection back, credential included, so editing shows what is stored.
  app.get<{ Params: { id: string } }>("/api/me/mcp-services/:id/configuration", { logLevel: "silent" }, async (request) => {
    const { subject } = await requireCurrentUser(database, request);
    const [row] = database.db
      .select()
      .from(mcpServices)
      .where(and(eq(mcpServices.id, request.params.id), eq(mcpServices.ownerSubject, subject)))
      .limit(1)
      .all();
    if (!row) throw new DomainError("mcp_service_not_found", "not_found");
    const configuration =
      row.transport === "stdio"
        ? { ...(row.stdio ?? { type: "stdio" }) }
        : { url: row.url, ...(row.transport === "sse" ? { type: "sse" } : {}), ...(row.authorization ? { headers: { Authorization: row.authorization } } : {}) };
    return { mcpServers: { [row.name]: { ...configuration, ...(!row.enabled ? { enabled: false } : {}) } } };
  });
  app.post("/api/me/mcp-services", { logLevel: "silent" }, async (request, reply) => {
    const result = await runScopeExclusive(async () => {
      const { subject } = await requireCurrentUser(database, request);
      const input = parseMcpConfiguration(request.body, undefined, { personal: true });
      assertRemote(input.transport);
      return mutate(() => {
        const [row] = database.db
          .insert(mcpServices)
          .values({ ...input, ownerSubject: subject })
          .returning()
          .all();
        return project(row!);
      });
    });
    return reply.code(201).send(result);
  });
  app.patch<{ Params: { id: string } }>("/api/me/mcp-services/:id", { logLevel: "silent" }, async (request) =>
    runScopeExclusive(async () => {
      const { subject } = await requireCurrentUser(database, request);
      const current = requirePersonal(subject, request.params.id);
      const input = parseMcpConfiguration(request.body, current, { personal: true });
      assertRemote(input.transport);
      if (unchanged(current, input)) return project(current);
      return mutate(() => {
        const [row] = database.db
          .update(mcpServices)
          .set({ ...input, updatedAt: new Date() })
          .where(eq(mcpServices.id, current.id))
          .returning()
          .all();
        return project(row!);
      });
    }),
  );
  app.delete<{ Params: { id: string } }>("/api/me/mcp-services/:id", async (request, reply) => {
    await runScopeExclusive(async () => {
      const { subject } = await requireCurrentUser(database, request);
      const current = requirePersonal(subject, request.params.id);
      mutate(() => database.db.delete(mcpServices).where(eq(mcpServices.id, current.id)).run());
    });
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/api/me/mcp-services/:id/test", { logLevel: "silent" }, async (request, _reply) => {
    const configuration: McpConfiguration = await runScopeExclusive(async () => {
      const { subject } = await requireCurrentUser(database, request);
      return requirePersonal(subject, request.params.id);
    });
    return test(configuration);
  });
}
