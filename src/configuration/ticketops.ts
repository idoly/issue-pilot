import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { DomainError } from "../domain/errors.ts";
import type { TicketOpsCredentials } from "./contracts.ts";

export function ticketOpsCredentials(input: { baseUrl?: unknown; token?: unknown }): TicketOpsCredentials {
  const raw = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  const url = URL.parse(raw);
  let path: string | undefined;
  try {
    if (url) path = decodeURIComponent(url.pathname);
  } catch {
    // Malformed escapes are not a valid site root.
  }
  if (!url || !path || raw.length > 2048 || !/^https:\/\//i.test(raw) || url.username || url.password || /[\s\\?#]|%2f|%5c/i.test(raw) || /(?:^|\/)api(?:\/|$)/i.test(path))
    throw new DomainError("invalid_ticketops_site", "bad_request");
  if (typeof input.token !== "string" || !/^[!-~]{1,4096}$/.test(input.token)) throw new DomainError("invalid_ticketops_token", "bad_request");
  return { baseUrl: url.href.replace(/\/+$/, ""), token: input.token };
}

export function ticketOpsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DomainError("invalid_ticketops_response", "upstream");
  return value as Record<string, unknown>;
}

/** All requests stay on this person's site. A pasted link or returned attachment URL never becomes a fetch target. */
export async function openTicketOps(credentials: TicketOpsCredentials, signal?: AbortSignal) {
  const api = credentials.baseUrl + "/api/";
  const get = (path: string, deadline = signal) => {
    deadline?.throwIfAborted();
    const url = new URL(path, api);
    if (!url.href.startsWith(api)) throw new DomainError("invalid_ticketops_url", "bad_request");
    return fetch(url, {
      headers: { Authorization: `Bearer ${credentials.token}`, "X-TicketOps-Client": "ticketops-collaboration/2026.12.15" },
      signal: deadline ?? null,
      redirect: "error",
    });
  };
  async function read(path: string, bytes: number = issuePilotConfig.limits.capability.resultBytes, deadline = signal) {
    try {
      const response = await get(path, deadline);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 403) throw new DomainError("ticketops_record_not_found", "not_found");
        if (response.status === 401) throw new DomainError("ticketops_identity_failed", "bad_request");
        throw new DomainError("ticketops_read_failed", "upstream");
      }
      const chunks: Uint8Array[] = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > bytes) throw new DomainError("ticketops_response_too_large", "upstream");
        chunks.push(chunk);
      }
      return ticketOpsObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("ticketops_read_failed", "upstream");
    }
  }
  const timeout = AbortSignal.timeout(issuePilotConfig.limits.ticketops.identityMs);
  const user = await read("users/current", issuePilotConfig.limits.ticketops.identityBytes, signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() => {
    throw new DomainError("ticketops_identity_failed", "bad_request");
  });
  if (
    typeof user.account_id !== "number" ||
    !Number.isSafeInteger(user.account_id) ||
    user.account_id <= 0 ||
    typeof user.display_name !== "string" ||
    !user.display_name.trim() ||
    !("person_id" in user) ||
    !Array.isArray(user.permissions) ||
    !Array.isArray(user.menu_keys) ||
    typeof user.source_system !== "string" ||
    !user.source_system.trim() ||
    user.source_system.trim().toLowerCase() === "header_fallback"
  )
    throw new DomainError("ticketops_identity_failed", "bad_request");
  return { read, get };
}
