import { DomainError } from "../domain/errors.ts";
import { parseDmsConnectionConfiguration, parseSlsConnectionConfiguration } from "../capabilities/registry.ts";
import { and, asc, desc, eq } from "drizzle-orm";

import { issuesAffectedByGlobalChange, issuesAffectedByUserChange } from "../configuration/impact.ts";
import { subjects, userCredentials } from "../db/schema.ts";
import { CAPABILITY_CREDENTIAL_FIELDS } from "../configuration/contracts.ts";
import {
  clearSharedCredentialUpdate,
  credentialStatus,
  loadSharedCredentialRevision,
  loadSharedCredentialStatus,
  parseSharedCredentialUpdate,
  saveSharedCredentialUpdate,
} from "../configuration/user-credentials.ts";
import { CAPABILITY_KEYS, USER_ROLES, hasPersonalGitIdentity, managedUserChangeRequiresAdministrator, type AgentModelSelection, type UserRole } from "../domain/contracts.ts";
import { errorDiagnostic, isClassifiedOwnerFailure } from "../diagnostics.ts";
import { parseAgentModelSelection } from "../configuration/agent.ts";
import { checkRevision, choice, closedRecord, record, text } from "../domain/input.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { ensureCurrentSubject, requireCurrentUser, requireAdmin, requireDeveloper, runIssueExclusive, serializePerson, type ApiRouteContext } from "./route-context.ts";
import type { CurrentUser, ManagedUser } from "./contracts.ts";

export type IdentityMode = typeof issuePilotConfig.http.identity;

function userSubject(value: unknown): string {
  const subject = text(value, "user_subject", 255).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._@+-]*$/.test(subject)) throw new DomainError("invalid_user_subject", "bad_request");
  return subject;
}

function userName(value: unknown): string {
  return text(value, "user_name", 100);
}

function userEmail(value: unknown): string {
  const email = text(value, "user_email", 254).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new DomainError("invalid_user_email", "bad_request");
  return email;
}

function userActive(value: unknown): boolean {
  if (typeof value !== "boolean") throw new DomainError("invalid_user_active", "bad_request");
  return value;
}

function userAdmin(value: unknown): boolean {
  if (typeof value !== "boolean") throw new DomainError("invalid_user_admin", "bad_request");
  return value;
}

