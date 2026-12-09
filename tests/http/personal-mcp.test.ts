// One MCP connection concept with three scopes: personal rows (every active user, remote only, their own Issues),
// deployment rows (developers, remote only, the Issues in that service scope) and global rows (administrators,
// application imports only). Dgate is an ordinary connection whose official host the projection marks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { openDatabase } from "../../src/db/client.ts";
import { mcpServices, serviceDeployments } from "../../src/db/schema.ts";
import { createApiFixture, createService } from "./fixture.ts";

const admin = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
const product = { "x-issue-pilot-subject": "mcp-product" };
const remote = (name: string, url: string, authorization = "Bearer fixture-secret") => ({
  name,
  url,
  transport: "streamable_http",
  enabled: true,
  credentialUpdate: { mode: "replace", values: { authorization } },
});

test("every user manages only their own remote personal connections; only the owner reads a credential back", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    await f.app.inject({ method: "POST", url: "/api/users", headers: admin, payload: { subject: "mcp-product", name: "Product", email: "product@example.test", role: "product" } });
    const added = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: remote("dgate", "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate") });
    assert.equal(added.statusCode, 201, added.body);
    const row = JSON.parse(added.body);
    assert.deepEqual([row.name, row.credentialConfigured, row.deploymentId], ["dgate", true, null]);
    assert.equal("dgate" in row, false);
    assert.equal(row.authorization, "Bearer fixture-secret");
    // The owner's own list carries the stored URL and Authorization so the Web can edit them; nobody else sees the row.
    const own = await f.app.inject({ method: "GET", url: "/api/me/mcp-services", headers: product });
    assert.deepEqual(
      own.json().map((entry: { name: string; url: string; authorization: string }) => [entry.name, entry.url, entry.authorization]),
      [["dgate", "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate", "Bearer fixture-secret"]],
    );
    const foreign = await f.app.inject({ method: "GET", url: "/api/me/mcp-services", headers: admin });
    assert.equal(foreign.body.includes("fixture-secret"), false);
    const docsUrl = "https://mcp.example.test/mcp?key=fixture-query-key";
    const docs = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: { ...remote("docs", docsUrl), credentialUpdate: { mode: "clear" } } });
    assert.equal(docs.statusCode, 201, docs.body);
    assert.equal(docs.body.includes("fixture-query-key"), true, "the stored URL is projected with its query");
    // A trailing dot names the same Dgate host for TLS, so the URL is refused instead of escaping the Dgate policy.
    const qualified = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: remote("qualified", "https://dgate-mcp-cn-hangzhou.aliyuncs.com./mcp/dgate") });
    assert.equal(JSON.parse(qualified.body).error, "invalid_mcp_url");
    // The server connects to a personal URL itself, so it may not name the host or a cloud metadata service. Private
    // business networks stay allowed, and deployment rows (developer-configured) keep their own rules.
    for (const host of ["localhost", "127.0.0.1", "[::1]", "169.254.169.254", "100.100.100.200", "[fd00:ec2::254]", "[::ffff:127.0.0.1]", "[64:ff9b::a9fe:a9fe]", "0.0.0.0"]) {
      const refused = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: remote("host", `https://${host}/mcp`) });
      assert.equal(refused.statusCode, 400, host);
      assert.equal(JSON.parse(refused.body).error, "invalid_mcp_url", host);
    }
    const privateNetwork = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: remote("intranet", "https://10.0.0.8/mcp") });
    assert.equal(privateNetwork.statusCode, 201, privateNetwork.body);
    const toHost = await f.app.inject({ method: "PATCH", url: `/api/me/mcp-services/${JSON.parse(privateNetwork.body).id}`, headers: product, payload: remote("intranet", "https://127.0.0.1/mcp") });
    assert.equal(JSON.parse(toHost.body).error, "invalid_mcp_url");
    assert.equal((await f.app.inject({ method: "DELETE", url: `/api/me/mcp-services/${JSON.parse(privateNetwork.body).id}`, headers: product })).statusCode, 204);

    // Names are unique per owner only; another owner may reuse one.
    const duplicate = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: product, payload: remote("dgate", "https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate") });
    assert.equal(JSON.parse(duplicate.body).error, "mcp_name_conflict");
    const adminsOwn = await f.app.inject({ method: "POST", url: "/api/me/mcp-services", headers: admin, payload: remote("dgate", "https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate") });
    assert.equal(adminsOwn.statusCode, 201, adminsOwn.body);

    // Personal connections cannot launch host processes.
    const stdio = await f.app.inject({
      method: "POST",
      url: "/api/me/mcp-services",
      headers: product,
      payload: { name: "local", transport: "stdio", enabled: true, credentialUpdate: { mode: "replace", values: { stdio: { command: "node", args: [] } } } },
    });
    assert.equal(JSON.parse(stdio.body).error, "mcp_stdio_not_allowed");

    // Each user lists only their own rows; the application list never shows personal rows.
    const mine = await f.app.inject({ method: "GET", url: "/api/me/mcp-services", headers: product });
    assert.deepEqual(
      JSON.parse(mine.body).map((entry: { name: string }) => entry.name),
      ["dgate", "docs"],
    );
    // The owner's list carries their own stored credential for editing; every other list projection omits it.
    assert.equal(mine.body.includes("fixture-secret"), true);
    assert.deepEqual(mine.json()[1], { ...docs.json(), url: docsUrl, authorization: "" });
    assert.equal(mine.json()[1].credentialConfigured, true, "the URL query alone counts as a configured credential");
    const application = await f.app.inject({ method: "GET", url: "/api/mcp-services", headers: admin });
    assert.deepEqual(JSON.parse(application.body), []);
    for (const method of ["PATCH", "DELETE"] as const) {
      const foreign = await f.app.inject({
        method,
        url: `/api/me/mcp-services/${row.id}`,
        headers: admin,
        ...(method === "PATCH" ? { payload: remote("x", "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate") } : {}),
      });
      assert.equal(foreign.statusCode, 404, foreign.body);
    }
    assert.equal(
      (await f.app.inject({ method: "PATCH", url: `/api/mcp-services/${row.id}`, headers: admin, payload: remote("x", "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate") })).statusCode,
      404,
    );

    // Disabling keeps the stored credential; moving the target requires a new one.
    const disabled = await f.app.inject({
      method: "PATCH",
      url: `/api/me/mcp-services/${row.id}`,
      headers: product,
      payload: { name: "dgate", url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate", transport: "streamable_http", enabled: false, credentialUpdate: { mode: "preserve" } },
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal(JSON.parse(disabled.body).enabled, false);
    const [stored] = db.client.prepare("SELECT authorization, owner_subject FROM mcp_services WHERE id = ?").all(row.id);
    assert.deepEqual({ ...stored }, { authorization: "Bearer fixture-secret", owner_subject: "mcp-product" });
    const moved = await f.app.inject({
      method: "PATCH",
      url: `/api/me/mcp-services/${row.id}`,
      headers: product,
      payload: { name: "dgate", url: "https://dgate-mcp-cn-beijing.aliyuncs.com/mcp/dgate", transport: "streamable_http", enabled: true, credentialUpdate: { mode: "preserve" } },
    });
    assert.equal(JSON.parse(moved.body).error, "mcp_credentials_target_changed");

    assert.equal((await f.app.inject({ method: "DELETE", url: `/api/me/mcp-services/${row.id}`, headers: product })).statusCode, 204);
    assert.equal(db.db.select().from(mcpServices).all().length, 2);
  } finally {
    db.close();
    await f.cleanup();
  }
});

