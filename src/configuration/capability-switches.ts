import type { Database } from "../db/client.ts";
import { capabilitySwitches } from "../db/schema.ts";
import { CAPABILITY_KEYS } from "../domain/contracts.ts";

export function loadCapabilitySwitches(database: Pick<Database, "select">) {
  const rows = database.select().from(capabilitySwitches).all();
  if (rows.length !== CAPABILITY_KEYS.length || CAPABILITY_KEYS.some((key) => !rows.some((row) => row.key === key))) throw new Error("capability_switches_invalid");
  return CAPABILITY_KEYS.map((key) => rows.find((row) => row.key === key)!);
}

export function loadEnabledCapabilities(database: Pick<Database, "select">) {
  return loadCapabilitySwitches(database)
    .filter((row) => row.enabled)
    .map((row) => row.key);
}
