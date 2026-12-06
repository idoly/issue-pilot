import assert from "node:assert/strict";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createApiFixture, workspaceStatistics } from "./fixture.ts";

test("workspace statistics expose a sampled snapshot and explicit refresh bypasses it", async (context) => {
  const fixture = await createApiFixture();
  try {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const initial = await fixture.app.inject({ method: "GET", url: "/api/workspaces/stats" });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.headers["cache-control"], "private, no-store");
    assert.deepEqual(initial.json(), { snapshot: null, sampling: true, error: null });
    const first = await workspaceStatistics(fixture.app);
    assert.ok(Number.isFinite(Date.parse(first.sampledAt)));
    context.mock.timers.tick(1_000);
    const cached = await workspaceStatistics(fixture.app);
    assert.equal(cached.sampledAt, first.sampledAt);
    const fresh = await workspaceStatistics(fixture.app, true);
    assert.notEqual(fresh.sampledAt, first.sampledAt);
    assert.equal(fresh.totalBytes, first.totalBytes);
    assert.equal(fresh.sharedGitBytes, first.sharedGitBytes);
    assert.deepEqual(fresh.workspaces, first.workspaces);
    assert.equal((await workspaceStatistics(fixture.app)).sampledAt, fresh.sampledAt);
  } finally {
    await fixture.cleanup();
  }
});

test("an unreadable Issue subtree preserves the last complete workspace statistics", { skip: process.getuid?.() === 0 }, async (context) => {
  const { chmod, mkdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const { createIssue, createService } = await import("./fixture.ts");
  const { issueRoot } = await import("../../src/workspace/state.ts");
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fixture = await createApiFixture();
  const locked = { path: "" };
  try {
    await createService(fixture.app, "Unreadable stats", ["test"]);
    const issue = await createIssue(fixture.app, "unreadable-stats", "test", "Unreadable directory");
    locked.path = path.join(issueRoot(fixture.root, String(issue.id)), "locked", "inner");
    await mkdir(locked.path, { recursive: true });
    const complete = await workspaceStatistics(fixture.app);
    assert.ok(complete.workspaces.some((row: { issueKey: string }) => row.issueKey === issue.id));
    await chmod(locked.path, 0);
    let state = (await fixture.app.inject({ method: "POST", url: "/api/workspaces/stats/refresh" })).json();
    for (let attempt = 0; state.sampling && attempt < 500; attempt++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      const response = await fixture.app.inject("/api/workspaces/stats");
      assert.equal(response.statusCode, 200);
      state = response.json();
    }
    assert.equal(state.sampling, false);
    assert.equal(state.error, "workspace_statistics_failed");
    assert.deepEqual(state.snapshot, complete);
    await chmod(locked.path, 0o700);
    // Explicit refreshes are spaced by the configured interval.
    context.mock.timers.tick(issuePilotConfig.http.workspaceStatisticsRefreshIntervalMs);
    const recovered = await workspaceStatistics(fixture.app, true);
    assert.equal(recovered.totalBytes, complete.totalBytes);
  } finally {
    if (locked.path) await chmod(locked.path, 0o700);
    await fixture.cleanup();
  }
});
