import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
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

interface Activity {
  running: number;
  queued: number;
}

/** The live listener: /health/activity, or a revision without it (404) whose Issue list answers or is refused. */
async function liveListener() {
  const state: { replies: Activity[]; issues?: Array<{ agentRunning: boolean }> | "refused" | undefined; activityReads: number } = { replies: [{ running: 0, queued: 0 }], activityReads: 0 };
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health/activity") state.activityReads++;
    if (request.url === "/health/activity" && state.issues === undefined) response.end(JSON.stringify(state.replies.length > 1 ? state.replies.shift() : state.replies[0]));
    else if (request.url === "/api/issues" && Array.isArray(state.issues)) response.end(JSON.stringify(state.issues));
    else {
      response.statusCode = request.url === "/api/issues" ? 401 : 404;
      response.end("{}");
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test("release validates artifacts and activity before stopping, then switches source and Web only after stop", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-release-test-"));
  const live = path.join(sandbox, "live");
  const candidate = path.join(sandbox, "candidate");
  const trace = path.join(sandbox, "release-trace");
  const lock = path.join(sandbox, "operation.lock");
  const listener = await liveListener();
  const env = { ...process.env, NODE: process.execPath, PYTHON: "/usr/bin/python3", PATH: `${sandbox}:${process.env.PATH}`, TEST_BASE_URL: listener.url };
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
import argparse, fcntl, json, os, pathlib, subprocess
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
    print(json.dumps(dict(baseUrl=os.environ["TEST_BASE_URL"], host="127.0.0.1", stateRoot=str(root / "data"),
        databaseFile=str(root / "data/db.sqlite"), webRoot=str(web), operationLock=lock)))
elif a.action == "status":
    print(json.dumps(dict(running=os.environ.get("TEST_SERVICE_RUNNING") == "1", log="/fixture/application.log")))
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
    if a.action == "stop" and mode == "ff-fails":
        # Another Git operation holds the index: the fast-forward fails before changing HEAD or files.
        (root / ".git/index.lock").touch()
    if a.action == "start" and mode == "start-fails":
        raise SystemExit(1)
    if a.action == "start" and a.revision != subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip():
        raise SystemExit("start revision does not match the checkout")
`,
    );
    await fixtureFile(sandbox, "curl", "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n", 0o755);
    await git(["-C", live, "add", "."]);
    await git(["-C", live, "commit", "-m", "fixture base"]);
    const previous = await git(["-C", live, "rev-parse", "HEAD"]);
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
    const run = (mode: string, options: { running?: boolean; allowDrain?: boolean } = {}) =>
      exec("bash", [release, "--root", live, "--candidate", candidate, "--revision", head, ...(options.allowDrain ? ["--allow-drain"] : [])], {
        env: { ...env, TEST_RELEASE_MODE: mode, TMPDIR: sandbox, TEST_SERVICE_RUNNING: options.running ? "1" : "0" },
      });
    const releaseWork = async () => (await readdir(sandbox)).filter((name) => name.startsWith("issue-pilot-release."));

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
    for (const name of await releaseWork()) await rm(path.join(sandbox, name), { recursive: true });

    // A running service with Agent work is not stopped, whichever source reports the work.
    listener.state.replies = [{ running: 1, queued: 0 }];
    await assert.rejects(
      run("ok", { running: true }),
      (error) => /running=1 queued=0/.test(output(error)) && /1 Issue\(s\) have running or queued Agent work; the service was not stopped/.test(output(error)),
    );
    listener.state.issues = [{ agentRunning: true }, { agentRunning: false }, { agentRunning: true }];
    await assert.rejects(run("ok", { running: true }), (error) => /agentRunning=2 \(Issue list/.test(output(error)) && /2 Issue\(s\) have running or queued/.test(output(error)));
    listener.state.issues = "refused";
    await assert.rejects(run("ok", { running: true }), (error) => /HTTP Error 401/.test(output(error)) && /Agent activity is unknown; the service was not stopped/.test(output(error)));
    // Work admitted during the preflight is caught by the second read, right before the stop.
    listener.state.issues = undefined;
    listener.state.replies = [
      { running: 0, queued: 0 },
      { running: 0, queued: 1 },
    ];
    const reads = listener.state.activityReads;
    await assert.rejects(run("ok", { running: true }), (error) => /Schema changes pending: 0[\s\S]*1 Issue\(s\) have running or queued/.test(output(error)));
    assert.equal(listener.state.activityReads, reads + 2);
    await assert.rejects(readFile(trace), { code: "ENOENT" });
    assert.deepEqual(await releaseWork(), [], "a refusal keeps no release work or database copy");

    // --allow-drain accepts the drain; the stop failing then leaves the old process alone.
    listener.state.replies = [{ running: 1, queued: 2 }];
    await assert.rejects(
      run("stop-fails", { running: true, allowDrain: true }),
      (error) => /Stop requested: \d{4}-\d\d-\d\dT[\d:.]+Z/.test(output(error)) && /stop did not finish/.test(output(error)),
    );
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old\n");
    assert.equal(await readFile(path.join(live, "release-revision.txt"), "utf8"), "old");

    // A failure after the stop but before the fast-forward starts the previous revision again, unchanged.
    await assert.rejects(run("ff-fails"), (error) => new RegExp(`starting the previous revision ${previous} again[\\s\\S]*Downtime: \\d+\\.\\d s`).test(output(error)));
    await unlink(path.join(live, ".git/index.lock"));
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old\nstop old old runner=old\nstart old old runner=old\n");
    assert.equal(await git(["-C", live, "rev-parse", "HEAD"]), previous);

    await assert.rejects(run("start-fails"), (error) => {
      const text = output(error);
      return (
        /failed process did not stop/.test(text) &&
        text.includes(`Release ${previous} -> ${head} failed after the stop`) &&
        /migrations: \(no schema change was pending\)/.test(text) &&
        text.includes(`revert --no-edit ${previous}..${head}`)
      );
    });
    assert.equal(
      await readFile(trace, "utf8"),
      "stop old old runner=old\nstop old old runner=old\nstart old old runner=old\nstop old old runner=old\nstart new new runner=new\nstop new new runner=new\n",
    );
    assert.match(await readFile(path.join(live, "src/web/dist/index.html"), "utf8"), /newABCDE/);
    const retiredBundle = path.join(live, "src/web/dist/assets/index-oldABCDE.js");
    assert.equal(await readFile(retiredBundle, "utf8"), "old"); // No prune on failure.
    for (const metadata of ["index.previous.html", ".vite/manifest.previous.json"]) await assert.rejects(readFile(path.join(live, "src/web/dist", metadata)), { code: "ENOENT" });

    listener.state.replies = [{ running: 0, queued: 0 }];
    const released = (await run("ok", { running: true })).stdout;
    assert.match(released, /Agent activity: running=0 queued=0/);
    assert.match(released, /Healthy: [\d:.TZ-]+; downtime \d+\.\d s from the stop request/);
    assert.match(released, /release complete/);
    const recordFile = path.join(sandbox, "last-release.json");
    assert.equal((await stat(recordFile)).mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(recordFile, "utf8"));
    assert.deepEqual(Object.keys(record), ["previous", "revision", "stopRequestedAt", "stoppedAt", "startedAt", "healthyAt", "downtimeSeconds", "migrations", "checkpoint"]);
    assert.deepEqual([record.previous, record.revision, record.migrations, record.checkpoint], [head, head, [], null]);
    const times = [record.stopRequestedAt, record.stoppedAt, record.startedAt, record.healthyAt].map((value: string) => Date.parse(value));
    assert.deepEqual(times, times.toSorted());
    assert.ok(Math.abs(record.downtimeSeconds - (times[3]! - times[0]!) / 1000) <= 0.051, `downtime ${record.downtimeSeconds}`);
    await assert.rejects(readFile(retiredBundle), { code: "ENOENT" });
    assert.equal(await readFile(path.join(live, "src/web/dist/assets/index-newABCDE.js"), "utf8"), "new");
    assert.match((await run("ok")).stdout, /Would remove 0 files/);
  } finally {
    await listener.close();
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
