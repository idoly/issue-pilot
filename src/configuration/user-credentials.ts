import { eq, getColumns } from "drizzle-orm";
import { parseDmsConnectionConfiguration, parseSlsConnectionConfiguration } from "../capabilities/registry.ts";
import type { Database, DatabaseReader } from "../db/client.ts";
import { credentialOwnerSubject, type CapabilityName, type DeploymentConfig, type StoredDeploymentConfig, type DmsCredentials, type SlsCredentials } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { applicationSettings, issues, subjects, userCredentials } from "../db/schema.ts";

export async function loadIssueCredentialOwner(database: Database, issueId: string) {
  const [issue] = await database.select().from(issues).where(eq(issues.id, issueId)).limit(1);
  if (!issue) throw new Error("issue_not_found");
  return issueCredentialOwner(database, issue);
}

// TicketOps belongs only to the importing caller. Keep the token out of Agent round inputs.
const { ticketops: _ticketops, ...roundCredentials } = getColumns(userCredentials);

/** The active credential owner of an Issue row and their personal credentials, read synchronously within the caller's snapshot. */
export function issueCredentialOwner(reader: DatabaseReader, issue: Pick<typeof issues.$inferSelect, "reporterSubject" | "assigneeSubject">) {
  const subject = credentialOwnerSubject(issue);
  const [user] = reader.select().from(subjects).where(eq(subjects.subject, subject)).limit(1).all();
  if (!user?.active) throw new Error("issue_credential_owner_inactive");
  const [credentials] = reader.select(roundCredentials).from(userCredentials).where(eq(userCredentials.subject, subject)).limit(1).all();
  return { user, credentials };
}

type CredentialGroup<Value> = { ok: true; value: Value } | { ok: false; error: string };
type PersonalCredentials = Omit<typeof userCredentials.$inferSelect, "ticketops">;
type ConfiguredCapabilities = Pick<StoredDeploymentConfig, "dms" | "sls">;
export type SharedCredentials = { dms?: DmsCredentials | null; sls?: SlsCredentials | null };

/** The shared application group, read by scope resolution, execution and the settings page alike. */
export function loadSharedCapabilityCredentials(database: DatabaseReader): SharedCredentials {
  const [row] = database
    .select({ dms: applicationSettings.sharedDmsCredentials, sls: applicationSettings.sharedSlsCredentials })
    .from(applicationSettings)
    .where(eq(applicationSettings.id, 1))
    .limit(1)
    .all();
  return { dms: row?.dms ?? null, sls: row?.sls ?? null };
}

export interface SharedCredentialStatus {
  configured: boolean;
  /** DMS connections expose their URL; SLS has no displayable field. */
  url?: string;
  authorization?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  revision: number;
}

function sharedRevisionColumn(kind: CapabilityName) {
  return kind === "dms" ? applicationSettings.sharedDmsRevision : applicationSettings.sharedSlsRevision;
}

export async function loadSharedCredentialStatus(database: Pick<Database, "select">, kind: CapabilityName): Promise<SharedCredentialStatus> {
  const [row] = await database
    .select({ dms: applicationSettings.sharedDmsCredentials, sls: applicationSettings.sharedSlsCredentials, revision: sharedRevisionColumn(kind) })
    .from(applicationSettings)
    .where(eq(applicationSettings.id, 1))
    .limit(1);
  const revision = row?.revision ?? 0;
  return kind === "dms"
    ? { configured: Boolean(row?.dms?.url && row.dms.authorization), url: row?.dms?.url ?? "", authorization: row?.dms?.authorization ?? "", revision }
    : {
        configured: Boolean(row?.sls?.accessKeyId && row.sls.accessKeySecret),
        accessKeyId: row?.sls?.accessKeyId ?? "",
        accessKeySecret: row?.sls?.accessKeySecret ?? "",
        revision,
      };
}

type SharedCredentialValues = Pick<typeof applicationSettings.$inferInsert, "sharedDmsCredentials" | "sharedSlsCredentials">;

/** Parse a shared credential group once; the route only validates the update envelope. */
export function parseSharedCredentialUpdate(kind: CapabilityName, update: unknown): SharedCredentialValues {
  return kind === "dms" ? { sharedDmsCredentials: parseDmsConnectionConfiguration(update) } : { sharedSlsCredentials: parseSlsConnectionConfiguration(update) };
}

export function clearSharedCredentialUpdate(kind: CapabilityName): SharedCredentialValues {
  return kind === "dms" ? { sharedDmsCredentials: null } : { sharedSlsCredentials: null };
}

/** Store a parsed shared group and advance its own revision; the caller checked the expected revision first. */
export async function saveSharedCredentialUpdate(database: Database, kind: CapabilityName, values: SharedCredentialValues): Promise<number> {
  const [existing] = await database
    .select({ revision: sharedRevisionColumn(kind) })
    .from(applicationSettings)
    .where(eq(applicationSettings.id, 1))
    .limit(1);
  const revision = (existing?.revision ?? 0) + 1;
  const next = { ...values, [kind === "dms" ? "sharedDmsRevision" : "sharedSlsRevision"]: revision };
  database
    .insert(applicationSettings)
    .values({ id: 1, ...next })
    .onConflictDoUpdate({ target: applicationSettings.id, set: next })
    .run();
  return revision;
}

