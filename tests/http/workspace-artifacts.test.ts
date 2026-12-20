import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../src/db/client.ts";
import { issues, repositories, subjects } from "../../src/db/schema.ts";
import type { WorkspaceArtifact } from "../../src/http/contracts.ts";
import { planServiceChange } from "../../src/workspace/issue-services.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { issueRoot } from "../../src/workspace/state.ts";
import { createBareRemote, git } from "../helpers/git.ts";
import { createApiFixture, createIssue, createService } from "./fixture.ts";

test("admin cleans only selected ignored build output after rechecking the checkout, identity, file set and Agent reservation", async (t) => {
  const f = await createApiFixture();
  const db = openDatabase(f.databaseFile);
  t.after(async () => {
    db.close();
    await f.cleanup();
  });
  const { remote } = await createBareRemote(f.root, { files: { "app/pom.xml": "project", "app/target/kept.jar": "tracked", "package.json": "{}" } });
  await createService(f.app, "Build", ["dev"]);
  db.client.exec("PRAGMA foreign_keys = ON");
  await db.db.update(repositories).set({ url: remote });
  const { id } = await createIssue(f.app, "build", "dev");
  const url = `/api/issues/${id}/workspace/artifacts/`;
  const headers = { "x-issue-pilot-subject": db.db.select().from(subjects).get()!.subject };
  const preview = () => f.app.inject({ method: "POST", headers, url: url + "preview" });
  const clean = (tokens: string[]) => f.app.inject({ method: "POST", headers, url: url + "clean", payload: { tokens } });
  await db.db.insert(subjects).values({ subject: "ordinary", role: "product" });
  for (const action of ["preview", "clean"]) {
    const denied = await f.app.inject({ method: "POST", url: url + action, headers: { "x-issue-pilot-subject": "ordinary" } });
    assert.equal(denied.statusCode, 403);
  }
  assert.equal((await preview()).statusCode, 409);
  f.engine.running.clear();
  const issue = db.db
    .select()
    .from(issues)
    .where(eq(issues.key, String(id)))
    .get()!;
  const project = await new IssueProjectManager(db.db, f.root).prepare(issue, "dev", {
    change: planServiceChange(db.db, issue, issue.serviceId, { operation: "include", repositories: ["build-1"] })!,
  });
  const repo = project.repositories[0]!.workspacePath;
  const target = join(repo, "app/target");
  const output = join(target, "generated.jar");
  const evidence = join(issueRoot(f.root, issue.key), "evidence.jar");
  await writeFile(evidence, "user");
  await writeFile(output, "built");
  await writeFile(join(target, "source.java"), "untracked");
  await mkdir(join(target, "nested", ".git"), { recursive: true });
  await writeFile(join(target, "nested", "app.jar"), "nested");
  await writeFile(join(target, "local.jar"), "unignored");
  await symlink(evidence, join(target, "outside.jar"));
  await mkdir(join(repo, "dist"));
  await writeFile(join(repo, "dist/bundle.js"), "bundle");
  assert.deepEqual((await preview()).json().artifacts, []);
  await writeFile(join(repo, ".gitignore"), "app/target/*\n!app/target/local.jar\ndist/\n");
  await git(["-C", repo, "add", ".gitignore"]);
  const scan = async () => {
    const response = await preview();
    assert.equal(response.statusCode, 200, response.body);
    return response.json().artifacts as WorkspaceArtifact[];
  };
  const initial = await scan();
  assert.deepEqual(initial.map((item) => [item.path.split("/").at(-1), item.fileCount]).sort(), [
    ["dist", 1],
    ["target", 1],
  ]);
  assert.equal((await clean(["../../outside"])).statusCode, 400);
  assert.equal((await clean(["f".repeat(64)])).statusCode, 409);
  const tokens = initial.map((item) => item.token);
  f.engine.closeSessionHook = async () => writeFile(output, "replacement");
  assert.equal((await clean(tokens)).statusCode, 409);
  f.engine.closeSessionHook = undefined;
  assert.equal(await readFile(output, "utf8"), "replacement");
  const selected = (await scan()).find((item) => item.path.endsWith("/target"))!;
  const result = await clean([selected.token]);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().removed, 1);
  assert.equal((await clean([selected.token])).statusCode, 409);
  await assert.rejects(readFile(output), { code: "ENOENT" });
  for (const [file, contents] of [
    ["app/target/kept.jar", "tracked"],
    ["app/target/source.java", "untracked"],
    ["app/target/outside.jar", "user"],
    ["app/target/local.jar", "unignored"],
    ["dist/bundle.js", "bundle"],
  ] as const)
    assert.equal(await readFile(join(repo, file), "utf8"), contents);
});

test("Maven cleanup retains local builds, damaged downloads, links, working files and unknown directories", async (t) => {
  const f = await createApiFixture();
  t.after(() => f.cleanup());
  await createService(f.app, "Cache");
  const { id } = await createIssue(f.app, "cache", "test");
  f.engine.running.clear();
  const root = issueRoot(f.root, String(id));
  const dir = join(root, ".maven-cache/team/example/1");
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, "archive.jar"), "unique");
  await link(join(root, "archive.jar"), join(dir, "linked.jar"));
  await symlink(root, join(dir, "pointer"));
  const sha = createHash("sha1").update("unique").digest("hex");
  for (const name of ["download", "local", "broken", "linked", "unknown"]) {
    if (name !== "linked") await writeFile(join(dir, name + ".jar"), name === "broken" ? "changed" : "unique");
    await writeFile(join(dir, name + ".jar.sha1"), sha);
  }
  await writeFile(join(dir, "_remote.repositories"), "download.jar>central=\nlocal.jar>=\nbroken.jar>central=\nlinked.jar>central=\n");
  const url = `/api/issues/${id}/workspace/artifacts/`;
  const preview = await f.app.inject({ method: "POST", url: url + "preview" });
  assert.equal(preview.statusCode, 200, preview.body);
  const [cache] = preview.json().artifacts;
  assert.equal(cache.path, ".maven-cache");
  assert.equal(cache.fileCount, 1);
  const clean = await f.app.inject({ method: "POST", url: url + "clean", payload: { tokens: [cache.token] } });
  assert.equal(clean.statusCode, 200, clean.body);
  await assert.rejects(readFile(join(dir, "download.jar")), { code: "ENOENT" });
  for (const name of ["local", "broken", "linked", "unknown"]) assert.ok(await readFile(join(dir, name + ".jar")));
  assert.equal(await readFile(join(root, "archive.jar"), "utf8"), "unique");
});
