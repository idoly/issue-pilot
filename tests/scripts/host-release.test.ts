import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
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

/** A dependency tree whose marker names its generation; the fixture server, patch check and runner read it. */
async function dependencyTree(checkout: string, marker: string) {
  const dependency = path.join(checkout, "node_modules/fixture-dependency");
  await fixtureFile(dependency, "package.json", '{"name":"fixture-dependency","type":"module","main":"index.js"}');
  await fixtureFile(dependency, "index.js", "export {};\n");
  await fixtureFile(dependency, "patched", "");
  await fixtureFile(dependency, "marker", marker);
}

/**
 * A live checkout and a candidate worktree whose commit changes the given files, a stub runner that records the
 * source, page and dependency tree it sees at every action, and stub curl, mv, node and npm on PATH.
 */
async function releaseFixture(sandbox: string, listenerUrl: string, candidateChanges: Record<string, string>) {
  const live = path.join(sandbox, "live");
  const candidate = path.join(sandbox, "candidate");
  const trace = path.join(sandbox, "release-trace");
  const lock = path.join(sandbox, "operation.lock");
  const bin = path.join(sandbox, "bin");
  await git(["init", "-b", "main", live]);
  // Like the repository, ignore node_modules even as a symlink, so the release's own tree checks see one.
  await fixtureFile(live, ".gitignore", "node_modules\n/src/web/dist/\n/data/\n");
  await fixtureFile(live, "package.json", '{"type":"module"}');
  await fixtureFile(live, "drizzle/20260101000000_0000_fixture/migration.sql", "SELECT 1;\n");
  // Like the real check, the patch check reads the tree under the checkout URL it is given.
  await fixtureFile(
    live,
    "src/http/dependency-patches.ts",
    'import { access } from "node:fs/promises";\nexport async function verifyRuntimeDependencyPatches(root) { await access(new URL("node_modules/fixture-dependency/patched", root)); }\n',
  );
  // The release smoke-imports the candidate server, which loads its dependencies.
  await fixtureFile(live, "src/http/api.ts", 'import "fixture-dependency";\n');
  await fixtureFile(live, "release-revision.txt", "old");
  await fixtureFile(
    live,
    "scripts/prune-web-assets.ts",
    `import { spawnSync } from "node:child_process"; process.exit(spawnSync(process.execPath, [${JSON.stringify(checker)}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);`,
  );
  // This runner has no access to real processes. It records the on-disk source/page/dependencies visible at every action.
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
    marker = root / "node_modules/fixture-dependency/marker"
    with open(${JSON.stringify(trace)}, "a") as events:
        runner_revision = (pathlib.Path(__file__).resolve().parents[2] / "release-revision.txt").read_text()
        print(a.action, revision, "new" if "newABCDE" in page else "old", "runner=" + runner_revision,
              "deps=" + (marker.read_text() if marker.exists() else "none"), file=events)
    mode = os.environ["TEST_RELEASE_MODE"]
    if a.action == "stop" and (mode == "stop-fails" or (mode == "start-fails" and revision == "new")):
        raise SystemExit(1)
    if a.action == "stop" and mode in ("ff-fails", "reverse-fails"):
        # Another Git operation holds the index: the fast-forward fails before changing HEAD or files.
        (root / ".git/index.lock").touch()
    if a.action == "start" and mode == "start-fails":
        raise SystemExit(1)
    if a.action == "start" and a.revision != subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip():
        raise SystemExit("start revision does not match the checkout")
`,
  );
  await fixtureFile(sandbox, "curl", "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n", 0o755);
  // Moving a tree back into the candidate fails in reverse-fails mode; every other move is real.
  await fixtureFile(
    sandbox,
    "mv",
    `#!/bin/sh\nif [ "$TEST_RELEASE_MODE" = reverse-fails ] && [ "$3" = ${JSON.stringify(path.join(candidate, "node_modules"))} ]; then echo "mv: fixture refusal" >&2; exit 1; fi\nexec /usr/bin/mv "$@"\n`,
    0o755,
  );
  // The release runs npm from the runtime Node's directory, so the stubs live beside a Node wrapper.
  await fixtureFile(bin, "node", `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, 0o755);
  await fixtureFile(
    bin,
    "npm",
    `#!/bin/sh
case "$*" in
  "ls --all") [ "$TEST_RELEASE_MODE" != npm-ls-fails ] || { echo "npm error missing: fixture-dependency" >&2; exit 1; } ;;
  "audit --omit=dev --audit-level=high") [ "$TEST_RELEASE_MODE" != audit-fails ] || { echo "npm error audit endpoint unreachable" >&2; exit 1; } ;;
  *) echo "unexpected npm $*" >&2; exit 2 ;;