/** Current revision of one shared group; it advances with every saved change to that group. */
export function loadSharedCredentialRevision(database: DatabaseReader, kind: CapabilityName): number {
  const [row] = database
    .select({ revision: sharedRevisionColumn(kind) })
    .from(applicationSettings)
    .where(eq(applicationSettings.id, 1))
    .limit(1)
    .all();
  return row?.revision ?? 0;
}

/**
 * Completeness is one fact shared by selection, execution and status projection.
 * An incomplete personal group fails; it never falls back to the shared group.
 */
function dmsCredentialGroup(credentials?: PersonalCredentials, shared?: DmsCredentials | null): CredentialGroup<DmsCredentials> {
  const url = credentials?.productionDmsUrl,
    authorization = credentials?.productionDmsAuthorization;
  if (Boolean(url) !== Boolean(authorization)) return { ok: false, error: "personal_dms_credentials_incomplete" };
  const selected = url && authorization ? { url, authorization } : shared;
  if (!selected?.url || !selected.authorization) return { ok: false, error: "dms_credentials_not_configured" };
  return { ok: true, value: selected };
}

function slsCredentialGroup(credentials?: PersonalCredentials, shared?: SlsCredentials | null): CredentialGroup<SlsCredentials> {
  const accessKeyId = credentials?.productionSlsAccessKeyId,
    accessKeySecret = credentials?.productionSlsAccessKeySecret;
  if (Boolean(accessKeyId) !== Boolean(accessKeySecret)) return { ok: false, error: "personal_sls_credentials_incomplete" };
  const selected = accessKeyId && accessKeySecret ? { accessKeyId, accessKeySecret } : shared;
  if (!selected?.accessKeyId || !selected.accessKeySecret) return { ok: false, error: "sls_credentials_not_configured" };
  return { ok: true, value: selected };
}

export function selectDmsCredentials(credentials?: PersonalCredentials, shared?: DmsCredentials | null): DmsCredentials {
  const group = dmsCredentialGroup(credentials, shared);
  // Missing or incomplete credentials are the caller's configuration to correct, never a reason to switch identity.
  if (!group.ok) throw new DomainError(group.error, "bad_request");
  return group.value;
}

export interface ResolvedIssueCapabilities {
  configuration: DeploymentConfig;
  /** The selection failure for one capability; other capabilities remain usable. */
  errors: Partial<Record<CapabilityName, string>>;
}

/**
 * Resolve each configured capability independently so a missing DMS group does not discard SLS.
 * A failed group stays an error for that capability and is surfaced only when it is selected.
 */
export function resolveIssueCapabilities(configuration: ConfiguredCapabilities, credentials?: PersonalCredentials, shared: SharedCredentials = {}): ResolvedIssueCapabilities {
  // Keep the configured scope even when its credential group fails: the target stays visible so
  // service_query can report the actionable credential error instead of hiding the capability.
  const resolved: DeploymentConfig = { ...(configuration as DeploymentConfig) };
  const errors: Partial<Record<CapabilityName, string>> = {};
  if (configuration.dms) {
    const group = dmsCredentialGroup(credentials, shared.dms);
    if (group.ok) resolved.dms = { databases: configuration.dms.databases, ...group.value };
    else errors.dms = group.error;
  }
  if (configuration.sls) {
    const group = slsCredentialGroup(credentials, shared.sls);
    if (group.ok) resolved.sls = { ...configuration.sls, ...group.value };
    else errors.sls = group.error;
  }
  return { configuration: resolved, errors };
}

export function credentialStatus(credentials?: typeof userCredentials.$inferSelect) {
  const model = credentials?.modelCredentials;
  return {
    ...(credentials?.ticketops ? { ticketops: credentials.ticketops } : {}),
    model: model ? { ...model } : null,
    gitSshConfigured: Boolean(credentials?.gitPrivateKey),
    gitPrivateKey: credentials?.gitPrivateKey ?? "",
    // Status uses the same completeness rule as selection, so both views cannot drift.
    productionDmsConfigured: Boolean(credentials?.productionDmsUrl && credentials.productionDmsAuthorization),
    productionDmsUrl: credentials?.productionDmsUrl ?? "",
    productionDmsAuthorization: credentials?.productionDmsAuthorization ?? "",
    productionSlsConfigured: Boolean(credentials?.productionSlsAccessKeyId && credentials.productionSlsAccessKeySecret),
    productionSlsAccessKeyId: credentials?.productionSlsAccessKeyId ?? "",
    productionSlsAccessKeySecret: credentials?.productionSlsAccessKeySecret ?? "",
  };
}
