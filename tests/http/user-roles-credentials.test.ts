import type { InjectOptions } from "fastify";
import assert from "node:assert/strict";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createApiFixture, createService, issueEditVersion, issuePayload, modelCatalog } from "./fixture.ts";
import { openDatabase } from "../../src/db/client.ts";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { userCredentials, subjects } from "../../src/db/schema.ts";
import { DomainError } from "../../src/domain/errors.ts";
import { registerUserRoutes } from "../../src/http/user-routes.ts";
import { requireCurrentUser, requireDeveloper } from "../../src/http/route-context.ts";

const owner = issuePilotConfig.bootstrapUser.subject;

const personalModel = { mode: "replace", provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "high", codemode: "off" } as const;

test("only developers can create development Issues and plan development conversions", async () => {
  const f = await createApiFixture();
  const inject = (input: InjectOptions) => f.app.inject({ ...input, headers: { "x-issue-pilot-subject": owner, ...input.headers } });
  try {
    await createService(f.app, "Roles", ["prod", "test", "dev"]);
    for (const role of ["product", "test", "developer"]) {
      const subject = `${role}@example.test`;
      assert.equal((await inject({ method: "POST", url: "/api/users", payload: { subject, name: role, email: subject, role } })).statusCode, 201);
      const headers = { "x-issue-pilot-subject": subject };
      for (const workMode of ["development_fix", "development_feature", "production_analysis", "test_analysis"]) {
        const response = await inject({ method: "POST", url: "/api/issues", headers, payload: { ...issuePayload("roles"), workMode } });
        assert.equal(response.statusCode, role !== "developer" && workMode.startsWith("development") ? 403 : 201, response.body);
      }
      const created = await inject({ method: "POST", url: "/api/issues", headers, payload: { ...issuePayload("roles"), workMode: "production_analysis" } });
      const key = JSON.parse(created.body).id;
      const plan = await inject({ method: "POST", url: `/api/issues/${key}/scope-transition/plan`, headers, payload: { serviceKey: "roles", workMode: "development_fix" } });
      if (role !== "developer") assert.equal(plan.statusCode, 403, plan.body);
      const dataPlan = await inject({ method: "POST", url: `/api/issues/${key}/scope-transition/plan`, headers, payload: { serviceKey: "roles", workMode: "production_data" } });
      assert.equal(dataPlan.statusCode, 400, dataPlan.body);
      f.engine.running.clear();
      const promoteSelf = await inject({
        method: "PATCH",
        url: `/api/users/${encodeURIComponent(subject)}`,
        headers,
        payload: { expectedRevision: 0, name: role, email: subject, active: true, role: "developer" },
      });
      assert.equal(promoteSelf.statusCode, role === "developer" ? 200 : 403, promoteSelf.body);
    }
  } finally {
    await f.cleanup();
  }
});

