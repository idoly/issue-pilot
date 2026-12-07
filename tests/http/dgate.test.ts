import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { loadDgateEnabled } from "../../src/configuration/dgate.ts";
import { openDatabase } from "../../src/db/client.ts";
import { userCredentials } from "../../src/db/schema.ts";
import { DGATE_ENDPOINTS } from "../../src/domain/contracts.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

const adminSubject = issuePilotConfig.bootstrapUser.subject;
const admin = { "x-issue-pilot-subject": adminSubject };
const token = "fixture-dgate-token";
const hangzhou = DGATE_ENDPOINTS[0].url;

test("a personal Dgate group names one regional endpoint, is complete, and never returns its token", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  const put = (payload: unknown) => f.app.inject({ method: "PUT", url: "/api/me/credentials", headers: admin, payload: payload as object });
  const stored = async () => (await db.db.select().from(userCredentials).where(eq(userCredentials.subject, adminSubject)))[0];
  try {
    const refusals: Array<[unknown, string]> = [
      ...[
        `${hangzhou}/`,
        hangzhou.replace("https:", "http:"),
        `${hangzhou}?region=cn-hangzhou`,
        ` ${hangzhou}`,
        hangzhou.toUpperCase(),
        "https://dgate-mcp-cn-hongkong.aliyuncs.com/mcp/dgate",
        "https://dgate.example.test/mcp/dgate",
        "",
        42,
        undefined,
      ].map((endpoint): [unknown, string] => [{ mode: "replace", endpoint, token }, "invalid_dgate_endpoint"]),
      ...[undefined, "", "   ", `Bearer ${token}`, "fixture dgate token", "令牌", "x".repeat(4097)].map((value): [unknown, string] => [
        { mode: "replace", endpoint: hangzhou, token: value },
        "invalid_dgate_token",
      ]),
      [{ mode: "replace", endpoint: hangzhou, token, authorization: `Bearer ${token}` }, "invalid_credential_update"],
      [{ mode: "clear", endpoint: hangzhou }, "invalid_credential_update"],
      [{ endpoint: hangzhou, token }, "invalid_credential_update"],
      [{ mode: "retain" }, "invalid_credential_update"],
      [null, "invalid_request"],
    ];
    for (const [dgate, code] of refusals) {
      const response = await put({ expectedRevision: 0, dgate });
      assert.equal(response.statusCode, 400, `${JSON.stringify(dgate)}: ${response.body}`);
      assert.equal(response.json().error, code, JSON.stringify(dgate));
    }
    assert.equal(await stored(), undefined, "refused groups write nothing");

    // Every regional endpoint is accepted; each save advances the one personal revision.
    for (const [index, endpoint] of DGATE_ENDPOINTS.entries()) {
      const response = await put({ expectedRevision: index, dgate: { mode: "replace", endpoint: endpoint.url, token: `${token}-${index}` } });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(
        { revision: response.json().revision, dgateConfigured: response.json().dgateConfigured, dgateEndpoint: response.json().dgateEndpoint },
        { revision: index + 1, dgateConfigured: true, dgateEndpoint: endpoint.url },
      );
      assert.doesNotMatch(response.body, new RegExp(token));
    }
    assert.deepEqual(await stored().then((row) => [row?.dgateEndpoint, row?.dgateToken]), [DGATE_ENDPOINTS[3].url, `${token}-3`]);
    const read = await f.app.inject({ method: "GET", url: "/api/me/credentials", headers: admin });
    assert.equal(read.json().dgateEndpoint, DGATE_ENDPOINTS[3].url);
    assert.doesNotMatch(read.body, new RegExp(token));
    assert.doesNotMatch((await f.app.inject({ method: "GET", url: "/api/config", headers: admin })).body, new RegExp(token));

    // Omission retains the group while another group changes; a stale revision writes nothing.
    const other = await put({ expectedRevision: 4, production: { sls: { mode: "replace", accessKeyId: "fixture-id", accessKeySecret: "fixture-secret" } } });
    assert.equal(other.statusCode, 200, other.body);
    assert.equal(other.json().dgateConfigured, true);
    assert.deepEqual(await stored().then((row) => [row?.revision, row?.dgateEndpoint, row?.dgateToken]), [5, DGATE_ENDPOINTS[3].url, `${token}-3`]);
    const stale = await put({ expectedRevision: 4, dgate: { mode: "clear" } });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error, "configuration_changed");
    assert.equal((await stored())?.dgateToken, `${token}-3`);

    // Clearing is explicit and removes both fields.
    const cleared = await put({ expectedRevision: 5, dgate: { mode: "clear" } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().dgateConfigured, false);
    assert.equal(cleared.json().dgateEndpoint, undefined);
    assert.deepEqual(await stored().then((row) => [row?.revision, row?.dgateEndpoint, row?.dgateToken, row?.productionSlsAccessKeyId]), [6, "", "", "fixture-id"]);

    // Any role may hold a personal group; there is no shared one.
    await f.app.inject({ method: "POST", url: "/api/users", headers: admin, payload: { subject: "dgate-product", name: "Product", email: "product@example.test", role: "product" } });
    const product = await f.app.inject({
      method: "PUT",
      url: "/api/me/credentials",
      headers: { "x-issue-pilot-subject": "dgate-product" },
      payload: { expectedRevision: 0, dgate: { mode: "replace", endpoint: DGATE_ENDPOINTS[2].url, token } },
    });
    assert.equal(product.statusCode, 200, product.body);
    assert.equal(product.json().dgateEndpoint, DGATE_ENDPOINTS[2].url);
    assert.equal((await f.app.inject({ method: "GET", url: "/api/config/shared-dgate-credentials", headers: admin })).statusCode, 404);
  } finally {
    db.close();
    await f.cleanup();
  }
});

