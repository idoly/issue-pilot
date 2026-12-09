import assert from "node:assert/strict";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createApiFixture, createService, createIssue, servicePayload } from "./fixture.ts";
import { openDatabase } from "../../src/db/client.ts";
import { applicationSettings, serviceDeployments, userCredentials } from "../../src/db/schema.ts";
import { resolveIssueCapabilities } from "../../src/configuration/user-credentials.ts";
const headers: Record<string, string> = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const scope = { region: "cn-test", project: "orders-test", logstores: ["*"] };
const shared = { accessKeyId: "shared-fixture-id", accessKeySecret: "shared-fixture-secret" };

test("shared SLS credentials are private, versioned and reserve active Issues", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    await db.db.insert(applicationSettings).values({ id: 1, dingtalkFields: { description: "保留" } });
    const get = () => f.app.inject({ method: "GET", url: "/api/config/shared-sls-credentials", headers });
    const put = (payload: Record<string, unknown>, selected = headers) => f.app.inject({ method: "PUT", url: "/api/config/shared-sls-credentials", headers: selected, payload });
    const initial = await get();
    assert.equal(initial.headers["cache-control"], "private, no-store");
    assert.deepEqual(initial.json(), { configured: false, accessKeyId: "", accessKeySecret: "", revision: 0 });
    const save = await put({ mode: "replace", expectedRevision: 0, ...shared });
    assert.equal(save.statusCode, 200, save.body);
    assert.deepEqual(save.json(), { configured: true, accessKeyId: shared.accessKeyId, accessKeySecret: shared.accessKeySecret, revision: 1 });
    assert.equal((await get()).json().accessKeySecret, shared.accessKeySecret);
    assert.doesNotMatch((await f.app.inject({ method: "GET", url: "/api/config" })).body, /shared-fixture/);
    assert.equal((await db.db.select().from(applicationSettings))[0]!.dingtalkFields.description, "保留");
    assert.equal((await put({ mode: "replace", expectedRevision: 0, ...shared })).statusCode, 409);
    assert.equal((await put({ mode: "replace", expectedRevision: 1, accessKeyId: "partial" })).statusCode, 400);
    await f.app.inject({ method: "POST", url: "/api/users", headers, payload: { subject: "viewer", name: "Viewer", email: "viewer@example.test", role: "product" } });
    const viewer = { "x-issue-pilot-subject": "viewer" };
    assert.equal((await f.app.inject({ method: "GET", url: "/api/config/shared-sls-credentials", headers: viewer })).statusCode, 403);
    assert.equal((await put({ mode: "clear", expectedRevision: 1 }, viewer)).statusCode, 403);
    await createService(f.app, "Busy");
    await createIssue(f.app, "busy");
    // A running Issue neither blocks the change nor has its session closed; its next round sees the new revision.
    const cleared = await put({ mode: "clear", expectedRevision: 1 });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(cleared.json(), { configured: false, accessKeyId: "", accessKeySecret: "", revision: 2 });
    assert.equal((await db.db.select().from(applicationSettings))[0]!.sharedSlsCredentials, null);
    assert.equal(f.engine.running.size, 1);
    assert.deepEqual(f.engine.closedSessions, []);
  } finally {
    await db.close();
    await f.cleanup();
  }
});

test("services save only SLS scope without requiring or storing connection credentials", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    const service = await createService(f.app, "Scope", ["prod", "test"]);
    const input = servicePayload("Scope", ["prod", "test"]);
    const definition = { ...input, deployments: input.deployments.map((row) => ({ ...row, capabilities: ["sls"], sls: scope })) };
    const saved = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 1, ...definition } });
    assert.equal(saved.statusCode, 200, saved.body);
    const rows = await db.db.select().from(serviceDeployments);
    assert.ok(rows.every((row) => JSON.stringify(row.config.sls) === JSON.stringify(scope)));
    const publicConfig = await f.app.inject({ method: "GET", url: "/api/config" });
    assert.doesNotMatch(publicConfig.body, /accessKeyId|accessKeySecret/);
    const invalid = { ...definition, deployments: definition.deployments.map((row) => ({ ...row, sls: { ...scope, credentialUpdate: { mode: "replace", values: shared } } })) };
    const rejected = await f.app.inject({ method: "PATCH", url: `/api/services/${service.key}`, headers, payload: { expectedRevision: 2, ...invalid } });
    assert.equal(rejected.statusCode, 400, rejected.body);
    assert.equal(rejected.json().error, "service_sls_credentials_not_allowed");
    assert.deepEqual(await db.db.select().from(serviceDeployments), rows);
    assert.equal((await db.db.select().from(applicationSettings)).length, 0);
  } finally {
    await db.close();
    await f.cleanup();
  }
});

test("SLS chooses complete personal credentials before shared credentials in both environments", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    await db.db.insert(userCredentials).values({ subject: issuePilotConfig.bootstrapUser.subject, productionSlsAccessKeyId: "personal-id", productionSlsAccessKeySecret: "personal-secret" });
    const [personal] = await db.db.select().from(userCredentials);
    assert.ok(personal);
    const original = { sls: { ...scope, ...shared } };
    const selected = resolveIssueCapabilities(original, personal, { sls: shared }).configuration;
    assert.equal(selected.sls!.accessKeyId, "personal-id");
    assert.equal(selected.sls!.accessKeySecret, "personal-secret");
    assert.deepEqual(selected.sls!.logstores, ["*"]);
    assert.equal(original.sls.accessKeyId, shared.accessKeyId);
    assert.deepEqual(resolveIssueCapabilities({ sls: scope }, undefined, { sls: shared }).configuration.sls, { ...scope, ...shared });
    assert.equal(resolveIssueCapabilities(original).errors.sls, "sls_credentials_not_configured");
    assert.equal(resolveIssueCapabilities(original, { ...personal, productionSlsAccessKeySecret: "" }, { sls: shared }).errors.sls, "personal_sls_credentials_incomplete");
    assert.equal(resolveIssueCapabilities({}, personal, { sls: shared }).configuration.sls, undefined);
  } finally {
    await db.close();
    await f.cleanup();
  }
});
