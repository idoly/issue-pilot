import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  const url = "/api/workspaces/artifacts/";
  const headers = { "x-issue-pilot-subject": db.db.select().from(subjects).get()!.subject };
  const preview = () => f.app.inject({ method: "POST", headers, url: url + "preview" });
  const clean = (tokens: string[]) => f.app.inject({ method: "POST", headers, url: url + "clean", payload: { selections: tokens.map((token) => ({ issueKey: id, token })) } });
  await db.db.insert(subjects).values({ subject: "ordinary", role: "product" });
  for (const action of ["preview", "clean"]) {
    const denied = await f.app.inject({ method: "POST", url: url + action, headers: { "x-issue-pilot-subject": "ordinary" } });
    assert.equal(denied.statusCode, 403);
  }
  const forbidden = await f.app.inject({ url: "/api/issues/" + id + "/workspace/usage", headers: { "x-issue-pilot-subject": "ordinary" } });
  assert.equal(forbidden.statusCode, 403);
  assert.deepEqual((await preview()).json(), { artifacts: [], skipped: [{ issueKey: id, reason: "issue_already_running" }] });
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
  const url = "/api/workspaces/artifacts/";
  const preview = await f.app.inject({ method: "POST", url: url + "preview" });
  assert.equal(preview.statusCode, 200, preview.body);
  const [cache] = preview.json().artifacts;
  assert.equal(cache.path, ".maven-cache");
  assert.equal(cache.fileCount, 1);
  const clean = await f.app.inject({ method: "POST", url: url + "clean", payload: { selections: [{ issueKey: id, token: cache.token }] } });
  assert.equal(clean.statusCode, 200, clean.body);
  await assert.rejects(readFile(join(dir, "download.jar")), { code: "ENOENT" });
  for (const name of ["local", "broken", "linked", "unknown"]) assert.ok(await readFile(join(dir, name + ".jar")));
  assert.equal(await readFile(join(root, "archive.jar"), "utf8"), "unique");
});

async function createMavenDownload(root: string) {
  const dir = join(root, ".maven-cache/repo");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "_remote.repositories"), "example.jar>central=\n");
  await writeFile(join(dir, "example.jar"), "download");
  await writeFile(join(dir, "example.jar.sha1"), createHash("sha1").update("download").digest("hex"));
  return join(dir, "example.jar");
}

test("disconnecting after the cleanup body was read stops revalidation before deletion", async (t) => {
  const f = await createApiFixture();
  t.after(() => f.cleanup());
  await createService(f.app, "Cache");
  const { id } = await createIssue(f.app, "cache", "test");
  f.engine.running.clear();
  await createMavenDownload(issueRoot(f.root, String(id)));
  const url = (await f.app.listen({ host: "127.0.0.1", port: 0 })) + "/api/workspaces/artifacts/";
  const preview = async () => {
    const response = await fetch(url + "preview", { method: "POST" });
    assert.equal(response.status, 200);
    return (await response.json()).artifacts;
  };
  const [artifact] = await preview();
  const body = JSON.stringify({ selections: [{ issueKey: id, token: artifact.token }] });
  const controller = new AbortController();
  f.app.server.once("request", (_request, response) => {
    f.engine.closeSessionHook = async () => {
      const closed = once(response, "close", { signal: AbortSignal.timeout(5000) });
      controller.abort();
      await closed;
    };
  });
  const clean = (signal: AbortSignal | null = null) => fetch(url + "clean", { method: "POST", headers: { "content-type": "application/json" }, body, signal });
  await assert.rejects(clean(controller.signal), { name: "AbortError" });
  await t.waitFor(() => assert.equal(f.engine.reservations.size, 0));
  f.engine.closeSessionHook = undefined;
  assert.deepEqual(await preview(), [artifact]);
  const result = await clean();
  assert.equal((await result.json()).removed, 1);
});

test("one preview skips busy Issues and cleanup rechecks each selected Issue without replaying partial success", async (t) => {
  const f = await createApiFixture();
  t.after(() => f.cleanup());
  await createService(f.app, "Batch");
  const url = "/api/workspaces/artifacts/";
  const preview = async () => (await f.app.inject({ method: "POST", url: url + "preview" })).json();
  const clean = (selections: unknown[]) => f.app.inject({ method: "POST", url: url + "clean", payload: { selections } });
  const make = async () => {
    const { id } = await createIssue(f.app, "batch", "test");
    return { key: id, file: await createMavenDownload(issueRoot(f.root, String(id))) };
  };
  const first = await make();
  f.engine.running.clear();
  const second = await make();
  const partial = await preview();
  assert.deepEqual(
    partial.artifacts.map((x: WorkspaceArtifact) => x.issueKey),
    [first.key],
  );
  assert.equal(partial.skipped[0].issueKey, second.key);
  f.engine.running.clear();
  const select = async () => ((await preview()).artifacts as WorkspaceArtifact[]).sort((a, b) => a.issueKey.localeCompare(b.issueKey)).map(({ issueKey, token }) => ({ issueKey, token }));
  const choices = await select();
  assert.equal(choices.length, 2);
  assert.equal((await clean([])).statusCode, 400);
  assert.equal((await clean([choices[0], choices[0]])).statusCode, 400);
  assert.equal((await clean([{ ...choices[0], issueKey: second.key }])).statusCode, 409);
  assert.equal((await clean([choices[0], { ...choices[1], path: "/outside" }])).statusCode, 400);
  assert.equal(await readFile(first.file, "utf8"), "download");
  await writeFile(second.file, "changed");
  const result = await clean(choices);
  assert.equal(result.statusCode, 500);
  assert.match(result.body, /workspace_artifact_cleanup_incomplete/);
  await assert.rejects(readFile(first.file), { code: "ENOENT" });
  assert.equal(await readFile(second.file, "utf8"), "changed");
  assert.deepEqual(await select(), []);
  await writeFile(first.file, "download");
  await writeFile(second.file, "download");
  const done = await clean(await select());
  assert.equal(done.statusCode, 200);
  assert.equal(done.json().removed, 2);
  assert.deepEqual(await select(), []);
});