test("personal credentials are private, independently updated and returned only to their owner", async () => {
  const f = await createApiFixture();
  const inject = (input: InjectOptions) => f.app.inject({ ...input, headers: { "x-issue-pilot-subject": owner, ...input.headers } });
  try {
    const second = "second@example.test";
    await inject({ method: "POST", url: "/api/users", payload: { subject: second, name: "Second", email: second, role: "developer", isAdmin: true } });
    const https = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 0, git: { mode: "replace", type: "https", username: "no", token: "no" } } });
    assert.equal(https.statusCode, 400);
    const first = await inject({
      method: "PUT",
      url: "/api/me/credentials",
      payload: {
        expectedRevision: 0,
        model: { ...personalModel, apiKey: "first-secret" },
        git: { mode: "replace", type: "ssh", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-private-key\n-----END OPENSSH PRIVATE KEY-----" },
      },
    });
    assert.equal(first.statusCode, 200, first.body);
    const saveSecond = await inject({
      method: "PUT",
      url: "/api/me/credentials",
      headers: { "x-issue-pilot-subject": second },
      payload: { expectedRevision: 0, model: { ...personalModel, apiKey: "second-secret" } },
    });
    assert.equal(saveSecond.statusCode, 200, saveSecond.body);
    for (const url of ["/api/users", "/api/users/manage", "/api/me", "/api/catalog", "/api/config"]) {
      const response = await inject({ method: "GET", url });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.body.includes("first-secret") || response.body.includes("second-secret") || response.body.includes("fixture-private-key"), false);
    }
    // The owner's own credential response carries that owner's values and never another user's.
    const own = await inject({ method: "GET", url: "/api/me/credentials" });
    assert.equal(JSON.parse(own.body).model.apiKey, "first-secret");
    assert.doesNotMatch(own.body, /second-secret/);
    // The same provider preserves the stored key while the model settings change.
    const preserved = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 1, model: { ...personalModel, thinkingLevel: "medium" } } });
    assert.equal(preserved.statusCode, 200, preserved.body);
    assert.deepEqual(JSON.parse(preserved.body).model, { provider: "enterprise-ai", model: "engineering-model", thinkingLevel: "medium", codemode: "off", apiKey: "first-secret" });
    const unavailable = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 2, model: { ...personalModel, model: "missing-model", apiKey: "x" } } });
    assert.equal(unavailable.statusCode, 400);
    assert.equal(JSON.parse(unavailable.body).error, "agent_model_not_available");
    const cleared = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 2, model: { mode: "clear" } } });
    assert.equal(JSON.parse(cleared.body).model, null);
    const keyless = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 3, model: personalModel } });
    assert.equal(keyless.statusCode, 400);
    assert.equal(JSON.parse(keyless.body).error, "agent_api_key_required");
    const unchanged = await inject({ method: "GET", url: "/api/me/credentials", headers: { "x-issue-pilot-subject": second } });
    assert.equal(JSON.parse(unchanged.body).model.provider, "enterprise-ai");
    const noElevate = await inject({ method: "PATCH", url: `/api/users/${encodeURIComponent(owner)}`, payload: { expectedRevision: 0, name: "Owner", email: owner, active: true, role: "product" } });
    // Another administrator remains, so explicitly changing the owner's role is allowed.
    assert.equal(noElevate.statusCode, 200, noElevate.body);
    const productionOnly = await inject({ method: "GET", url: "/api/me/credentials" });
    assert.equal(productionOnly.statusCode, 200);
    assert.equal(JSON.parse(productionOnly.body).model, null);
    assert.equal(JSON.parse(productionOnly.body).gitSshConfigured, false);
    // Every role may keep a personal model group; SSH identities remain developer-only.
    const nonDeveloperModel = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 3, model: { ...personalModel, apiKey: "product-secret" } } });
    assert.equal(nonDeveloperModel.statusCode, 200, nonDeveloperModel.body);
    assert.equal(JSON.parse(nonDeveloperModel.body).model.provider, "enterprise-ai");
    assert.equal(JSON.parse(nonDeveloperModel.body).model.apiKey, "product-secret");
    assert.equal(
      (
        await inject({
          method: "PUT",
          url: "/api/me/credentials",
          payload: { expectedRevision: 4, git: { mode: "replace", type: "ssh", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nforbidden\n-----END OPENSSH PRIVATE KEY-----" } },
        })
      ).statusCode,
      403,
    );
  } finally {
    await f.cleanup();
  }
});

test("retired production-data work mode cannot create Issues for any role", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Retired mode", ["prod"]);
    const response = await f.app.inject({ method: "POST", url: "/api/issues", payload: { ...issuePayload("retired-mode"), workMode: "production_data" } });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error, "invalid_work_mode");
  } finally {
    await f.cleanup();
  }
});

test("rejects invalid credential groups before closing sessions or changing stored credentials", async () => {
  const f = await createApiFixture(),
    database = openDatabase(f.databaseFile);
  const headers = { "x-issue-pilot-subject": owner };
  const update = (payload: unknown) => f.app.inject({ method: "PUT", url: "/api/me/credentials", headers, payload: payload as Record<string, unknown> });
  try {
    assert.equal((await update({ expectedRevision: 0, model: { ...personalModel, apiKey: "original-key" } })).statusCode, 200);
    await createService(f.app, "Credential validation", ["test"]);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/issues", headers, payload: issuePayload("credential-validation") })).statusCode, 201);
    f.engine.running.clear();
    const before = await database.db.select().from(userCredentials);
    const model = { ...personalModel, apiKey: "must-not-be-saved" };
    for (const payload of [
      { model: { ...model, provider: "bad provider" } },
      { model: { ...model, thinkingLevel: "off" } },
      { model: { ...model, unknown: true } },
      { model: { ...model, mode: "unsupported" } },
      { model: { ...model, apiKey: "" } },
      { model, git: { mode: "replace", type: "ssh", privateKey: "invalid-private-key" } },
      { model, production: { dms: { mode: "replace", url: "http://unsafe.example.test", authorization: "Bearer fixture" } } },
      { model, production: { sls: { mode: "replace", accessKeyId: "id", accessKeySecret: "" } } },
      { production: { unknown: {} } },
    ]) {
      const response = await update({ expectedRevision: 1, ...payload });
      assert.equal(response.statusCode, 400, response.body);
      assert.deepEqual(f.engine.closedSessions, [], "invalid input must preserve idle sessions");
      assert.deepEqual(await database.db.select().from(userCredentials), before);
    }
    const saved = await update({ expectedRevision: 1, model });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal((await database.db.select().from(userCredentials))[0]!.modelCredentials?.apiKey, "must-not-be-saved");
    // A running owned Issue neither blocks the save nor has its session closed: its next round sees the new revision.
    f.engine.running.add(f.engine.enqueued[0]!);
    assert.equal((await update({ expectedRevision: 2, model: { ...model, apiKey: "retry-key" } })).statusCode, 200);
    assert.equal((await database.db.select().from(userCredentials))[0]!.modelCredentials?.apiKey, "retry-key");
    assert.deepEqual(f.engine.closedSessions, []);
    assert.equal(f.engine.reservations.size, 0);
  } finally {
    await database.close();
    await f.cleanup();
  }
});

