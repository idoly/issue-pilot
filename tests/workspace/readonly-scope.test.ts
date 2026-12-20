import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createWorkspaceTool } from "../../src/agent/workspace-tool.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { openDatabase } from "../../src/db/client.ts";
import {
  environments,
  issueRepositories,
  issueServiceScopes,
  issues,
  issueWorkspaces,
  repositories,
  serviceDeploymentRepositories,
  serviceDeployments,
  serviceRepositories,
  services,
  subjects,
} from "../../src/db/schema.ts";
import { listEnvironmentServices, planServiceChange } from "../../src/workspace/issue-services.ts";
import { prepareIssueRuntime } from "../../src/workspace/runtime.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { repositoryStorePath, WorktreeManager } from "../../src/workspace/git.ts";
import { claimIssueRoot, issueRoot, sharedCheckoutsRoot } from "../../src/workspace/state.ts";
import { createBareRemote } from "../helpers/git.ts";
import { registerTestRepositories } from "../helpers/repositories.ts";

async function fixture(kind: "test" | "prod") {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-readonly-scope-"));
  const state = path.join(root, "state");
  const file = path.join(state, "issues.db");
  const db = await openApplicationDatabase(file);
  const observer = openDatabase(file);
  const close = async () => {
    await observer.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const [env] = await db.db.select().from(environments).where(eq(environments.kind, kind));
    const addService = async (key: string) => {
      const { remote } = await createBareRemote(root, { remote: `${key}.git`, source: `${key}-seed` });
      await registerTestRepositories(db.db, [remote]);
      const [service] = await db.db.insert(services).values({ key, name: key }).returning();
      const [repository] = await db.db.insert(serviceRepositories).values({ serviceId: service!.id, alias: key, url: remote }).returning();
      const [deployment] = await db.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: env!.id, config: {} }).returning();
      await db.db.insert(serviceDeploymentRepositories).values({ deploymentId: deployment!.id, repositoryId: repository!.id, baseBranch: "main" });
      return { url: remote, serviceId: service!.id, deploymentId: deployment!.id };
    };
    const primary = await addService("entry");
    const extra = await addService("extra");
    await db.db.insert(subjects).values({ subject: "reviewer", role: "test" });
    const [issue] = await db.db
      .insert(issues)
      .values({ key: "ISSUE-20261128-001", title: "Scope fixture", type: "smart_analysis", serviceId: primary.serviceId, environmentId: env!.id, reporterSubject: "reviewer" })
      .returning();
    await claimIssueRoot(state, issue!.key);
    const dir = issueRoot(state, issue!.key);
    await db.db.insert(issueWorkspaces).values({ issueId: issue!.id, status: "ready", runtimeReady: true });
    const git = new WorktreeManager(state);
    const project = new IssueProjectManager(db.db, state, git);
    await project.prepare(issue!, kind, { change: planServiceChange(db.db, issue!, issue!.serviceId, { operation: "include", repositories: ["entry"] })! });
    const notifications: (string[] | undefined)[] = [];
    const tool = createWorkspaceTool(db.db, issue!, kind, project, {
      environmentServices: listEnvironmentServices(db.db, issue!.environmentId),
      stateRoot: state,
      runtimeRoot: dir,
      commitEnvironment: {},
      networkDomains: [],
      onScopeChanged: (r) => notifications.push(r),
    });
    const change = (operation: "include" | "remove", signal?: AbortSignal) =>
      tool.execute(operation, { operation, service: "extra", ...(operation === "include" ? { repositories: ["extra"] } : {}) }, signal, undefined, {} as never);
    const snapshot = async () => ({
      members: (await observer.db.select().from(issueServiceScopes)).map((row) => row.serviceId),
      urls: (await observer.db.select().from(issueRepositories)).map((row) => row.url).sort(),
      ready: (await observer.db.select().from(issueWorkspaces))[0]!.runtimeReady,
    });
    return { db, observer, primary, extra, prepare: () => project.prepare(issue!, kind), issueId: issue!.id, dir, state, git, change, snapshot, notifications, close };
  } catch (error) {
    await close();
    throw error;
  }
}

