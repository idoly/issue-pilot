import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiFixture, createIssue, createService, testAgent } from "./fixture.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";

const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };
test("enables codemode by default and persists all global modes while an Issue runs, without closing its session", async () => {
  const f = await createApiFixture();
  try {
    const initial = await f.app.inject({ method: "GET", url: "/api/config" });
    assert.equal(initial.json().agent.codemode, "on");
    await createService(f.app, "Codemode");
    await createIssue(f.app, "codemode");
    const id = f.engine.enqueued[0]!;
    // The created Issue's round is still running; its next round picks up the change through its round inputs.
    assert.equal(f.engine.isRunning(id), true);
    for (const [expectedRevision, codemode] of ["off", "on", "only"].entries()) {
      const result = await f.app.inject({ method: "PUT", url: "/api/config/agent", headers, payload: { ...testAgent, codemode, expectedRevision } });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal((await f.app.inject({ method: "GET", url: "/api/config" })).json().agent.codemode, codemode);
    }
    assert.deepEqual(f.engine.closedSessions, []);
    for (const codemode of [undefined, null, true, "invalid"]) {
      const invalid = await f.app.inject({ method: "PUT", url: "/api/config/agent", headers, payload: { ...testAgent, codemode, expectedRevision: 3 } });
      assert.equal(invalid.statusCode, 400, invalid.body);
      assert.equal(invalid.json().error, "invalid_agent_codemode");
    }
    assert.equal((await f.app.inject({ method: "GET", url: "/api/config" })).json().agent.codemode, "only");
  } finally {
    await f.cleanup();
  }
});