test("pins the default subject while rechecking its current role and active state", async () => {
  const f = await createApiFixture(),
    database = openDatabase(f.databaseFile);
  try {
    const created = await f.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { "x-issue-pilot-subject": owner },
      payload: { subject: "zz-default-next-user", name: "Next", email: "next@example.test", role: "developer", isAdmin: true },
    });
    assert.equal(created.statusCode, 201, created.body);
    const request = { headers: {} };
    assert.equal((await requireCurrentUser(database, request)).subject, owner);
    await database.db.update(subjects).set({ role: "product" }).where(eq(subjects.subject, owner));
    await assert.rejects(requireDeveloper(database, request), { statusCode: 403, message: "developer_role_required" });
    await database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, owner));
    await assert.rejects(requireCurrentUser(database, request), { statusCode: 400, message: "invalid_current_subject" });
    assert.equal((await requireCurrentUser(database, { headers: {} })).subject, "zz-default-next-user");
  } finally {
    await database.close();
    await f.cleanup();
  }
});

test("parallel identity checks share the initial default selection and recheck deactivation", { timeout: 10_000 }, async (t) => {
  const f = await createApiFixture(),
    database = openDatabase(f.databaseFile);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
  // SQLite reads are synchronous; hold the awaited Drizzle select after it has read its result.
  const prototype = Object.getPrototypeOf(database.db.select().from(subjects)) as { execute: (...args: unknown[]) => Promise<unknown> },
    execute = prototype.execute;
  let holdFirstRead = true;
  t.mock.method(prototype, "execute", async function (this: unknown, ...args: unknown[]) {
    const result = await execute.apply(this, args);
    if (holdFirstRead) {
      holdFirstRead = false;
      entered();
      await gate;
    }
    return result;
  });
  try {
    // Set up the second user before holding the first authorization query.
    holdFirstRead = false;
    await f.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { "x-issue-pilot-subject": owner },
      payload: { subject: "zz-parallel-default", name: "Next", email: "next@example.test", role: "developer", isAdmin: true },
    });
    holdFirstRead = true;
    const request = { headers: {} };
    const first = requireCurrentUser(database, request);
    await waiting;
    await database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, owner));
    const second = requireCurrentUser(database, request);
    release();
    const results = await Promise.allSettled([first, second]);
    assert.ok(
      results.every((result) => result.status === "rejected" && result.reason instanceof DomainError && result.reason.message === "invalid_current_subject"),
      "parallel checks must not select different users or accept a stale active state",
    );
    assert.equal((await requireCurrentUser(database, { headers: {} })).subject, "zz-parallel-default");
  } finally {
    release();
    await database.close();
    await f.cleanup();
  }
});

test("does not save another user's credentials when the default identity changes while queued", { timeout: 10_000 }, async () => {
  const f = await createApiFixture(),
    database = openDatabase(f.databaseFile),
    app = Fastify();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
  registerUserRoutes({
    app,
    database,
    modelCatalog,
    runScopeExclusive: async (operation) => {
      entered();
      await gate;
      return operation();
    },
  });
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.statusCode : 500).send({ error: error instanceof Error ? error.message : "internal_error" }));
  try {
    const created = await f.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { "x-issue-pilot-subject": owner },
      payload: { subject: "zz-next-developer", name: "Next", email: "next@example.test", role: "developer", isAdmin: true },
    });
    assert.equal(created.statusCode, 201, created.body);
    const pending = app.inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 0, model: { ...personalModel, apiKey: "queued-private-key" } } }).then((value) => value);
    await waiting;
    // The earlier scope operation deactivates the default user before this update enters.
    await database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, owner));
    release();
    const response = await pending;
    assert.equal(response.statusCode, 400, response.body);
    assert.deepEqual(JSON.parse(response.body), { error: "invalid_current_subject" });
    assert.deepEqual(await database.db.select().from(userCredentials), []);
    assert.deepEqual(f.engine.closedSessions, []);
  } finally {
    release();
    await app.close();
    await database.close();
    await f.cleanup();
  }
});