for (const operation of ["prepare", "include", "remove"] as const)
  test(`historical URL drift cannot erase a selection during ${operation}`, async (t) => {
    const f = await fixture(operation === "prepare" ? "prod" : "test");
    t.after(f.close);
    if (operation === "remove") await f.change("include");
    const rows = await f.observer.db.select().from(issueRepositories);
    const state = await f.snapshot();
    const link = await readlink(path.join(f.dir, "entry"));
    const manifest = await readFile(path.join(f.dir, ".issue-runtime.json"));
    const moved = f.primary.url + ".moved";
    await f.db.db.update(repositories).set({ url: moved }).where(eq(repositories.url, f.primary.url));
    await assert.rejects(operation === "prepare" ? f.prepare() : f.change(operation), /issue_repository_configuration_changed/);
    assert.deepEqual(await f.observer.db.select().from(issueRepositories), rows);
    assert.deepEqual(await f.snapshot(), state);
    assert.equal(await readlink(path.join(f.dir, "entry")), link);
    assert.deepEqual(await readFile(path.join(f.dir, ".issue-runtime.json")), manifest);
    await f.db.db.update(repositories).set({ url: f.primary.url }).where(eq(repositories.url, moved));
    await f.prepare();
    assert.deepEqual(await f.snapshot(), state);
  });

test("revoked membership cannot implicitly retire a recorded repository or grant a new round access", async (t) => {
  const f = await fixture("test");
  t.after(f.close);
  await f.change("include");
  await f.db.db.delete(issueServiceScopes).where(eq(issueServiceScopes.issueId, f.issueId));
  const before = await f.snapshot();
  const prepare = t.mock.method(f.git, "prepareShared");
  await assert.rejects(f.prepare(), /issue_repository_configuration_changed/);
  assert.equal(prepare.mock.callCount(), 0);
  assert.deepEqual(await f.snapshot(), before);
});

test("a failed first empty publication leaves no manifest and preserves ordinary files", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "issue-pilot-empty-runtime-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const key = "ISSUE-20261128-002";
  await claimIssueRoot(state, key);
  const root = issueRoot(state, key);
  await writeFile(path.join(root, "evidence"), "keep");
  await assert.rejects(
    prepareIssueRuntime(state, key, [], "read", [], async () => {
      assert.ok((await readdir(root)).includes(".issue-runtime.json"));
      throw new Error("fixture_commit_failure");
    }),
    /fixture_commit_failure/,
  );
  assert.deepEqual(await readdir(root), ["evidence"]);
});

test("rollback preserves a replaced publication and reports both failures", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "issue-pilot-runtime-conflict-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const key = "ISSUE-20261128-003";
  await claimIssueRoot(state, key);
  const entry = path.join(issueRoot(state, key), "extra");
  const repository = { name: "extra", repositoryPath: path.join(sharedCheckoutsRoot(state), "checkout") };
  const failure = new Error("fixture_commit_failure");
  await assert.rejects(
    prepareIssueRuntime(state, key, [repository], "read", [], async () => {
      await rm(entry);
      await writeFile(entry, "keep");
      throw failure;
    }),
    (error) => error instanceof AggregateError && error.message === "issue_runtime_rollback_failed" && error.errors[0] === failure && error.errors[1].message === "issue_runtime_entry_changed",
  );
  assert.equal(await readFile(entry, "utf8"), "keep");
});

test("a rejected read-only include never commits the candidate repositories", async () => {
  const f = await fixture("test");
  try {
    const collision = path.join(f.dir, "extra");
    await writeFile(collision, "keep ordinary evidence", { flag: "wx" });
    await assert.rejects(f.change("include"), /issue_runtime_path_collision/);
    assert.deepEqual(await f.snapshot(), { members: [], urls: [f.primary.url], ready: false });
    assert.deepEqual([...f.notifications], [undefined]);
    assert.equal(await readFile(collision, "utf8"), "keep ordinary evidence");
    await rm(collision);
    await f.change("include");
    await f.change("include");
    assert.deepEqual(await f.snapshot(), { members: [f.extra.serviceId], urls: [f.primary.url, f.extra.url].sort(), ready: true });
    assert.equal(f.notifications.length, 2);
    const extraStore = repositoryStorePath(f.state, f.extra.url);
    assert.ok(f.notifications[1]?.includes(extraStore));
    await f.change("remove");
    await f.change("remove");
    assert.deepEqual(await f.snapshot(), { members: [], urls: [f.primary.url], ready: true });
    assert.equal(f.notifications.length, 3);
    assert.ok(f.notifications[2]?.includes(repositoryStorePath(f.state, f.primary.url)));
    assert.equal(f.notifications[2]?.includes(extraStore), false);
  } finally {
    await f.close();
  }
});