esac
`,
    0o755,
  );
  await git(["-C", live, "add", "."]);
  await git(["-C", live, "commit", "-m", "fixture base"]);
  const previous = await git(["-C", live, "rev-parse", "HEAD"]);
  await git(["-C", live, "worktree", "add", "--detach", candidate, "HEAD"]);
  for (const [name, text] of Object.entries(candidateChanges)) await fixtureFile(candidate, name, text);
  await git(["-C", candidate, "add", "."]);
  await git(["-C", candidate, "commit", "-m", "fixture candidate"]);
  const head = await git(["-C", candidate, "rev-parse", "HEAD"]);
  await mkdir(path.join(live, "data"));
  const db = new DatabaseSync(path.join(live, "data/db.sqlite"));
  db.exec(
    "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC, name TEXT, applied_at TEXT); INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('h', 1, '20260101000000_0000_fixture');",
  );
  db.close();
  await dependencyTree(live, "old");
  await dependencyTree(candidate, "new");
  await generation(live, "old");
  await generation(candidate, "new");
  const env = { ...process.env, NODE: path.join(bin, "node"), PYTHON: "/usr/bin/python3", PATH: `${sandbox}:${process.env.PATH}`, TEST_BASE_URL: listenerUrl, TMPDIR: sandbox };
  const run = (mode: string, options: { running?: boolean; allowDrain?: boolean; dependencies?: boolean } = {}) =>
    exec("bash", [release, "--root", live, "--candidate", candidate, "--revision", head, ...(options.allowDrain ? ["--allow-drain"] : []), ...(options.dependencies ? ["--dependencies"] : [])], {
      env: { ...env, TEST_RELEASE_MODE: mode, TEST_SERVICE_RUNNING: options.running ? "1" : "0" },
    });
  return { live, candidate, trace, previous, head, run };
}

test("release validates artifacts and activity before stopping, then switches source and Web only after stop", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-release-test-"));
  const listener = await liveListener();
  try {
    const { live, candidate, trace, previous, head, run } = await releaseFixture(sandbox, listener.url, { "release-revision.txt": "new" });
    const releaseWork = async () => (await readdir(sandbox)).filter((name) => name.startsWith("issue-pilot-release."));

    // Without --dependencies the live tree stays; the flag alone, with no install input changed, is refused.
    await assert.rejects(run("ok", { dependencies: true }), /--dependencies given, but no install input changed/);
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
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\n");
    assert.equal(await readFile(path.join(live, "release-revision.txt"), "utf8"), "old");

    // A failure after the stop but before the fast-forward starts the previous revision again, unchanged.
    await assert.rejects(run("ff-fails"), (error) => new RegExp(`starting the previous revision ${previous} again[\\s\\S]*Downtime: \\d+\\.\\d s`).test(output(error)));
    await unlink(path.join(live, ".git/index.lock"));
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\nstop old old runner=old deps=old\nstart old old runner=old deps=old\n");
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
      "stop old old runner=old deps=old\nstop old old runner=old deps=old\nstart old old runner=old deps=old\nstop old old runner=old deps=old\nstart new new runner=new deps=old\nstop new new runner=new deps=old\n",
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
    assert.deepEqual(Object.keys(record), ["previous", "revision", "stopRequestedAt", "stoppedAt", "startedAt", "healthyAt", "downtimeSeconds", "migrations", "checkpoint", "dependencies"]);
    assert.deepEqual([record.previous, record.revision, record.migrations, record.checkpoint, record.dependencies], [head, head, [], null, { changed: false, node: process.version }]);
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

const dependencyRelease = { "release-revision.txt": "new", "package-lock.json": '{"lockfileVersion":3}\n' };
const marker = (checkout: string) => readFile(path.join(checkout, "node_modules/fixture-dependency/marker"), "utf8");

test("a dependency release proves the candidate tree before stopping and swaps whole trees only while stopped", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-release-test-"));
  const listener = await liveListener();
  try {
    const { live, candidate, trace, previous, head, run } = await releaseFixture(sandbox, listener.url, dependencyRelease);
    const parked = path.join(sandbox, "dependencies", `node_modules.${previous}`);
    const refusedBeforeStop = async (mode: string, expected: RegExp, dependencies = true) => {
      await assert.rejects(run(mode, { dependencies }), (error) => expected.test(output(error)));
      await assert.rejects(readFile(trace), { code: "ENOENT" });
    };

    // Changed install inputs need the flag; without it nothing stops.
    await refusedBeforeStop("ok", /Install inputs changed; release the candidate's verified dependencies with --dependencies/, false);
    // The candidate tree must be its own real directory: no symlink, no files shared with another tree.
    const elsewhere = path.join(sandbox, "elsewhere-node_modules");
    await rename(path.join(candidate, "node_modules"), elsewhere);
    await symlink(elsewhere, path.join(candidate, "node_modules"));
    await refusedBeforeStop("ok", /Dependency trees must be real directories owned by .*, not symlinks: .*candidate\/node_modules/);
    await unlink(path.join(candidate, "node_modules"));
    await rename(elsewhere, path.join(candidate, "node_modules"));
    const shared = path.join(sandbox, "shared-index.js");
    await link(path.join(candidate, "node_modules/fixture-dependency/index.js"), shared);
    await refusedBeforeStop("ok", /share files with another tree; install them with a fresh npm ci, never cp -al/);
    await unlink(shared);
    // npm checks, the candidate's patches and loading the candidate server each refuse before the stop.
    await refusedBeforeStop("npm-ls-fails", /npm error missing[\s\S]*npm ls --all found an incomplete or invalid candidate dependency tree/);
    await refusedBeforeStop("audit-fails", /audit endpoint unreachable[\s\S]*npm audit --omit=dev --audit-level=high failed or could not reach the registry/);
    const patched = path.join(candidate, "node_modules/fixture-dependency/patched");
    await unlink(patched);
    await refusedBeforeStop("ok", new RegExp(`dependencies installed in ${candidate} failed patch verification`));
    await writeFile(patched, "");
    const entry = path.join(candidate, "node_modules/fixture-dependency/index.js");
    await unlink(entry);
    await refusedBeforeStop("ok", /ERR_MODULE_NOT_FOUND[\s\S]*candidate server failed to load/);
    await writeFile(entry, "export {};\n");
    // An earlier parked tree must be gone first.
    await mkdir(path.join(sandbox, "dependencies/node_modules.earlier"), { recursive: true });
    await refusedBeforeStop("ok", /A parked dependency tree is still in/);
    await rm(path.join(sandbox, "dependencies/node_modules.earlier"), { recursive: true });

    // The fast-forward fails after the swap: both trees move back and the previous revision starts on its own tree.
    await assert.rejects(run("ff-fails", { dependencies: true }), (error) => /Dependency swap reversed[\s\S]*starting the previous revision/.test(output(error)));
    await unlink(path.join(live, ".git/index.lock"));
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\nstart old old runner=old deps=old\n");
    assert.deepEqual([await marker(live), await marker(candidate), await readdir(path.join(sandbox, "dependencies"))], ["old", "new", []]);
    await rm(trace);

    // When a tree cannot move back, nothing starts and the exact moves are printed.
    const toCandidate = `mv -T ${live}/node_modules ${candidate}/node_modules`;
    const toLive = `mv -T ${parked} ${live}/node_modules`;
    await assert.rejects(run("reverse-fails", { dependencies: true }), (error) => {
      const text = output(error);
      return (
        /Reversing the dependency swap failed; the previous revision was not started/.test(text) && text.includes(`  ${toCandidate}\n  ${toLive}\n`) && !/starting the previous revision/.test(text)
      );
    });
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\n");
    for (const command of [toCandidate, toLive]) await exec("/usr/bin/mv", command.split(" ").slice(1));
    await unlink(path.join(live, ".git/index.lock"));
    assert.deepEqual([await marker(live), await marker(candidate)], ["old", "new"]);
    await rm(trace);

    const released = (await run("ok", { dependencies: true })).stdout;
    assert.match(released, /release complete/);
    assert.ok(released.includes(`Deleted the previous dependency tree ${parked}.`), released);
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\nstart new new runner=new deps=new\n");
    await assert.rejects(stat(path.join(candidate, "node_modules")), { code: "ENOENT" });
    assert.deepEqual(await readdir(path.join(sandbox, "dependencies")), []);
    const record = JSON.parse(await readFile(path.join(sandbox, "last-release.json"), "utf8"));
    assert.deepEqual([record.previous, record.revision, record.dependencies], [previous, head, { changed: true, node: process.version }]);
  } finally {
    await listener.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("a dependency release that fails after the fast-forward keeps the new tree and reports the parked one", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "issue-pilot-host-release-test-"));
  const listener = await liveListener();
  try {
    const { live, candidate, trace, previous, head, run } = await releaseFixture(sandbox, listener.url, dependencyRelease);
    const parked = path.join(sandbox, "dependencies", `node_modules.${previous}`);
    await assert.rejects(run("start-fails", { dependencies: true }), (error) => {
      const text = output(error);
      return (
        text.includes(`Release ${previous} -> ${head} failed after the stop`) &&
        text.includes(`deps:       the candidate tree; the previous tree is parked at ${parked}`) &&
        // Rerunning needs a candidate tree again; a revert releases the parked tree back with --dependencies.
        text.includes(`cp -al ${live}/node_modules ${candidate}/node_modules`) &&
        text.includes(`mv -T ${parked} ${candidate}/node_modules`) &&
        new RegExp(`--revision "\\$\\(git -C ${candidate} rev-parse HEAD\\)" --dependencies`).test(text)
      );
    });
    assert.equal(await readFile(trace, "utf8"), "stop old old runner=old deps=old\nstart new new runner=new deps=new\nstop new new runner=new deps=new\n");
    assert.deepEqual([await marker(live), await readFile(path.join(parked, "fixture-dependency/marker"), "utf8")], ["new", "old"]);
    await assert.rejects(stat(path.join(candidate, "node_modules")), { code: "ENOENT" });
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
