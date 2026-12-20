import assert from "node:assert/strict";
import { planServiceChange } from "../../src/workspace/issue-services.ts";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../src/db/client.ts";
import { issueRepositories, issues, repositories } from "../../src/db/schema.ts";
import { repositoryWorkspaceNames, WorktreeManager } from "../../src/workspace/git.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { git } from "../helpers/git.ts";
import { loadRoundInputs } from "../../src/agent/round-inputs.ts";
import { createApiFixture, createIssue, createService, servicePayload } from "./fixture.ts";
import type { Configuration, ServiceConfigurationInput } from "../../src/configuration/contracts.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";

const headers = { "x-issue-pilot-subject": issuePilotConfig.bootstrapUser.subject };

test("manages a shared repository catalog and cascades config URLs without rewriting Issue history", async () => {
  const f = await createApiFixture();
  try {
    const url = "git@git.example.test:team/shared.git";
    await createService(f.app, "Alpha", ["test"], [url]);
    await createService(f.app, "Beta", ["test"], [url]);
    const list = await f.app.inject({ method: "GET", url: "/api/repositories" });
    assert.equal(list.headers["cache-control"], "private, no-store");
    const rows = JSON.parse(list.body);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].services.length, 2);
    const revisions = (await f.app.inject({ method: "GET", url: "/api/config" })).json().services.map((service: { revision: number }) => service.revision);
    const id = rows[0].id;
    const issue = await createIssue(f.app, "alpha", "test");
    const issueId = f.engine.enqueued.at(-1)!;
    const connection = openDatabase(f.databaseFile);
    connection.client.prepare("insert into issue_repositories (id,issue_id,url,base_branch,created_at,updated_at) values (?,?,?,?,1,1)").run("historical", issueId, url, "main");
    connection.close();
    assert.equal((await f.app.inject({ method: "DELETE", url: `/api/repositories/${id}`, headers })).statusCode, 409);
    const next = "git@git.example.test:team/renamed.git";
    // The Issue's round is still running; the move neither waits for nor reserves it.
    assert.equal(f.engine.running.has(issueId), true);
    const update = await f.app.inject({ method: "PATCH", url: `/api/repositories/${id}`, headers, payload: { expectedRevision: 0, group: "other", name: "Shared", url: next } });
    assert.equal(update.statusCode, 200, update.body);
    const config = JSON.parse((await f.app.inject({ method: "GET", url: "/api/config" })).body);
    assert.deepEqual(
      config.services.map((service: { repositories: Array<{ url: string }> }) => service.repositories[0]!.url),
      [next, next],
    );
    assert.deepEqual(
      config.services.map((service: { revision: number }) => service.revision),
      revisions.map((revision: number) => revision + 1),
    );
    const detail = JSON.parse((await f.app.inject({ method: "GET", url: `/api/issues/${issue.id}` })).body);
    assert.equal(detail.repositories[0].url, url);
    const db = openDatabase(f.databaseFile);
    assert.equal(db.client.prepare("pragma foreign_key_check").all().length, 0);
    db.close();
    assert.equal((await f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { group: "other", name: "Duplicate", url: next } })).statusCode, 409);
    const unused = await f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { group: "other", name: "Unused", url: "https://git.example.test/unused.git" } });
    assert.equal(unused.statusCode, 201);
    assert.equal((await f.app.inject({ method: "DELETE", url: `/api/repositories/${JSON.parse(unused.body).id}`, headers })).statusCode, 204);
    const invalidService = await f.app.inject({ method: "POST", url: "/api/services", payload: servicePayload("Unregistered") });
    assert.equal(invalidService.statusCode, 400);
    assert.equal(JSON.parse(invalidService.body).error, "repository_not_registered");
  } finally {
    await f.cleanup();
  }
});