test("the Dgate switch is off by default, administrator-only, and saves while Issues run", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    const initial = await f.app.inject({ method: "GET", url: "/api/config/dgate", headers: admin });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json(), { enabled: false });
    assert.equal(initial.headers["cache-control"], "private, no-store");
    assert.equal(loadDgateEnabled(db.db), false);

    for (const [subject, role] of [
      ["dgate-product", "product"],
      ["dgate-tester", "test"],
      ["dgate-developer", "developer"],
    ]) {
      await f.app.inject({ method: "POST", url: "/api/users", headers: admin, payload: { subject, name: subject, email: `${subject}@example.test`, role } });
      const headers = { "x-issue-pilot-subject": subject! };
      for (const request of [
        { method: "GET" as const, url: "/api/config/dgate", headers },
        { method: "PUT" as const, url: "/api/config/dgate", headers, payload: { enabled: true } },
      ]) {
        const response = await f.app.inject(request);
        assert.equal(response.statusCode, 403, `${subject} ${request.method}`);
        assert.equal(response.json().error, "admin_role_required");
      }
    }
    for (const payload of [{ enabled: "true" }, { enabled: 1 }, {}, { enabled: true, endpoint: hangzhou }]) {
      const response = await f.app.inject({ method: "PUT", url: "/api/config/dgate", headers: admin, payload });
      assert.equal(response.statusCode, 400, JSON.stringify(payload));
      assert.equal(response.json().error, "invalid_dgate_switch");
    }
    assert.equal(loadDgateEnabled(db.db), false);

    // A running Issue is neither waited for nor reserved nor closed: the switch is a round input.
    await createService(f.app, "Dgate", ["test"]);
    await createIssue(f.app, "dgate", "test");
    assert.equal(f.engine.running.size, 1);
    const enabled = await f.app.inject({ method: "PUT", url: "/api/config/dgate", headers: admin, payload: { enabled: true } });
    assert.equal(enabled.statusCode, 200, enabled.body);
    assert.deepEqual(enabled.json(), { enabled: true });
    assert.deepEqual((await f.app.inject({ method: "GET", url: "/api/config/dgate", headers: admin })).json(), { enabled: true });
    assert.equal(loadDgateEnabled(db.db), true);
    assert.deepEqual(f.engine.closedSessions, []);
    assert.equal(f.engine.reservations.size, 0);
    assert.deepEqual((await f.app.inject({ method: "PUT", url: "/api/config/dgate", headers: admin, payload: { enabled: false } })).json(), { enabled: false });
    assert.equal(loadDgateEnabled(db.db), false);
  } finally {
    db.close();
    await f.cleanup();
  }
});