function serializeManagedUser(user: typeof subjects.$inferSelect): ManagedUser {
  return {
    ...serializePerson(user),
    revision: user.revision,
    active: user.active,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

export function registerUserRoutes(
  context: Pick<ApiRouteContext, "app" | "database" | "engine" | "modelCatalog" | "runScopeExclusive">,
  identity: IdentityMode = issuePilotConfig.http.identity,
): void {
  const { app, database, engine, modelCatalog, runScopeExclusive } = context;
  const personalStatus = (role: UserRole | undefined, credentials?: typeof userCredentials.$inferSelect) => {
    const status = { ...credentialStatus(credentials), revision: credentials?.revision ?? 0 };
    return hasPersonalGitIdentity(role) ? status : { ...status, gitSshConfigured: false };
  };

  const changeUser = async <T>(subject: string, authorize: () => Promise<string>, change: (closeSessions: () => Promise<void>) => Promise<T>) =>
    runScopeExclusive(async () => {
      await authorize();
      const affected = await issuesAffectedByUserChange(database.db, subject);
      return runIssueExclusive(
        engine,
        affected.map(({ id }) => id),
        (reservation) =>
          change(async () => {
            for (const { id } of affected) await reservation.closeSession(id);
          }),
      );
    });

  for (const kind of CAPABILITY_KEYS) {
    const url = `/api/config/shared-${kind}-credentials`;
    const fields = CAPABILITY_CREDENTIAL_FIELDS[kind] as readonly string[];
    app.get(url, { logLevel: "silent" }, async (request, _reply) => {
      return runScopeExclusive(async () => {
        await requireAdmin(database, request);
        return loadSharedCredentialStatus(database.db, kind);
      });
    });
    app.put(url, { logLevel: "silent" }, async (request, _reply) => {
      await requireAdmin(database, request);
      const input = closedRecord(request.body, ["mode", "expectedRevision", ...fields], `invalid_shared_${kind}_credentials`);
      if (input.mode === "clear" && fields.some((field) => input[field] !== undefined)) throw new DomainError(`invalid_shared_${kind}_credentials`, "bad_request");
      if (input.mode !== "clear" && input.mode !== "replace") throw new DomainError("invalid_credential_update", "bad_request");
      const update = input.mode === "clear" ? clearSharedCredentialUpdate(kind) : parseSharedCredentialUpdate(kind, input);
      return runScopeExclusive(async () => {
        await requireAdmin(database, request);
        const affected = await issuesAffectedByGlobalChange(database.db);
        return runIssueExclusive(
          engine,
          affected.map((row) => row.id),
          async (reservation) => {
            await requireAdmin(database, request);
            checkRevision(input.expectedRevision, await loadSharedCredentialRevision(database.db, kind));
            for (const row of affected) await reservation.closeSession(row.id);
            const revision = await saveSharedCredentialUpdate(database.db, kind, update);
            return kind === "dms"
              ? { configured: Boolean(update.sharedDmsCredentials), url: update.sharedDmsCredentials?.url ?? "", revision }
              : { configured: Boolean(update.sharedSlsCredentials), revision };
          },
        );
      });
    });
  }

  app.get("/api/me/credentials", async (request, _reply) => {
    const user = await requireCurrentUser(database, request);
    const [credentials] = await database.db.select().from(userCredentials).where(eq(userCredentials.subject, user.subject)).limit(1);
    return personalStatus(user.role, credentials);
  });

  app.put("/api/me/credentials", { logLevel: "silent" }, async (request, _reply) => {
    const subject = await ensureCurrentSubject(database, request);
    const input = record(request.body);
    // Personal model groups are open to every role; SSH identities serve development Issues only.
    if (input.git) await requireDeveloper(database, request);
    if (Object.keys(input).some((key) => !["model", "git", "production", "expectedRevision"].includes(key)) || (!input.model && !input.git && !input.production))
      throw new DomainError("invalid_user_credentials", "bad_request");
    let modelUpdate: { selection: AgentModelSelection; apiKey?: string } | null | undefined;
    if (input.model) {
      const model = record(input.model);
      if (model.mode === "clear" && Object.keys(model).length === 1) modelUpdate = null;
      else if (model.mode === "replace" && Object.keys(model).every((key) => ["mode", "provider", "model", "thinkingLevel", "codemode", "apiKey"].includes(key))) {
        modelUpdate = { selection: parseAgentModelSelection(model, await modelCatalog.list()) };
        if (model.apiKey !== undefined) modelUpdate.apiKey = text(model.apiKey, "model_api_key", 10_000);
      } else throw new DomainError("invalid_credential_update", "bad_request");
    }
    const result = await changeUser(
      subject,
      () => (input.git ? requireDeveloper(database, request) : ensureCurrentSubject(database, request)),
      async (closeSessions) => {
        const [existing] = await database.db.select().from(userCredentials).where(eq(userCredentials.subject, subject)).limit(1);
        checkRevision(input.expectedRevision, existing?.revision ?? 0);
        const values = {
          revision: (existing?.revision ?? 0) + 1,
          modelCredentials: existing?.modelCredentials ?? null,
          gitPrivateKey: existing?.gitPrivateKey ?? "",
          productionDmsUrl: existing?.productionDmsUrl ?? "",
          productionDmsAuthorization: existing?.productionDmsAuthorization ?? "",
          productionSlsAccessKeyId: existing?.productionSlsAccessKeyId ?? "",
          productionSlsAccessKeySecret: existing?.productionSlsAccessKeySecret ?? "",
        };
        if (modelUpdate === null) values.modelCredentials = null;
        else if (modelUpdate) {
          // A preserved key stays bound to its provider; a new group or provider requires a new key.
          const apiKey = modelUpdate.apiKey ?? (values.modelCredentials?.provider === modelUpdate.selection.provider ? values.modelCredentials.apiKey : undefined);
          if (!apiKey) throw new DomainError("agent_api_key_required", "bad_request");
          values.modelCredentials = { ...modelUpdate.selection, apiKey };
        }
        if (input.git) {
          const git = record(input.git);
          if (git.mode === "clear") values.gitPrivateKey = "";
          else if (git.mode === "replace" && git.type === "ssh") {
            values.gitPrivateKey = text(git.privateKey, "git_private_key", 50_000) + "\n";
            if (!/^(?:-----BEGIN (?:OPENSSH|RSA|EC) PRIVATE KEY-----|-----BEGIN PRIVATE KEY-----)/.test(values.gitPrivateKey)) throw new DomainError("invalid_git_private_key", "bad_request");
          } else throw new DomainError("invalid_credential_update", "bad_request");
        }
        if (input.production) {
          const production = record(input.production);
          if (Object.keys(production).some((key) => !["dms", "sls"].includes(key)) || (!production.dms && !production.sls)) throw new DomainError("invalid_production_credentials", "bad_request");
          if (production.dms) {
            const dms = record(production.dms);
            if (dms.mode === "clear") {
              values.productionDmsUrl = "";
              values.productionDmsAuthorization = "";
            } else if (dms.mode === "replace") {
              const value = parseDmsConnectionConfiguration(dms);
              values.productionDmsUrl = value.url;
              values.productionDmsAuthorization = value.authorization;
            } else throw new DomainError("invalid_credential_update", "bad_request");
          }
          if (production.sls) {
            const sls = record(production.sls);
            if (sls.mode === "clear") {
              values.productionSlsAccessKeyId = "";
              values.productionSlsAccessKeySecret = "";
            } else if (sls.mode === "replace") {
              const value = parseSlsConnectionConfiguration(sls);
              values.productionSlsAccessKeyId = value.accessKeyId;
              values.productionSlsAccessKeySecret = value.accessKeySecret;
            } else throw new DomainError("invalid_credential_update", "bad_request");
          }
        }
        await closeSessions();
        const [saved] = await database.db
          .insert(userCredentials)
          .values({ subject, ...values })
          .onConflictDoUpdate({ target: userCredentials.subject, set: { ...values, updatedAt: new Date() } })
          .returning();
        const [user] = await database.db.select().from(subjects).where(eq(subjects.subject, subject)).limit(1);
        return personalStatus(user?.role, saved);
      },
    ).catch((error) => {
      if (isClassifiedOwnerFailure(error)) throw error;
      app.log.error(errorDiagnostic(error));
      throw new DomainError("user_credentials_save_failed", "internal");
    });
    return result;
  });

  app.get("/api/users", async (_request, _reply) => {
    const users = await database.db.select().from(subjects).where(eq(subjects.active, true)).orderBy(asc(subjects.displayName), asc(subjects.subject));
    return users.map(serializePerson);
  });

  app.get("/api/me", async (request, _reply) => {
    const person = await requireCurrentUser(database, request);
    // Only tells the Web whether to offer the switcher; server identity resolution is the same in both modes.
    const currentUser: CurrentUser = { ...serializePerson(person), identityLocked: identity === "gateway" };
    return currentUser;
  });

  app.get("/api/users/manage", async (request, _reply) => {
    // Management data (inactive users, revisions, admin flags) follows the documented developer gate.
    await requireDeveloper(database, request);
    const users = await database.db.select().from(subjects).orderBy(desc(subjects.active), asc(subjects.displayName), asc(subjects.subject));
    return users.map(serializeManagedUser);
  });

  app.post("/api/users", async (request, reply) => {
    await requireDeveloper(database, request);
    const input = record(request.body);
    const created = await runScopeExclusive(async () => {
      await requireDeveloper(database, request);
      const role = choice(input.role ?? "product", "user_role", USER_ROLES);
      const isAdmin = input.isAdmin === undefined ? false : userAdmin(input.isAdmin);
      if (managedUserChangeRequiresAdministrator(undefined, isAdmin)) await requireAdmin(database, request);
      const [saved] = await database.db
        .insert(subjects)
        .values({ subject: userSubject(input.subject), displayName: userName(input.name), email: userEmail(input.email), role, isAdmin, active: true })
        .returning();
      return saved!;
    });
    return reply.code(201).send(serializeManagedUser(created));
  });

  // The path contains the user subject (a login address); keep it out of request logs.
  app.patch<{ Params: { subject: string } }>("/api/users/:subject", { logLevel: "silent" }, async (request) => {
    await requireDeveloper(database, request);
    const subject = userSubject(request.params.subject);
    const input = record(request.body);
    const update = {
      ...(input.name === undefined ? {} : { displayName: userName(input.name) }),
      ...(input.email === undefined ? {} : { email: userEmail(input.email) }),
      ...(input.active === undefined ? {} : { active: userActive(input.active) }),
      ...(input.role === undefined ? {} : { role: choice(input.role, "user_role", USER_ROLES) }),
      ...(input.isAdmin === undefined ? {} : { isAdmin: userAdmin(input.isAdmin) }),
    };
    if (!Object.keys(update).length) throw new DomainError("invalid_user_update", "bad_request");
    return changeUser(
      subject,
      async () => {
        const actor = await requireDeveloper(database, request);
        const [existing] = await database.db.select({ isAdmin: subjects.isAdmin }).from(subjects).where(eq(subjects.subject, subject)).limit(1);
        if (managedUserChangeRequiresAdministrator(existing, update.isAdmin === true)) await requireAdmin(database, request);
        return actor;
      },
      async (closeSessions) => {
        // Reject stale or missing targets before closing sessions; the transaction rechecks under the reservation.
        const [preflight] = await database.db.select({ revision: subjects.revision }).from(subjects).where(eq(subjects.subject, subject)).limit(1);
        if (!preflight) throw new DomainError("user_not_found", "not_found");
        checkRevision(input.expectedRevision, preflight.revision);
        await closeSessions();
        return database.db.transaction((transaction) => {
          const [existing] = transaction.select().from(subjects).where(eq(subjects.subject, subject)).limit(1).all();
          if (!existing) throw new DomainError("user_not_found", "not_found");
          checkRevision(input.expectedRevision, existing.revision);
          const active = update.active ?? existing.active;
          const nextRole = update.role ?? existing.role;
          const isAdmin = update.isAdmin ?? existing.isAdmin;
          if (existing.active && !active) {
            const activeUsers = transaction.select({ subject: subjects.subject }).from(subjects).where(eq(subjects.active, true)).limit(2).all();
            if (activeUsers.length < 2) throw new DomainError("last_active_user", "conflict");
          }
          if (existing.active && existing.isAdmin && (!active || !isAdmin)) {
            const administrators = transaction
              .select({ subject: subjects.subject })
              .from(subjects)
              .where(and(eq(subjects.isAdmin, true), eq(subjects.active, true)))
              .limit(2)
              .all();
            if (!administrators.some(({ subject: id }) => id !== subject)) throw new DomainError("last_active_admin", "conflict");
          }
          if (existing.active && existing.role === "developer" && (!active || nextRole !== "developer")) {
            const developers = transaction
              .select({ subject: subjects.subject })
              .from(subjects)
              .where(and(eq(subjects.role, "developer"), eq(subjects.active, true)))
              .limit(2)
              .all();
            if (!developers.some(({ subject: id }) => id !== subject)) throw new DomainError("last_active_developer", "conflict");
          }
          // Changing management access requires both developer and isAdmin.
          if (existing.active && existing.isAdmin && existing.role === "developer" && (!active || !isAdmin || nextRole !== "developer")) {
            const managers = transaction
              .select({ subject: subjects.subject })
              .from(subjects)
              .where(and(eq(subjects.isAdmin, true), eq(subjects.role, "developer"), eq(subjects.active, true)))
              .limit(2)
              .all();
            if (!managers.some(({ subject: id }) => id !== subject)) throw new DomainError("last_active_admin", "conflict");
          }
          const [updated] = transaction
            .update(subjects)
            .set({ ...update, revision: existing.revision + 1, updatedAt: new Date() })
            .where(eq(subjects.subject, subject))
            .returning()
            .all();
          return serializeManagedUser(updated!);
        });
      },
    );
  });
}