test("repository group changes do not stop active Issue sessions or change service configuration", async () => {
  const f = await createApiFixture();
  try {
    const url = "git@git.example.test:team/metadata.git";
    await createService(f.app, "Metadata", ["test"], [url]);
    await createIssue(f.app, "metadata", "test");
    const issueId = f.engine.enqueued.at(-1)!;
    const rows = (await f.app.inject({ method: "GET", url: "/api/repositories" })).json();
    const revision = (await f.app.inject({ method: "GET", url: "/api/config" })).json().services[0].revision;
    const response = await f.app.inject({
      method: "PATCH",
      url: `/api/repositories/${rows[0].id}`,
      headers,
      payload: { group: " Platform Ops ", name: rows[0].name, url, expectedRevision: rows[0].revision },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(f.engine.running.has(issueId), true);
    assert.deepEqual(f.engine.closedSessions, []);
    const saved = (await f.app.inject({ method: "GET", url: "/api/repositories" })).json()[0];
    assert.deepEqual({ ...saved, updatedAt: rows[0].updatedAt }, { ...rows[0], group: "platform ops", revision: rows[0].revision + 1 });
    assert.equal((await f.app.inject({ method: "GET", url: "/api/config" })).json().services[0].revision, revision);
  } finally {
    await f.cleanup();
  }
});

test("repository groups are explicit, can be shared by new repositories, and are independent of URLs", async () => {
  const f = await createApiFixture();
  try {
    const url = "git@git.example.test:digital-biz-projects/mdm/repo.git";
    for (const group of [undefined, " ", "a\nb", "x".repeat(65)]) {
      const response = await f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { name: "Repo", url, group } });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().error, "invalid_repository_group");
    }
    const create = (name: string, url: string, group: string) => f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { name, url, group } });
    const first = await create("Repo", url, " Custom Group ");
    assert.equal(first.statusCode, 201, first.body);
    assert.equal((await create("Another", "https://git.example.test/another.git", "custom group")).statusCode, 201);
    const nextUrl = "git@git.example.test:digital-biz-projects/oms/repo.git";
    const response = await f.app.inject({ method: "PATCH", url: `/api/repositories/${first.json().id}`, headers, payload: { name: "Repo", url: nextUrl, group: "custom group", expectedRevision: 0 } });
    assert.equal(response.statusCode, 200, response.body);
    const rows = (await f.app.inject({ method: "GET", url: "/api/repositories" })).json() as Array<{ url: string; group: string }>;
    assert.deepEqual(
      rows.map((row) => row.group),
      ["custom group", "custom group"],
    );
    assert.ok(rows.some((row) => row.url === nextUrl));
  } finally {
    await f.cleanup();
  }
});

test("repository address changes advance the round inputs of Issues that can see the repository's services, without closing sessions", async () => {
  const f = await createApiFixture();
  const database = openDatabase(f.databaseFile);
  try {
    const original = "git@git.example.test:team/scoped.git";
    await createService(f.app, "Scoped", ["test"], [original]);
    await createService(f.app, "Unrelated", ["test"]);
    await createIssue(f.app, "unrelated", "test");
    const unrelatedIssueId = f.engine.enqueued.at(-1)!;
    const key = () => loadRoundInputs(database.db, unrelatedIssueId).key;
    const catalog = (await f.app.inject({ method: "GET", url: "/api/repositories" })).json() as Array<{ id: string; url: string }>;
    const repository = catalog.find((row) => row.url === original)!;
    const next = "git@git.example.test:team/scoped-next.git";
    let before = key();
    const updated = await f.app.inject({ method: "PATCH", url: `/api/repositories/${repository.id}`, headers, payload: { expectedRevision: 0, group: "other", name: "Scoped", url: next } });
    assert.equal(updated.statusCode, 200, updated.body);
    // The Scoped service still has a test deployment this Issue can describe, so its revision is a round input too.
    assert.notEqual(key(), before);
    const service = database.client.prepare("SELECT id FROM services WHERE key='scoped'").get()!;
    database.client.prepare("INSERT INTO issue_service_scopes(issue_id,service_id,created_at) VALUES(?,?,1)").run(unrelatedIssueId, String(service.id));
    const final = "git@git.example.test:team/scoped-final.git";
    before = key();
    // The Issue's round is still running; the move neither waits for it nor closes its session.
    assert.equal(f.engine.running.has(unrelatedIssueId), true);
    const applied = await f.app.inject({ method: "PATCH", url: `/api/repositories/${repository.id}`, headers, payload: { expectedRevision: 1, group: "other", name: "Scoped", url: final } });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.notEqual(key(), before);
    assert.deepEqual(f.engine.closedSessions, []);
  } finally {
    database.close();
    await f.cleanup();
  }
});