test("developers bind remote connections to a service deployment; global rows stay administrator-only", async () => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  try {
    await f.app.inject({ method: "POST", url: "/api/users", headers: admin, payload: { subject: "mcp-product", name: "Product", email: "product@example.test", role: "product" } });
    await createService(f.app, "Orders", ["prod"]);
    const [deployment] = db.db.select().from(serviceDeployments).all();
    const bound = { ...remote("Orders Dgate", "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate"), serviceKey: "orders", environmentKey: "prod" };
    const refused = await f.app.inject({ method: "POST", url: "/api/mcp-services", headers: product, payload: bound });
    assert.equal(JSON.parse(refused.body).error, "developer_role_required");
    const created = await f.app.inject({ method: "POST", url: "/api/mcp-services", headers: admin, payload: bound });
    assert.equal(created.statusCode, 201, created.body);
    const row = JSON.parse(created.body);
    assert.deepEqual([row.deploymentId, row.service], [deployment!.id, { serviceKey: "orders", serviceName: "Orders", environmentKey: "prod" }]);
    assert.equal("generated" in row, false);
    const stdio = await f.app.inject({
      method: "POST",
      url: "/api/mcp-services",
      headers: admin,
      payload: {
        name: "local",
        transport: "stdio",
        enabled: true,
        serviceKey: "orders",
        environmentKey: "prod",
        credentialUpdate: { mode: "replace", values: { stdio: { command: "node", args: [] } } },
      },
    });
    assert.equal(JSON.parse(stdio.body).error, "mcp_stdio_not_allowed");
    const missing = await f.app.inject({ method: "POST", url: "/api/mcp-services", headers: admin, payload: { ...bound, name: "Other", environmentKey: "test" } });
    assert.equal(JSON.parse(missing.body).error, "service_deployment_not_found");
    // Every user may read the service list, which now carries the stored deployment credential.
    const list = await f.app.inject({ method: "GET", url: "/api/mcp-services", headers: product });
    assert.deepEqual(
      JSON.parse(list.body).map((entry: { name: string; deploymentId: string }) => [entry.name, entry.deploymentId]),
      [["Orders Dgate", deployment!.id]],
    );
    assert.equal(list.body.includes("fixture-secret"), true);
    // A product user cannot change it; a global row needs an administrator.
    const patch = await f.app.inject({ method: "DELETE", url: `/api/mcp-services/${row.id}`, headers: product });
    assert.equal(JSON.parse(patch.body).error, "developer_role_required");
    const global = await f.app.inject({ method: "POST", url: "/api/mcp-services", headers: product, payload: remote("dingtalk", "https://mcp.example.test/dingtalk") });
    assert.equal(JSON.parse(global.body).error, "admin_role_required");
    assert.equal((await f.app.inject({ method: "DELETE", url: `/api/mcp-services/${row.id}`, headers: admin })).statusCode, 204);
  } finally {
    db.close();
    await f.cleanup();
  }
});