test("a concurrent membership change is not adopted or reverted by a stale read-only plan", async (t) => {
  const f = await fixture("prod");
  try {
    const prepare = f.git.prepareShared.bind(f.git);
    t.mock.method(
      f.git,
      "prepareShared",
      async (...args: Parameters<typeof prepare>) => {
        const checkout = await prepare(...args);
        await f.observer.db.insert(issueServiceScopes).values({ issueId: f.issueId, serviceId: f.extra.serviceId });
        return checkout;
      },
      { times: 1 },
    );
    await assert.rejects(f.change("include"), /issue_scope_changed/);
    assert.deepEqual(await f.snapshot(), { members: [f.extra.serviceId], urls: [f.primary.url], ready: false });
    assert.deepEqual([...f.notifications], [undefined]);
    await f.change("include");
    assert.deepEqual(await f.snapshot(), { members: [f.extra.serviceId], urls: [f.primary.url, f.extra.url].sort(), ready: true });
  } finally {
    await f.close();
  }
});

for (const failure of ["cancel", "changed deployment", "moved removal target", "commit"] as const)
  test(`read-only scope stays unpublished during preparation and after ${failure}`, async (t) => {
    const f = await fixture("prod");
    try {
      // A failed removal must preserve the old membership and repository row.
      const moved = f.extra.url + ".moved";
      const removing = failure === "commit" || failure === "moved removal target";
      if (removing) await f.change("include");
      const before = await f.snapshot();
      const manifest = path.join(f.dir, ".issue-runtime.json");
      const previous = await readFile(manifest, "utf8");
      const extra = path.join(f.dir, "extra");
      const target = removing ? await readlink(extra) : undefined;
      const ctrl = new AbortController();
      const prepare = f.git.prepareShared.bind(f.git);
      let observed = false;
      const hook = t.mock.method(f.git, "prepareShared", async (...args: Parameters<typeof prepare>) => {
        const checkout = await prepare(...args);
        if (!observed) {
          observed = true;
          assert.deepEqual(await f.snapshot(), { ...before, ready: false });
          if (failure === "moved removal target") await f.db.db.update(repositories).set({ url: moved }).where(eq(repositories.url, f.extra.url));
          if (failure === "cancel") ctrl.abort(new Error("fixture_abort"));
          if (failure === "changed deployment")
            await f.observer.db.update(serviceDeploymentRepositories).set({ baseBranch: "changed" }).where(eq(serviceDeploymentRepositories.deploymentId, f.extra.deploymentId));
        }
        return checkout;
      });
      if (failure === "commit")
        f.db.client.exec("CREATE TRIGGER fail_ready BEFORE UPDATE OF runtime_ready ON issue_workspaces WHEN NEW.runtime_ready=1 BEGIN SELECT RAISE(ABORT,'fixture_commit_failure'); END");
      await assert.rejects(
        f.change(removing ? "remove" : "include", ctrl.signal),
        failure === "cancel" ? /fixture_abort/ : failure === "commit" ? /Failed query|fixture_commit_failure/i : /issue_repository_configuration_changed/,
      );
      assert.equal(observed, true);
      assert.deepEqual(await f.snapshot(), { ...before, ready: false });
      assert.equal(await readFile(manifest, "utf8"), previous);
      if (removing) {
        assert.equal(await readlink(extra), target);
        assert.equal(await readFile(path.join(extra, "README.md"), "utf8"), "baseline\n");
      } else assert.ok(!(await readdir(f.dir)).includes("extra"));
      assert.equal(f.notifications.length, removing ? 2 : 1);
      assert.equal(f.notifications.at(-1), undefined);
      hook.mock.restore();
      if (failure === "commit") f.db.client.exec("DROP TRIGGER fail_ready");
      if (failure === "moved removal target") await f.db.db.update(repositories).set({ url: f.extra.url }).where(eq(repositories.url, moved));
      if (failure === "changed deployment")
        await f.observer.db.update(serviceDeploymentRepositories).set({ baseBranch: "main" }).where(eq(serviceDeploymentRepositories.deploymentId, f.extra.deploymentId));
      await f.change(removing ? "remove" : "include");
      assert.deepEqual(await f.snapshot(), { members: removing ? [] : [f.extra.serviceId], urls: removing ? [f.primary.url] : [f.primary.url, f.extra.url].sort(), ready: true });
    } finally {
      await f.close();
    }
  });