test("credential changes of an owner with an active Agent are saved for the next round without reserving the Issue", async () => {
  const f = await createApiFixture();
  const inject = (input: InjectOptions) => f.app.inject({ ...input, headers: { "x-issue-pilot-subject": owner, ...input.headers } });
  try {
    await createService(f.app, "Busy", ["dev"]);
    await inject({ method: "POST", url: "/api/issues", payload: { ...issuePayload("busy"), workMode: "development_fix" } });
    const issueId = f.engine.enqueued.at(-1)!;
    assert.equal(f.engine.isRunning(issueId), true);
    const response = await inject({ method: "PUT", url: "/api/me/credentials", payload: { expectedRevision: 0, model: { ...personalModel, apiKey: "new-key" } } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(JSON.parse((await inject({ method: "GET", url: "/api/me/credentials" })).body).model.provider, personalModel.provider);
    assert.equal(f.engine.isRunning(issueId), true);
    assert.deepEqual(f.engine.closedSessions, []);
  } finally {
    await f.cleanup();
  }
});

test("development Issue edits require an active developer owner when the assignee falls back to the reporter", async () => {
  const f = await createApiFixture();
  const second = "second-developer@example.test";
  const inject = (input: InjectOptions) => f.app.inject({ ...input, headers: { "x-issue-pilot-subject": owner, ...input.headers } });
  try {
    await createService(f.app, "Owners", ["prod", "dev"]);
    assert.equal((await inject({ method: "POST", url: "/api/users", payload: { subject: second, name: "Second", email: second, role: "developer", isAdmin: true } })).statusCode, 201);
    const created = await inject({ method: "POST", url: "/api/issues", payload: issuePayload("owners", "dev") });
    assert.equal(created.statusCode, 201, created.body);
    const key = JSON.parse(created.body).id as string;
    f.engine.running.clear();
    const database = openDatabase(f.databaseFile);
    try {
      await database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, owner));
    } finally {
      await database.close();
    }
    const headers = { "x-issue-pilot-subject": second };
    const metadata = { title: "Owner fallback", description: "", priority: "p1", ccSubjects: [], expectedEditVersion: await issueEditVersion(f.app, key) };
    const fallback = await inject({ method: "PATCH", url: `/api/issues/${key}`, headers, payload: { ...metadata, assigneeSubject: null } });
    assert.equal(fallback.statusCode, 400, fallback.body);
    assert.equal(JSON.parse(fallback.body).error, "issue_developer_owner_required");
    const assigned = await inject({ method: "PATCH", url: `/api/issues/${key}`, headers, payload: { ...metadata, assigneeSubject: second } });
    assert.equal(assigned.statusCode, 200, assigned.body);
  } finally {
    await f.cleanup();
  }
});

test("only developers can read the user management list", async () => {
  const f = await createApiFixture();
  const product = "product@example.test";
  try {
    const admin = { "x-issue-pilot-subject": owner };
    assert.equal((await f.app.inject({ method: "POST", url: "/api/users", headers: admin, payload: { subject: product, name: "Product", email: product, role: "product" } })).statusCode, 201);
    for (const headers of [admin, { "x-issue-pilot-subject": product }]) {
      const response = await f.app.inject({ method: "GET", url: "/api/users/manage", headers });
      assert.equal(response.statusCode, headers === admin ? 200 : 403, response.body);
      if (response.statusCode === 403) assert.equal(JSON.parse(response.body).error, "developer_role_required");
    }
  } finally {
    await f.cleanup();
  }
});

test("a deactivated identity cannot start Agent work or read the private stream", async () => {
  const f = await createApiFixture();
  const inactive = "inactive-operator@example.test";
  try {
    await createService(f.app, "Guards", ["test"]);
    assert.equal(
      (await f.app.inject({ method: "POST", url: "/api/users", headers: { "x-issue-pilot-subject": owner }, payload: { subject: inactive, name: "Inactive", email: inactive, role: "developer" } }))
        .statusCode,
      201,
    );
    const created = await f.app.inject({ method: "POST", url: "/api/issues", payload: issuePayload("guards", "test") });
    assert.equal(created.statusCode, 201, created.body);
    const key = JSON.parse(created.body).id as string;
    f.engine.running.clear();
    const database = openDatabase(f.databaseFile);
    try {
      await database.db.update(subjects).set({ active: false }).where(eq(subjects.subject, inactive));
    } finally {
      await database.close();
    }
    const enqueued = f.engine.enqueued.length;
    const headers = { "x-issue-pilot-subject": inactive };
    for (const request of [
      { method: "POST" as const, url: `/api/issues/${key}/retry` },
      { method: "GET" as const, url: `/api/issues/${key}/agent-stream` },
    ]) {
      const response = await f.app.inject({ ...request, headers });
      assert.equal(response.statusCode, 400, `${request.method} ${request.url}: ${response.body}`);
      assert.equal(JSON.parse(response.body).error, "invalid_current_subject");
    }
    assert.equal(f.engine.enqueued.length, enqueued);
  } finally {
    await f.cleanup();
  }
});
