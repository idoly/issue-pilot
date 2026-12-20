import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { eq } from "drizzle-orm";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { createWorkspaceTool } from "../../src/agent/workspace-tool.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { environments, issueRepositories, issueServiceScopes, issueWorkspaces, issues, serviceDeploymentRepositories, serviceDeployments, serviceRepositories, services } from "../../src/db/schema.ts";
import { listEnvironmentServices, planServiceChange } from "../../src/workspace/issue-services.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { claimIssueRoot, pathExists } from "../../src/workspace/state.ts";
import { createBareRemote } from "../helpers/git.ts";
import { registerTestRepositories } from "../helpers/repositories.ts";

async function workspace(t: TestContext, sharedBranch = "main") {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-workspace-scope-"));
  const stateRoot = path.join(root, "state");
  const database = await openApplicationDatabase(path.join(stateRoot, "issues.db"));
  t.after(async () => {
    await database.close();
    await rm(root, { recursive: true, force: true });
  });
  const { db } = database;
  const dev = db.select().from(environments).where(eq(environments.kind, "dev")).get()!;
  const prod = db.select().from(environments).where(eq(environments.kind, "prod")).get()!;
  function service(key: string) {
    const { id: serviceId } = db.insert(services).values({ key, name: key }).returning().get();
    db.insert(serviceDeployments).values({ serviceId, environmentId: dev.id, config: {} }).run();
    const { id: deploymentId } = db.insert(serviceDeployments).values({ serviceId, environmentId: prod.id, config: {} }).returning().get();
    return {
      serviceId,
      async bind(alias: string, url: string, baseBranch = "main") {
        await registerTestRepositories(db, [url]);
        const { id: repositoryId } = db.insert(serviceRepositories).values({ serviceId, alias, url }).returning().get();
        db.insert(serviceDeploymentRepositories).values({ deploymentId, repositoryId, baseBranch }).run();
      },
    };
  }
  const entry = service("entry");
  const extra = service("extra");
  const primary = await createBareRemote(root, { remote: "primary.git", extraBranches: ["release"] });
  const worker = await createBareRemote(root, { source: "worker-source", remote: "worker.git" });
  await entry.bind("api", primary.remote);
  await extra.bind("shared", primary.remote, sharedBranch);
  await extra.bind("jobs", worker.remote);
  const issue = db
    .insert(issues)
    .values({ key: "ISSUE-20261117-001", title: "Scope", type: "defect_fix", serviceId: entry.serviceId, environmentId: dev.id, reporterSubject: issuePilotConfig.bootstrapUser.subject })
    .returning()
    .get();
  await claimIssueRoot(stateRoot, issue.key);
  db.insert(issueWorkspaces).values({ issueId: issue.id, status: "ready", runtimeReady: true }).run();
  const projects = new IssueProjectManager(db, stateRoot);
  const prepare = () => projects.prepare(issue, "dev");
  const initial = await prepare();
  const scopeChanges: Array<string[] | undefined> = [];
  const tool = createWorkspaceTool(db, issue, "dev", projects, {
    environmentServices: listEnvironmentServices(db, issue.environmentId),
    stateRoot,
    runtimeRoot: initial.runtimeRoot,
    commitEnvironment: {},
    networkDomains: [],
    onScopeChanged: (roots) => scopeChanges.push(roots),
  });
  const execute = (input: Parameters<typeof tool.execute>[1]) => tool.execute("scope", input, undefined, undefined, undefined as never);
  return {
    root,
    initial,
    prepare,
    issue,
    db,
    projects,
    extra,
    scopeChanges,
    list: async () => {
      const result = (await execute({ operation: "list" })).structuredContent as {
        services: { key: string; environment: string; included: boolean; repositories: { alias: string; opened: boolean }[] }[];
      };
      return result.services.filter((row) => row.environment === dev.key);
    },
    include: (service: string, repositories?: string[]) => execute({ operation: "include", service, ...(repositories && { repositories }) }),
    remove: (service: string) => execute({ operation: "remove", service }),
    scopes: () =>
      db
        .select()
        .from(issueServiceScopes)
        .all()
        .map((row) => row.serviceId),
    rows: () => db.select().from(issueRepositories).all(),
    ready: () => db.select().from(issueWorkspaces).get()!.runtimeReady,
  };
}

test("a planned alias cannot be redirected before preparing or committing an inclusion", async (t) => {
  const { db, projects, issue, extra, scopes, rows, ready } = await workspace(t);
  const change = planServiceChange(db, issue, extra.serviceId, { operation: "include", repositories: ["jobs"] })!;
  db.update(serviceRepositories).set({ alias: "previous" }).where(eq(serviceRepositories.alias, "jobs")).run();
  db.update(serviceRepositories).set({ alias: "jobs" }).where(eq(serviceRepositories.alias, "shared")).run();
  await assert.rejects(projects.prepare(issue, "dev", { change }), /issue_repository_configuration_changed/);
  assert.deepEqual(rows(), []);
  assert.deepEqual(scopes(), []);
  assert.equal(ready(), true);
});

