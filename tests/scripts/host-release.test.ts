import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { git } from "../helpers/git.ts";

const exec = promisify(execFile);
const release = path.resolve("scripts/host/release.sh");
const probe = path.resolve("scripts/host/health-probe.sh");
const runner = path.resolve("scripts/host/runner.py");
const checker = path.resolve("scripts/prune-web-assets.ts");

async function fixtureFile(root: string, name: string, text: string, mode = 0o644) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, { mode });
}

async function generation(checkout: string, id: string) {
  const web = "src/web/dist";
  const asset = `assets/index-${id}ABCDE.js`;
  await fixtureFile(checkout, `${web}/${asset}`, id);
  await fixtureFile(checkout, `${web}/.vite/manifest.json`, JSON.stringify({ "index.html": { file: asset } }));
  await fixtureFile(checkout, `${web}/index.html`, `<script src="/${asset}"></script>`);
}

/** Output of a failed script run, for predicates on stdout and stderr together. */
function output(error: unknown): string {
  const { stdout, stderr } = error as { stdout?: string; stderr?: string };
  return `${stdout ?? ""}${stderr ?? ""}`;
}

test("release validates artifacts before stopping, then switches source and Web only after stop", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-release-test-"));
  const live = path.join(sandbox, "live");
  const candidate = path.join(sandbox, "candidate");
  const trace = path.join(sandbox, "release-trace");
  const lock = path.join(sandbox, "operation.lock");
  const env = { ...process.env, NODE: process.execPath, PYTHON: "/usr/bin/python3", PATH: `${sandbox}:${process.env.PATH}` };
  try {
    await git(["init", "-b", "main", live]);
    await fixtureFile(live, ".gitignore", "/node_modules/\n/src/web/dist/\n/data/\n");
    await fixtureFile(live, "package.json", '{"type":"module"}');
    await fixtureFile(live, "drizzle/20260101000000_0000_fixture/migration.sql", "SELECT 1;\n");
    await fixtureFile(live, "src/http/dependency-patches.ts", "export async function verifyRuntimeDependencyPatches() {}");
    await fixtureFile(live, "release-revision.txt", "old");
    await fixtureFile(
      live,
      "scripts/prune-web-assets.ts",
      `import { spawnSync } from "node:child_process"; process.exit(spawnSync(process.execPath, [${JSON.stringify(checker)}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);`,
    );
    // This runner has no access to real processes. It records the on-disk source/page visible at every action.
    await fixtureFile(
      live,
      "scripts/host/runner.py",
      `
import argparse, fcntl, json, os, pathlib
p = argparse.ArgumentParser()
p.add_argument("--root", type=pathlib.Path, required=True)
p.add_argument("--node")
p.add_argument("--lock-fd", type=int)
p.add_argument("--revision")
p.add_argument("action")
a = p.parse_args()
root = a.root
web = root / "src/web/dist"
if a.action == "config":
    lock = ${JSON.stringify(lock)}
    if os.environ["TEST_RELEASE_MODE"] == "lock-changed" and (root / "release-revision.txt").read_text() == "new":
        lock += ".new"
    print(json.dumps(dict(baseUrl="http://127.0.0.1:1", host="127.0.0.1", stateRoot=str(root / "data"),
        databaseFile=str(root / "data/db.sqlite"), webRoot=str(web), operationLock=lock)))
elif a.action == "status":
    print("{}")
else:
    fcntl.flock(a.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    revision = (root / "release-revision.txt").read_text()
    page = web.joinpath("index.html").read_text()
    with open(${JSON.stringify(trace)}, "a") as events:
        runner_revision = (pathlib.Path(__file__).resolve().parents[2] / "release-revision.txt").read_text()
        print(a.action, revision, "new" if "newABCDE" in page else "old", "runner=" + runner_revision, file=events)
    mode = os.environ["TEST_RELEASE_MODE"]
    if a.action == "stop" and (mode == "stop-fails" or (mode == "start-fails" and revision == "new")):
        raise SystemExit(1)
    if a.action == "start" and mode == "start-fails":
        raise SystemExit(1)
`,
    );
    await fixtureFile(sandbox, "curl", "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n", 0o755);
    await git(["-C", live, "add", "."]);
    await git(["-C", live, "commit", "-m", "fixture base"]);
    await git(["-C", live, "worktree", "add", "--detach", candidate, "HEAD"]);
    await fixtureFile(candidate, "release-revision.txt", "new");
    await git(["-C", candidate, "commit", "-am", "fixture candidate"]);
    const head = await git(["-C", candidate, "rev-parse", "HEAD"]);
    await mkdir(path.join(live, "data"));
    const db = new DatabaseSync(path.join(live, "data/db.sqlite"));
    db.exec(
      "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC, name TEXT, applied_at TEXT); INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('h', 1, '20260101000000_0000_fixture');",
    );
    db.close();
    for (const checkout of [live, candidate]) await mkdir(path.join(checkout, "node_modules"));
    await generation(live, "old");
    await generation(candidate, "new");
    const run = (mode: string) => exec("bash", [release, "--root", live, "--candidate", candidate, "--revision", head], { env: { ...env, TEST_RELEASE_MODE: mode, TMPDIR: sandbox } });

    await assert.rejects(run("lock-changed"), /Candidate changes the host operation lock/);
    // Records written before drizzle 1.0 hold only the SQL hash; the migrator then upgrades its table, a schema change.
    const legacy = new DatabaseSync(path.join(live, "data/db.sqlite"));
    legacy.exec("ALTER TABLE __drizzle_migrations DROP COLUMN name; ALTER TABLE __drizzle_migrations DROP COLUMN applied_at");
    legacy.prepare("UPDATE __drizzle_migrations SET hash = ?").run(createHash("sha256").update("SELECT 1;\n").digest("hex"));
    legacy.close();
    await assert.rejects(
      run("ok"),
      (error: { stdout?: string; stderr?: string }) => /Schema changes pending: 1 \(migration bookkeeping upgrade\)/.test(error.stdout ?? "") && /pass --checkpoint/.test(error.stderr ?? ""),
    );
    await assert.rejects(readFile(trace), { code: "ENOENT" });
    const upgraded = new DatabaseSync(path.join(live, "data/db.sqlite"));
    upgraded.exec(
      "ALTER TABLE __drizzle_migrations ADD COLUMN name TEXT; ALTER TABLE __drizzle_migrations ADD COLUMN applied_at TEXT; UPDATE __drizzle_migrations SET name = '20260101000000_0000_fixture'",
    );
    upgraded.close();
    await fixtureFile(candidate, "src/web/dist/index.html", '<script src="/assets/index-badABCDE.js"></script>');
    await assert.rejects(run("ok"), /web_manifest_html_mismatch/);
    await assert.rejects(readFile(trace), { code: "ENOENT" });
    await generation(candidate, "new");
    await assert.rejects(run("stop-fails"));
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old\n");
    assert.equal(await readFile(path.join(live, "release-revision.txt"), "utf8"), "old");

    await assert.rejects(run("start-fails"), /failed process did not stop/);
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old\nstop old old runner=old\nstart new new runner=new\nstop new new runner=new\n");
    assert.match(await readFile(path.join(live, "src/web/dist/index.html"), "utf8"), /newABCDE/);
    const retiredBundle = path.join(live, "src/web/dist/assets/index-oldABCDE.js");
    assert.equal(await readFile(retiredBundle, "utf8"), "old"); // No prune on failure.
    for (const metadata of ["index.previous.html", ".vite/manifest.previous.json"]) await assert.rejects(readFile(path.join(live, "src/web/dist", metadata)), { code: "ENOENT" });

    assert.match((await run("ok")).stdout, /release complete/);
    await assert.rejects(readFile(retiredBundle), { code: "ENOENT" });
    assert.equal(await readFile(path.join(live, "src/web/dist/assets/index-newABCDE.js"), "utf8"), "new");
    assert.match((await run("ok")).stdout, /Would remove 0 files/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("the health probe stamps its line and counts only unclean launches against the threshold", async () => {
  if (process.getuid?.() === 0) return;
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-probe-test-"));
  try {
    const host = path.join(root, "issue-pilot-host");
    const now = Math.floor(Date.now() / 1000);
    await mkdir(host, { mode: 0o700 });
    await fixtureFile(root, "src/http/production.ts", "");
    await fixtureFile(
      root,
      "src/config.ts",
      `export const applicationConfig = ${JSON.stringify({
        stateRoot: root,
        databaseFile: path.join(root, "fake.db"),
        webRoot: root,
        http: { host: "127.0.0.1", port: 1 },
      })};`,
    );
    await fixtureFile(root, "scripts/host/runner.py", await readFile(runner, "utf8"));
    await fixtureFile(root, "curl", "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n", 0o755);
    for (let i = 0; i < 5; i++) await fixtureFile(host, `application.${i}.log`, "fixture");
    // Nine launches, mostly releases; four followed a run without a clean shutdown.
    await fixtureFile(host, "launches.json", JSON.stringify([now - 90_000, ...Array.from({ length: 9 }, (_, i) => now - i - 1)]), 0o600);
    await fixtureFile(host, "unclean-launches.json", JSON.stringify([now - 90_000, ...Array.from({ length: 4 }, (_, i) => now - i - 1)]), 0o600);
    const probeHost = (...options: string[]) =>
      exec("bash", [probe, "--min-free-mb", "0", "--min-available-mb", "0", ...options], {
        env: { ...process.env, NODE: process.execPath, PYTHON: "/usr/bin/python3", PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: root },
      });
    const line = (rest: string) => new RegExp(`^ts=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ issue-pilot ${rest}\\n$`);
    await assert.rejects(probeHost("--root", root), (error) => line("health=ok .*launches_24h=9 restarts_24h=4 .*status=breach failed=restarts_24h").test(output(error)));
    assert.match((await probeHost("--root", root, "--max-restarts-24h", "4")).stdout, line("health=ok .*launches_24h=9 restarts_24h=4 .*status=ok"));
    await assert.rejects(probeHost("--root", path.join(root, "missing")), (error) => line("health=unknown status=breach failed=runner_missing").test(output(error)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the runner records a launch as unclean only when the previous run logged no clean shutdown", async () => {
  if (process.getuid?.() === 0) return;
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-runner-test-"));
  const port = await new Promise<number>((resolve) => {
    const probePort = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probePort.address() as AddressInfo;
      probePort.close(() => resolve(free));
    });
  });
  const run = (...args: string[]) =>
    exec("/usr/bin/python3", [path.join(root, "scripts/host/runner.py"), "--root", root, "--node", process.execPath, ...args], { env: { ...process.env, XDG_STATE_HOME: root } });
  try {
    await fixtureFile(
      root,
      "src/config.ts",
      `export const applicationConfig = ${JSON.stringify({ stateRoot: path.join(root, "data"), databaseFile: path.join(root, "data/db.sqlite"), webRoot: path.join(root, "web"), http: { host: "127.0.0.1", port } })};`,
    );
    await fixtureFile(root, "data/db.sqlite", "");
    await fixtureFile(root, "web/index.html", "");
    await mkdir(path.join(root, "node_modules"));
    // Answers health and, like api.ts, logs its clean shutdown only after closing on SIGTERM.
    await fixtureFile(
      root,
      "src/http/production.ts",
      `import { createServer } from "node:http";
const server = createServer((_request, response) => response.end('{"ok":true}')).listen(${port}, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => console.log(JSON.stringify({ level: 30, msg: "Shutdown complete" }))));
`,
    );
    await fixtureFile(root, "scripts/host/runner.py", await readFile(runner, "utf8"));
    const launches = async () => {
      const config = JSON.parse((await run("config")).stdout);
      return [config.launches24h, config.uncleanLaunches24h];
    };

    await run("start"); // First launch here: no earlier run.
    await run("stop");
    await run("start");
    assert.deepEqual(await launches(), [2, 0]);
    const { pid } = JSON.parse(await readFile(path.join(root, "issue-pilot-host/process.json"), "utf8"));
    process.kill(-pid, "SIGKILL"); // A crash or reboot: no clean shutdown in the log.
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      if (!state || state.slice(state.lastIndexOf(")") + 2).startsWith("Z")) break;
      await delay(50);
    }
    await run("start");
    assert.deepEqual(await launches(), [3, 1]);
  } finally {
    await run("stop").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