test("rejects embedded credentials, unsupported URLs, and nondeveloper repository mutations", async () => {
  const f = await createApiFixture();
  try {
    for (const url of ["https://user:secret@git.example.test/repo.git", "https://git.example.test/repo.git?token=secret", "/tmp/repo.git", "file:///tmp/repo", "http://git.example.test/repo.git"]) {
      const response = await f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { group: "other", name: "Invalid", url } });
      assert.equal(response.statusCode, 400, response.body);
    }
    await f.app.inject({ method: "POST", url: "/api/users", headers, payload: { subject: "product", name: "Product", email: "product@example.test", role: "product" } });
    const response = await f.app.inject({
      method: "POST",
      url: "/api/repositories",
      headers: { "x-issue-pilot-subject": "product" },
      payload: { group: "other", name: "No", url: "git@git.example.test:no.git" },
    });
    assert.equal(response.statusCode, 403);
  } finally {
    await f.cleanup();
  }
});

test("catalog URL changes invalidate service drafts even when the original URL is registered again", async () => {
  const f = await createApiFixture();
  try {
    await createService(f.app, "Revision", ["test"]);
    const prior = (await f.app.inject({ method: "GET", url: "/api/config" })).json<Configuration>().services[0]!;
    const repository = (await f.app.inject({ method: "GET", url: "/api/repositories" })).json()[0];
    const nextUrl = "git@example.test:team/new-location.git";
    assert.equal(
      (
        await f.app.inject({
          method: "PATCH",
          url: `/api/repositories/${repository.id}`,
          headers,
          payload: { group: "other", expectedRevision: repository.revision, name: repository.name, url: nextUrl },
        })
      ).statusCode,
      200,
    );
    assert.equal((await f.app.inject({ method: "POST", url: "/api/repositories", headers, payload: { group: "other", name: "Original upstream", url: repository.url } })).statusCode, 201);
    const oldDraft: ServiceConfigurationInput & { expectedRevision: number } = {
      name: prior.name,
      description: prior.description,
      expectedRevision: prior.revision,
      repositories: prior.repositories,
      deployments: prior.deployments.map((row) => ({
        environmentKey: row.environmentKey,
        capabilities: [],
        repositoryBranches: row.repositoryBranches.map((branch) => ({ repositoryAlias: branch.repositoryAlias, baseBranch: branch.baseBranch })),
      })),
    };
    const stale = await f.app.inject({ method: "PATCH", url: "/api/services/revision", headers, payload: oldDraft });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error, "configuration_changed");
    const current = (await f.app.inject({ method: "GET", url: "/api/config" })).json<Configuration>().services[0]!;
    assert.equal(current.repositories[0]!.url, nextUrl);
    assert.equal(current.revision, prior.revision + 1);
  } finally {
    await f.cleanup();
  }
});

test("development services require SSH while analysis-only services retain HTTPS, including catalog edits", async () => {
  const fixture = await createApiFixture();
  try {
    const https = "https://git.example.test/analysis.git";
    await createService(fixture.app, "AnalysisHttps", ["prod", "test"], [https]);
    const definition = servicePayload("InvalidDev", ["dev"], [https]);
    const blocked = await fixture.app.inject({ method: "POST", url: "/api/services", headers, payload: definition });
    assert.equal(blocked.statusCode, 400, blocked.body);
    assert.equal(blocked.json().error, "development_repository_ssh_url_required");
    const ssh = "git@git.example.test:development.git";
    await createService(fixture.app, "ValidDev", ["dev"], [ssh]);
    const catalog = (await fixture.app.inject({ url: "/api/repositories" })).json();
    const repository = catalog.find((row: { url: string }) => row.url === ssh);
    const changed = await fixture.app.inject({
      method: "PATCH",
      url: `/api/repositories/${repository.id}`,
      headers,
      payload: { name: repository.name, group: repository.group, url: "https://git.example.test/development.git", expectedRevision: repository.revision },
    });
    assert.equal(changed.statusCode, 400, changed.body);
    assert.equal(changed.json().error, "development_repository_ssh_url_required");
    const saved = (await fixture.app.inject({ url: "/api/repositories" })).json().find((row: { id: string }) => row.id === repository.id);
    assert.equal(saved.url, ssh);
    assert.equal(saved.revision, repository.revision);
  } finally {
    await fixture.cleanup();
  }
});

