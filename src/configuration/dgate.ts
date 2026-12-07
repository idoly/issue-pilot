import { eq } from "drizzle-orm";
import type { Database, DatabaseReader } from "../db/client.ts";
import { applicationSettings, type userCredentials } from "../db/schema.ts";
import { DGATE_ENDPOINTS, type DgateEndpoint } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { record, text } from "../domain/input.ts";
import type { McpConfiguration } from "../mcp/client.ts";
import { dgateMcpConfiguration } from "../mcp/dgate.ts";

type PersonalCredentials = Pick<typeof userCredentials.$inferSelect, "dgateEndpoint" | "dgateToken">;

/**
 * A personal Dgate group is complete or absent: one listed regional endpoint, exactly as written, and its access token
 * (visible ASCII, no spaces; the application adds "Bearer "). Writes refuse anything else, so stored groups are either
 * complete or empty.
 */
export function parseDgateCredentials(value: unknown): { endpoint: DgateEndpoint; token: string } {
  const input = record(value);
  const endpoint = DGATE_ENDPOINTS.find((candidate) => candidate.url === input.endpoint)?.url;
  if (!endpoint) throw new DomainError("invalid_dgate_endpoint", "bad_request");
  const token = text(input.token, "dgate_token", 4096);
  if (!/^[!-~]+$/.test(token)) throw new DomainError("invalid_dgate_token", "bad_request");
  return { endpoint, token };
}

/** The projection settings pages may see: never the token. */
export function dgateCredentialStatus(credentials?: PersonalCredentials): { dgateConfigured: boolean; dgateEndpoint?: string } {
  return credentials?.dgateEndpoint && credentials.dgateToken ? { dgateConfigured: true, dgateEndpoint: credentials.dgateEndpoint } : { dgateConfigured: false };
}

/**
 * The application-owned Dgate MCP connection of a credential owner, or none when they hold no group. A stored group is
 * parsed again before use, so a row changed outside the API can fail the round but never send the token to another
 * endpoint.
 */
export function dgateConnection(credentials?: PersonalCredentials): McpConfiguration | undefined {
  if (!credentials || (!credentials.dgateEndpoint && !credentials.dgateToken)) return undefined;
  const { endpoint, token } = parseDgateCredentials({ endpoint: credentials.dgateEndpoint, token: credentials.dgateToken });
  return dgateMcpConfiguration(endpoint, token);
}

/** The global switch; off until an administrator enables it. It is a round input, not a hot parameter. */
export function loadDgateEnabled(reader: DatabaseReader): boolean {
  const [row] = reader.select({ enabled: applicationSettings.dgateEnabled }).from(applicationSettings).where(eq(applicationSettings.id, 1)).limit(1).all();
  return row?.enabled ?? false;
}

export function saveDgateEnabled(database: Pick<Database, "insert">, enabled: boolean): void {
  database
    .insert(applicationSettings)
    .values({ id: 1, dgateEnabled: enabled })
    .onConflictDoUpdate({ target: applicationSettings.id, set: { dgateEnabled: enabled } })
    .run();
}
