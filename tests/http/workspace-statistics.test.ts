import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { directoryBytes } from "../../src/workspace/lifecycle.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { test } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createApiFixture, createIssue, createService, workspaceStatistics } from "./fixture.ts";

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
  const { chmod } = await import("node:fs/promises");
  const path = await import("node:path");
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

test("on-demand usage returns only category sizes and counts the overlay once while the Issue is busy", async (t) => {
  const f = await createApiFixture();
  t.after(() => f.cleanup());
  await createService(f.app, "Usage");
  const { id } = await createIssue(f.app, "usage", "test");
  const root = issueRoot(f.root, String(id));
  const overlay = join(root, ".issue-git/123.overlay");
  const packages = join(root, ".tools/node_modules");
  for (const dir of [overlay, packages]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "example"), "contents");
  }
  await writeFile(join(root, ".issue-git/history"), "history");
  await writeFile(join(root, ".session-test.jsonl"), "session");
  await writeFile(join(root, ".attachment-test"), "original");
  await writeFile(join(root, "private\nreport.csv"), "work");
  const result = await f.app.inject("/api/issues/" + id + "/workspace/usage");
  assert.equal(result.statusCode, 200, result.body);
  const usage = result.json();
  assert.deepEqual(Object.keys(usage).sort(), ["attachments", "code", "files", "git", "packages", "sessions"]);
  assert.equal(usage.code, await directoryBytes(overlay));
  assert.equal(usage.git, (await directoryBytes(join(root, ".issue-git"))) - usage.code);
  assert.equal(usage.packages, await directoryBytes(packages));
  assert.equal(usage.attachments, await directoryBytes(join(root, ".attachment-test")));
  assert.ok(usage.files > 0 && usage.sessions > 0);
  assert.equal(
    (Object.values(usage) as number[]).reduce((sum, value) => sum + value, 0),
    await directoryBytes(root),
  );
});