test("an unresolved development Issue's branch blocks moving its repository or dropping it from the service", async () => {
  const fixture = await createApiFixture();
  try {
    const bound = "git@git.example.test:team/bound.git";
    const kept = "git@git.example.test:team/kept.git";
    await createService(fixture.app, "Bound", ["dev"], [bound, kept]);
    const issue = await createIssue(fixture.app, "bound", "dev");
    const issueId = fixture.engine.enqueued.at(-1)!;
    fixture.engine.running.clear();
    const database = openDatabase(fixture.databaseFile);
    try {
      database.client
        .prepare("INSERT INTO issue_repositories(id,issue_id,url,base_branch,working_branch,local_path,workspace_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,1)")
        .run("bound", issueId, bound, "main", `hotfix-${issue.id}`, "/unused/bound", "bound");
    } finally {
      database.close();
    }
    const repository = (await fixture.app.inject({ url: "/api/repositories" })).json().find((row: { url: string }) => row.url === bound);
    const move = { name: repository.name, group: repository.group, url: "git@git.example.test:team/moved.git", expectedRevision: repository.revision };
    const moved = await fixture.app.inject({ method: "PATCH", url: `/api/repositories/${repository.id}`, headers, payload: move });
    assert.equal(moved.statusCode, 409, moved.body);
    assert.equal(moved.json().error, "repository_has_development_bindings");
    const revision = () => fixture.app.inject({ url: "/api/config" }).then((response) => response.json().services.find((service: { key: string }) => service.key === "bound").revision);
    const drop = { ...servicePayload("Bound", ["dev"], [kept]), expectedRevision: await revision() };
    const dropped = await fixture.app.inject({ method: "PATCH", url: "/api/services/bound", headers, payload: drop });
    assert.equal(dropped.statusCode, 409, dropped.body);
    assert.equal(dropped.json().error, "repository_has_development_bindings");
    assert.deepEqual(fixture.engine.closedSessions, []);

    // Resolved Issues keep the row as history and no longer block.
    const reopened = openDatabase(fixture.databaseFile);
    try {
      reopened.client.prepare("UPDATE issues SET status='resolved', resolved_at=1 WHERE id=?").run(issueId);
    } finally {
      reopened.close();
    }
    const applied = await fixture.app.inject({ method: "PATCH", url: "/api/services/bound", headers, payload: { ...drop, expectedRevision: await revision() } });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal((await fixture.app.inject({ method: "PATCH", url: `/api/repositories/${repository.id}`, headers, payload: move })).statusCode, 200);
  } finally {
    await fixture.cleanup();
  }
});

test("a development round does not record a branch on a repository a configuration write unbound while it prepared", async () => {
  const fixture = await createApiFixture();
  const database = openDatabase(fixture.databaseFile);
  try {
    const source = path.join(fixture.root, "remote");
    await git(["init", "-b", "main", source]);
    await writeFile(path.join(source, "README.md"), "production\n");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "production"]);
    await createService(fixture.app, "Racing", ["dev"]);
    // The API permits only HTTPS/SSH; this isolated fixture fetches from a local Git source.
    database.client.exec("PRAGMA foreign_keys = ON");
    await database.db.update(repositories).set({ url: source });
    const created = await createIssue(fixture.app, "racing", "dev");
    const [issue] = await database.db
      .select()
      .from(issues)
      .where(eq(issues.key, String(created.id)));
    const worktrees = new WorktreeManager(fixture.root);
    const prepareBatch = worktrees.prepareBatch.bind(worktrees);
    // The repository moves after preparation read the binding and before it records the new branch. The move's own
    // binding check passed: no branch was recorded yet.
    worktrees.prepareBatch = (input) =>
      prepareBatch({
        ...input,
        finalize: async (prepared) => {
          await database.db.update(repositories).set({ url: `${source}.moved` });
          return input.finalize(prepared);
        },
      });
    const projects = new IssueProjectManager(database.db, fixture.root, worktrees);
    await assert.rejects(projects.prepare(issue!, "dev", { change: planServiceChange(database.db, issue!, issue!.serviceId, { operation: "include", repositories: ["racing-1"] })! }), {
      message: "issue_repository_configuration_changed",
    });
    assert.deepEqual(await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id)), []);
    // The worktree created for the unbound repository was discarded with the failed preparation.
    const name = repositoryWorkspaceNames([source]).get(source)!;
    await assert.rejects(access(path.join(issueRoot(fixture.root, issue!.key), name)), { code: "ENOENT" });
  } finally {
    database.close();
    await fixture.cleanup();
  }
});