test("service context opens no code; only requested aliases persist across preparation", async (t) => {
  const { root, initial, prepare, extra, scopeChanges, list, include, scopes, rows, ready } = await workspace(t);
  assert.deepEqual(initial.repositories, []);
  assert.deepEqual(rows(), []);
  const services = await list();
  assert.equal(services.find((row) => row.key === "entry")?.included, true);
  const target = services.find((row) => row.key === "extra")!;
  assert.equal(target.included, false);
  const aliases = target.repositories.map(({ alias }) => alias).sort();
  assert.deepEqual(aliases, ["jobs", "shared"]);
  const jobs = aliases[0]!;
  await assert.rejects(include("extra", [jobs, "unknown"]), /workspace_repository_not_found/);
  assert.deepEqual(scopes(), []);
  assert.deepEqual(rows(), []);
  assert.equal(ready(), true);
  await include("extra");
  assert.deepEqual(scopes(), [extra.serviceId]);
  assert.deepEqual(rows(), []);
  await include("extra", [jobs]);
  const selected = rows();
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.url, path.join(root, "worker.git"));
  assert.equal(await readFile(path.join(selected[0]!.localPath!, "README.md"), "utf8"), "baseline\n");
  assert.equal(await pathExists(path.join(initial.runtimeRoot, "primary")), false);
  const opened = (await list()).find((row) => row.key === "extra")!;
  assert.deepEqual(
    opened.repositories.filter((repo) => repo.opened).map((repo) => repo.alias),
    [jobs],
  );
  assert.equal(ready(), true);
  assert.ok(scopeChanges.at(-1));
  const changes = scopeChanges.length;
  await include("extra", [jobs]);
  assert.equal(scopeChanges.length, changes);
  const added = await createBareRemote(root, { source: "new-source", remote: "new.git" });
  await extra.bind("reports", added.remote);
  assert.deepEqual(
    (await prepare()).repositories.map((repo) => repo.workspacePath),
    [selected[0]!.localPath],
  );
  assert.deepEqual(rows(), selected);
});

test("aliases for one URL share a checkout that survives removal of the extra service", async (t) => {
  const { include, remove, rows, scopes } = await workspace(t);
  await include("entry", ["api"]);
  const selected = rows();
  assert.equal(selected.length, 1);
  await include("extra", ["shared", "jobs"]);
  assert.equal(rows().length, 2);
  const worker = rows().find((row) => row.url !== selected[0]!.url)!;
  await assert.rejects(remove("entry"), /entry_service_cannot_be_removed/);
  await remove("extra");
  assert.deepEqual(scopes(), []);
  assert.deepEqual(rows(), selected);
  assert.equal(await pathExists(worker.localPath!), false);
  assert.equal(await pathExists(selected[0]!.localPath!), true);
});

test("conflicting branches matter only when the shared URL is selected", async (t) => {
  const { extra, include, rows, scopes } = await workspace(t, "release");
  await include("extra", ["jobs"]);
  const selected = rows();
  await assert.rejects(include("entry", ["api"]), /cross_service_repository_branch_conflict/);
  assert.deepEqual(rows(), selected);
  assert.deepEqual(scopes(), [extra.serviceId]);
});

test("dirty removal retires the runtime without losing membership, checkout or edits; include repairs it", async (t) => {
  const { extra, include, remove, rows, scopes, scopeChanges, ready } = await workspace(t);
  await include("extra", ["jobs"]);
  const selected = rows();
  const file = path.join(selected[0]!.localPath!, "README.md");
  await writeFile(file, "unfinished");
  await assert.rejects(remove("extra"), /workspace_has_changes/);
  assert.deepEqual(scopes(), [extra.serviceId]);
  assert.deepEqual(rows(), selected);
  assert.equal(ready(), false);
  assert.deepEqual(scopeChanges.slice(1), [undefined]);
  assert.equal(await readFile(file, "utf8"), "unfinished");
  await include("extra", ["jobs"]);
  assert.equal(ready(), true);
  assert.ok(scopeChanges.at(-1));
  assert.deepEqual(rows(), selected);
  assert.deepEqual(scopes(), [extra.serviceId]);
  assert.equal(await readFile(file, "utf8"), "unfinished");
});

test("failed checkout never publishes new membership or drops existing context on retry", async (t) => {
  const { initial, extra, include, scopes, rows, ready } = await workspace(t);
  const file = path.join(initial.runtimeRoot, "worker");
  await writeFile(file, "issue notes");
  const open = () => include("extra", ["jobs"]);
  await assert.rejects(open(), /workspace_path_already_exists/);
  assert.deepEqual(scopes(), []);
  assert.deepEqual(rows(), []);
  assert.equal(ready(), false);
  await include("extra");
  await assert.rejects(open(), /workspace_path_already_exists/);
  await assert.rejects(open(), /workspace_path_already_exists/);
  assert.deepEqual(scopes(), [extra.serviceId]);
  assert.deepEqual(rows(), []);
  assert.equal(ready(), false);
  assert.equal(await readFile(file, "utf8"), "issue notes");
});