test("package cleanup removes only verified cache content and keeps work files, installs, nested repos and links", async (t) => {
  const f = await createApiFixture();
  t.after(() => f.cleanup());
  await createService(f.app, "Tools");
  const { id } = await createIssue(f.app, "tools", "test");
  f.engine.running.clear();
  const root = issueRoot(f.root, String(id));
  const write = async (relative: string, body: string) => {
    const file = join(root, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
    return file;
  };
  const npm = ".tools/npm-cache/_cacache";
  const pnpm = ".tools/store/v3/files";
  const sha = (value: string) => createHash("sha512").update(value).digest("hex");
  const blob = (value: string) => sha(value).slice(0, 2) + "/" + sha(value).slice(2);
  const tarball = (value: string) => "content-v2/sha512/" + sha(value).slice(0, 2) + "/" + sha(value).slice(2, 4) + "/" + sha(value).slice(4);
  await write(".tools/node_modules/tool/index.js", "installed");
  const npmFile = await write(npm + "/" + tarball("download"), "download");
  const pnpmFile = await write(pnpm + "/" + blob("script") + "-exec", "script");
  const preview = async () => {
    const r = await f.app.inject({ method: "POST", url: "/api/workspaces/artifacts/preview" });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().skipped, []);
    return r.json().artifacts as WorkspaceArtifact[];
  };
  assert.deepEqual(await preview(), []);
  const key = "make-fetch-happen:request-cache:https://registry.example.test/a.tgz";
  const record = JSON.stringify({ key, integrity: "sha512-" + Buffer.from(sha("download"), "hex").toString("base64") });
  const address = createHash("sha256").update(key).digest("hex");
  const indexPath = npm + "/index-v5/" + address.slice(0, 2) + "/" + address.slice(2, 4) + "/" + address.slice(4);
  const index = await write(indexPath, "damaged");
  assert.deepEqual(await preview(), []);
  await writeFile(index, "\n" + createHash("sha1").update(record).digest("hex") + "\t" + record);
  const keep = [
    await write(npm + "/index-v5/metadata", "index"),
    await write(pnpm + "/" + blob("pkg") + "-index.json", JSON.stringify({ files: { "index.js": { integrity: "sha512-" + Buffer.from(sha("script"), "hex").toString("base64") } } })),
    await write(pnpm + "/" + blob("changed"), "modified"),
    await write(pnpm + "/" + blob("unindexed"), "unindexed"),
    await write(pnpm + "/aa/report.csv", "user"),
    await write(npm + "/" + tarball("modified"), "locally modified"),
    join(root, ".tools/node_modules/tool/index.js"),
    await write("result.json", "user"),
    await write(".issue-git/npm-cache/_cacache/index-v5/index", "private"),
    await write(".issue-git/npm-cache/_cacache/" + tarball("history"), "history"),
    await write(".nested/.git/config", "nested"),
    await write(".nested/node_modules/example", "nested"),
    await write(".nested/npm-cache/_cacache/index-v5/index", "nested"),
    await write(".nested/npm-cache/_cacache/" + tarball("nested"), "nested"),
  ];
  const linked = await write(pnpm + "/" + blob("linked"), "linked");
  await link(linked, join(root, "linked.xlsx"));
  const outside = await write("work.csv", "user");
  const pointer = join(root, pnpm, blob("user"));
  await mkdir(dirname(pointer), { recursive: true });
  await symlink(outside, pointer);
  await symlink(join(root, ".nested/npm-cache"), join(root, ".npm-cache"));
  const groups = await preview();
  assert.deepEqual(groups.map((g) => [g.path, g.fileCount]).sort(), [
    [npm, 2],
    [pnpm, 1],
  ]);
  const clean = (artifacts: WorkspaceArtifact[]) =>
    f.app.inject({ method: "POST", url: "/api/workspaces/artifacts/clean", payload: { selections: artifacts.map(({ issueKey, token }) => ({ issueKey, token })) } });
  await writeFile(npmFile, "corrupt");
  assert.deepEqual(
    (await preview()).map((g) => g.path),
    [pnpm],
  );
  await writeFile(npmFile, "download");
  await writeFile(pnpmFile, "modified");
  assert.equal((await clean(groups)).statusCode, 409);
  assert.equal(await readFile(npmFile, "utf8"), "download");
  await writeFile(pnpmFile, "script");
  const result = await clean(await preview());
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().removed, 3);
  assert.deepEqual(await preview(), []);
  for (const file of [index, npmFile, pnpmFile]) await assert.rejects(readFile(file), { code: "ENOENT" });
  for (const file of [...keep, linked, pointer, outside]) assert.ok((await readFile(file)).length > 0);
});
