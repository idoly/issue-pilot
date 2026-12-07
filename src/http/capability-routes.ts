import { DomainError } from "../domain/errors.ts";
import { eq } from "drizzle-orm";
import { loadCapabilitySwitches } from "../configuration/capability-switches.ts";
import { capabilitySwitches } from "../db/schema.ts";
import { CAPABILITY_KEYS } from "../domain/contracts.ts";
import { choice, closedRecord } from "../domain/input.ts";
import { requireDeveloper, type ApiRouteContext } from "./route-context.ts";

export function registerCapabilityRoutes(context: ApiRouteContext) {
  const { app, database, runScopeExclusive } = context;

  app.get("/api/capabilities", async (_request, _reply) => {
    return runScopeExclusive(async () => loadCapabilitySwitches(database.db).map((row) => ({ key: row.key, enabled: row.enabled })));
  });
  app.patch<{ Params: { key: string } }>("/api/capabilities/:key", async (request) => {
    await requireDeveloper(database, request);
    const key = choice(request.params.key, "capability", CAPABILITY_KEYS);
    const input = closedRecord(request.body, ["enabled"], "invalid_capability_switch");
    if (typeof input.enabled !== "boolean") throw new DomainError("invalid_capability_switch", "bad_request");
    const enabled = input.enabled;
    // A switch is a round input of every Issue; running rounds keep the tools they started with.
    return runScopeExclusive(async () => {
      await requireDeveloper(database, request);
      const current = loadCapabilitySwitches(database.db).find((row) => row.key === key)!;
      if (current.enabled === enabled) return { key, enabled };
      await database.db.update(capabilitySwitches).set({ enabled, updatedAt: new Date() }).where(eq(capabilitySwitches.key, key));
      return { key, enabled };
    });
  });
}
