#!/usr/bin/env bash
# Coordinated backend + Web release for an Issue Pilot checkout.
#
# Validate an independent candidate, refuse to stop while Agent work would have to drain, stop the old
# process, then fast-forward the live checkout and publish the verified Web generation. A failure after
# the stop and before the fast-forward starts the previous revision again; a later failure reports the
# exact state and recovery commands. Unchanged install inputs keep the live dependencies; changed ones
# need --dependencies, which renames the candidate's proven tree into place while the service is stopped.
# Never force-kill or reset Git.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/host/release.sh --root <live-checkout> --candidate <verified-checkout> --revision <sha> [options]

  --candidate <dir>          Independent checkout with verified dependencies and Web build.
  --revision <sha>           Expected HEAD of the candidate checkout.
  --checkpoint <dir>         Existing private 0700 checkpoint parent; required when this release
                             will apply database migrations. A verified checkpoint is created there
                             after workers stop.
  --root <dir>               Live application checkout. Its current HEAD is the previous revision.
  --allow-drain              Stop even while Agent rounds run or wait, or when their activity cannot
                             be read. The stop then waits for that work, and the wait is downtime.
  --dependencies             Release changed install inputs (package.json, package-lock.json, patches/,
                             scripts/apply-pi-sdk-patch.mjs). The candidate's own npm ci tree, on the
                             live checkout's filesystem, replaces the live node_modules while stopped;
                             the previous tree is parked in the host state directory until health.
  -h, --help                 Show this help.

Node and Python default to /usr/local/node/bin/node and /usr/bin/python3; override with NODE and
PYTHON. Port, data paths and the Web root are read from the checkout's root configuration. The UTC
times of the stop, start and health check and the downtime are printed and saved as
last-release.json in the runner's host state directory.
EOF
}

root=
candidate=
revision=
checkpoint_root=
allow_drain=0
dependencies=0
while (($#)); do
  case $1 in
    --candidate) candidate=${2:?--candidate needs a directory}; shift 2 ;;
    --revision) revision=${2:?--revision needs a revision}; shift 2 ;;
    --checkpoint) checkpoint_root=${2:?--checkpoint needs a directory}; shift 2 ;;
    --root) root=${2:?--root needs a directory}; shift 2 ;;
    --allow-drain) allow_drain=1; shift ;;
    --dependencies) dependencies=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done
if [[ -z $root || -z $candidate || -z $revision ]]; then
  echo "--root, --candidate and --revision are required." >&2
  usage >&2
  exit 2
fi

node_bin=${NODE:-/usr/local/node/bin/node}
python_bin=${PYTHON:-/usr/bin/python3}
release_script=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")
fail() { echo "$*" >&2; exit 1; }
# Epoch seconds with milliseconds; output and the release record show them as UTC ISO 8601.
now_epoch() { date -u +%s.%3N; }
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S.%3NZ; }
seconds_between() { "$python_bin" -c 'import sys; print(f"{float(sys.argv[2]) - float(sys.argv[1]):.1f}")' "$1" "$2"; }

# Steps after the stop: stopping → stopped → (dependency releases: deps_parked → deps_swapped) →
# switched (the checkout moved) → started.
phase=checks
web_state="unchanged (previous build)"
dependency_state="unchanged (previous tree)"
# The previous dependency tree while it waits in the parking place.
parked_tree=
checkpoint=
stop_requested=
log_file=
success=0
refused=0
work=
cleanup() {
  if ((!success)); then
    case $phase in
      stopping) echo "The stop did not finish; the previous process may still be draining and was not restarted. Check: $(runner_command)status" >&2 ;;
      stopped) recover_before_switch ;;
      deps_parked | deps_swapped) if reverse_dependencies; then recover_before_switch; fi ;;
      switched | started) report_after_switch ;;
    esac
  fi
  if [[ -n $work ]]; then
    # A refusal before the stop is an expected outcome, not evidence; drop its database copy.
    if ((success || refused)); then
      rm -rf "$work"
    else
      echo "Release evidence preserved at $work; delete it after inspection (it may hold a private database copy)." >&2
    fi
  fi
}
trap cleanup EXIT

root=$(cd "$root" && pwd -P)
candidate=$(cd "$candidate" && pwd -P)
[[ $root != "$candidate" && $candidate != "$root/"* && $root != "$candidate/"* ]] ||
  fail "Use a separate checkout outside the live application directory."
# The live checkout's runner verifies the old argv until the fast-forward; afterwards it owns the new argv.
runner="$root/scripts/host/runner.py"
web_check="$candidate/scripts/prune-web-assets.ts"
[[ -f $runner && -f $candidate/scripts/host/runner.py && -f $web_check ]] || fail "Missing live runner or candidate release tools."
runner_command() { printf '%q ' "$python_bin" "$runner" --root "$root"; }
q() { printf '%q' "$1"; }

# Verify both checkouts without changing files the running process may still load.
previous=$(git -C "$root" rev-parse HEAD)
head=$(git -C "$candidate" rev-parse HEAD)
expected=$(git -C "$candidate" rev-parse --verify --end-of-options "$revision^{commit}") ||
  fail "Unknown candidate revision: $revision"
[[ $head == "$expected" ]] || fail "Candidate HEAD is $head, not $expected."
for checkout in "$root" "$candidate"; do
  status=$(git -C "$checkout" status --porcelain)
  [[ -z $status ]] || fail "Checkout has uncommitted changes: $checkout"
done
git -C "$root" merge-base --is-ancestor "$previous" "$head" ||
  fail "Candidate must be available in the live repository and fast-forward its HEAD."
# Changed install inputs need the candidate's separately installed tree (--dependencies), never a live npm install.
install_inputs=(package.json package-lock.json patches/ scripts/apply-pi-sdk-patch.mjs)
if git -C "$root" diff --quiet "$previous" "$head" -- "${install_inputs[@]}"; then
  ((!dependencies)) || fail "--dependencies given, but no install input changed between $previous and $head."
else
  ((dependencies)) || fail "Install inputs changed; release the candidate's verified dependencies with --dependencies (docs/DEPLOYMENT.md) before stopping the service."
fi
[[ -d $root/node_modules && -d $candidate/node_modules ]] || fail "The live checkout or candidate lacks dependencies."
# The tree that will run: the live one, or the candidate's when this release replaces it.
installed=$root
((!dependencies)) || installed=$candidate
(
  cd "$candidate"
  "$node_bin" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    import { verifyRuntimeDependencyPatches } from "./src/http/dependency-patches.ts";
    await verifyRuntimeDependencyPatches(pathToFileURL(process.argv[1] + "/"));
  ' "$installed"
) || fail "The dependencies installed in $installed failed patch verification."

# Config paths are checkout-relative unless explicitly absolute. This path does not move live state or ports.
config=$("$python_bin" "$runner" --root "$root" --node "$node_bin" config)
candidate_config=$("$python_bin" "$candidate/scripts/host/runner.py" --root "$candidate" --node "$node_bin" config)
mapfile -t config_values < <("$python_bin" - "$root" "$candidate" "$config" "$candidate_config" <<'PYCODE'
import json, pathlib, sys

live, candidate = map(pathlib.Path, sys.argv[1:3])
old, new = map(json.loads, sys.argv[3:5])
for key in ("stateRoot", "databaseFile", "webRoot"):
    path = pathlib.Path(new[key])
    projected = live / path.relative_to(candidate) if path.is_relative_to(candidate) else path
    if projected != pathlib.Path(old[key]):
        raise SystemExit(f"Candidate changes {key}; coordinate this change separately.")
if old["operationLock"] != new["operationLock"]:
    raise SystemExit("Candidate changes the host operation lock; coordinate this change separately.")
if old["baseUrl"] != new["baseUrl"] or old["host"] != new["host"]:
    raise SystemExit("Candidate changes the listener; coordinate this change separately.")
for value in (old["baseUrl"], old["webRoot"], old["stateRoot"], old["databaseFile"], new["webRoot"], old["operationLock"]):
    print(value)
PYCODE
)
((${#config_values[@]} == 6)) || fail "Cannot verify the candidate root configuration."
base_url=${config_values[0]}
web_root=${config_values[1]}
state_root=${config_values[2]}
database_file=${config_values[3]}
build=${config_values[4]}
# The runner keeps its lock, logs and launch history in one private host state directory.
operation_lock=${config_values[5]}
control_dir=$(dirname "$operation_lock")
[[ $build == "$candidate/"* && -d $build/assets ]] || fail "Missing independent candidate Web build."
[[ -d $state_root && ! -L $state_root && -f $database_file && ! -L $database_file ]] ||
  fail "The configured state root or database is missing; refusing to stop the service."

"$node_bin" "$web_check" "$build" --check-current
"$node_bin" "$web_check" "$web_root" --check-current

# A dependency release renames whole trees while the service is stopped, so prove the candidate tree now:
# its own files on the live filesystem, complete (dev too: the live tree is also the rollback build
# toolchain), free of high production advisories, patched, and able to load the server.
park="$control_dir/dependencies"
if ((dependencies)); then
  for tree in "$root/node_modules" "$candidate/node_modules"; do
    [[ -d $tree && ! -L $tree && $(stat -c %u "$tree") == "$(id -u)" ]] ||
      fail "Dependency trees must be real directories owned by $(id -un), not symlinks: $tree"
  done
  [[ $(stat -c %d "$candidate/node_modules") == "$(stat -c %d "$root")" ]] ||
    fail "The candidate dependencies are not on the filesystem of $root; prepare the candidate checkout beside it."
  [[ -z $(find "$candidate/node_modules" -type f -links +1 -print -quit) ]] ||
    fail "The candidate dependencies share files with another tree; install them with a fresh npm ci, never cp -al."
  # npm runs on the runtime Node, which its own directory provides first.
  runtime_path="$(dirname "$node_bin"):$PATH"
  (cd "$candidate" && export PATH=$runtime_path && npm ls --all >/dev/null) ||
    fail "npm ls --all found an incomplete or invalid candidate dependency tree; the service was not stopped."
  (cd "$candidate" && export PATH=$runtime_path && npm audit --omit=dev --audit-level=high) ||
    fail "npm audit --omit=dev --audit-level=high failed or could not reach the registry; the service was not stopped."
  (
    cd "$candidate"
    env -i HOME="$HOME" PATH=/usr/bin:/bin NODE_ENV=production "$node_bin" --input-type=module -e 'await import("./src/http/api.ts")'
  ) || fail "The candidate server failed to load with its dependencies; the service was not stopped."
  mkdir -p "$park"
  [[ -d $park && ! -L $park && $(stat -c %d "$park") == "$(stat -c %d "$root")" ]] ||
    fail "The dependency parking place $park must be a directory on the filesystem of $root."
  [[ -z $(find "$park" -mindepth 1 -print -quit) ]] ||
    fail "A parked dependency tree is still in $park; delete it once no process uses it, then retry."
fi

# Prints "<busy Issues> <detail>". Revisions before /health/activity answer 404; their Issue list marks
# queued and running Agents, readable without a subject only in selectable identity mode.
read_activity() {
  "$python_bin" - "$base_url" <<'PY'
import json
import sys
import urllib.error
import urllib.request

base = sys.argv[1]
# The listener is local; proxy variables from the operator's shell must not redirect these reads.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get(path):
    # Without an HTML Accept header, unknown paths answer 404 instead of the Web page.
    with opener.open(urllib.request.Request(base + path, headers={"Accept": "application/json"}), timeout=10) as response:
        return json.load(response)


def count(value):
    if type(value) is not int or value < 0:
        raise ValueError(f"invalid count {value!r}")
    return value


try:
    try:
        body = get("/health/activity")
        running, queued = count(body["running"]), count(body["queued"])
        print(running + queued, f"running={running} queued={queued}")
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise SystemExit(f"Agent activity endpoint answered HTTP {error.code}.")
        issues = get("/api/issues")
        if not isinstance(issues, list):
            raise ValueError("the Issue list is not a list")
        busy = sum(1 for issue in issues if isinstance(issue, dict) and issue.get("agentRunning") is True)
        print(busy, f"agentRunning={busy} (Issue list; this revision has no /health/activity)")
except (OSError, ValueError, KeyError, TypeError) as error:
    raise SystemExit(f"Cannot read Agent activity: {error}")
PY
}

# Stopping drains running and queued rounds without a deadline; refuse unless the operator accepted that.
check_activity() {
  local activity busy
  if ! activity=$(read_activity); then
    ((allow_drain)) || { refused=1; fail "Agent activity is unknown; the service was not stopped. Retry, or pass --allow-drain to stop anyway and wait for any running work."; }
    echo "Agent activity is unknown; --allow-drain given." >&2
    return 0
  fi
  busy=${activity%% *}
  echo "Agent activity: ${activity#* }"
  if ((busy > 0)); then
    ((allow_drain)) || { refused=1; fail "$busy Issue(s) have running or queued Agent work; the service was not stopped. Retry when idle, or pass --allow-drain to wait for the drain (it counts as downtime)."; }
    echo "--allow-drain given: the stop waits for $busy Issue(s) to drain." >&2
  fi
}

# Hold the runner's lock across stop, checkout/Web switch and start.
exec {release_lock}>>"$operation_lock"
flock -n "$release_lock" || fail "Another start, stop or release operation is still running."
mapfile -t service < <("$python_bin" "$runner" --root "$root" --node "$node_bin" status |
  "$python_bin" -c 'import json, sys; s = json.load(sys.stdin); print(int(bool(s.get("running")))); print(s.get("revision") or ""); print(s.get("log") or "")')
((${#service[@]} == 3)) || fail "Cannot read the runner status."
service_running=${service[0]}
running_revision=${service[1]}
log_file=${service[2]}
[[ -z $running_revision || $running_revision == "$previous" ]] || fail "Live HEAD differs from the running revision; inspect before release."
if ((service_running)); then
  check_activity
else
  echo "The service is not running; no Agent work to drain."
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/issue-pilot-release.XXXXXXXX")
# 4. Compare the live migration records with the candidate folders; only schema changes need a database copy.
preflight_state="$work/preflight-state"
mkdir -m 700 "$preflight_state"
preflight_database="$preflight_state/database.sqlite"
$python_bin - "$database_file" "$preflight_database" "$candidate/drizzle" "$work/migrations.json" <<'PY'
import contextlib
import hashlib
import json
import pathlib
import sqlite3
import sys

source = pathlib.Path(sys.argv[1])
target = pathlib.Path(sys.argv[2])
folder = pathlib.Path(sys.argv[3])
output = pathlib.Path(sys.argv[4])
if not source.is_absolute() or not source.is_file() or source.is_symlink():
    raise SystemExit("database must be an existing regular file at an absolute path")
# Folder names start with a UTC timestamp, so name order is migration order.
migrations = sorted(entry.name for entry in folder.iterdir() if (entry / "migration.sql").is_file())
names_by_hash = {hashlib.sha256((folder / name / "migration.sql").read_bytes()).hexdigest(): name for name in migrations}
with contextlib.closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as live:
    columns = {row[1] for row in live.execute("PRAGMA table_info(__drizzle_migrations)")}
    # Drizzle 1.0 records migration names; older records carry only the SQL hash, matched once by the migrator.
    if "name" in columns:
        applied = [row[0] for row in live.execute("SELECT name FROM __drizzle_migrations ORDER BY id")]
    else:
        applied = [names_by_hash.get(row[0]) for row in live.execute("SELECT hash FROM __drizzle_migrations ORDER BY id")]
    if applied != migrations[:len(applied)]:
        raise SystemExit("Live migrations are not a prefix of the candidate migrations.")
    pending = migrations[len(applied):]
    bookkeeping_upgrade = "name" not in columns
    if pending or bookkeeping_upgrade:
        target.touch(mode=0o600, exist_ok=False)
        with contextlib.closing(sqlite3.connect(target)) as saved:
            live.backup(saved)
            if saved.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise SystemExit("preflight database copy failed its integrity check")
output.write_text(json.dumps({"applied": len(applied), "migrations": migrations, "pending": pending, "bookkeepingUpgrade": bookkeeping_upgrade}) + "\n")
PY
pending_count=$($python_bin -c 'import json,sys; state=json.load(open(sys.argv[1])); print(len(state["pending"]) + int(state["bookkeepingUpgrade"]))' "$work/migrations.json")
pending_tags=$($python_bin -c 'import json,sys; state=json.load(open(sys.argv[1])); print(", ".join(state["pending"] + (["migration bookkeeping upgrade"] if state["bookkeepingUpgrade"] else [])) or "-")' "$work/migrations.json")
echo "Schema changes pending: $pending_count (${pending_tags})"

if ((pending_count > 0)); then
  [[ -n $checkpoint_root ]] || fail "This release will change the database schema; pass --checkpoint <private 0700 directory>."
  [[ $checkpoint_root = /* && -d $checkpoint_root && ! -L $checkpoint_root ]] ||
    fail "Checkpoint parent must be an existing absolute, non-symlink directory."
  [[ $(stat -c %a "$checkpoint_root") == 700 ]] || fail "Checkpoint parent must be private mode 0700."
  # Prove the candidate migrations and their integrity checks on the copy before touching the service.
  if ! (
    cd "$candidate"
    env -i HOME="$HOME" PATH=/usr/bin:/bin NODE_ENV=production "$node_bin" --input-type=module -e '
      import { migrateStateDatabase } from "./src/db/migrate.ts";
      await migrateStateDatabase(process.argv[1], process.argv[2]);
    ' "$preflight_state" "$preflight_database"
  ); then
    fail "Migration preflight failed on the database copy; the running service was not stopped."
  fi
  $python_bin - "$preflight_database" "$work/migrations.json" <<'PY'
import json
import sqlite3
import sys

database = sys.argv[1]
state_file = sys.argv[2]
with sqlite3.connect(database) as saved:
    if saved.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise SystemExit("migrated preflight copy failed its integrity check")
    if saved.execute("PRAGMA foreign_key_check").fetchall():
        raise SystemExit("migrated preflight copy failed its foreign key check")
    applied = [row[0] for row in saved.execute("SELECT name FROM __drizzle_migrations ORDER BY id")]
    state = json.loads(open(state_file).read())
    if applied != state["migrations"]:
        raise SystemExit("preflight did not record every candidate migration")
print("Migration preflight passed on the database copy.")
PY
fi

# Prints "<none|applied|partial|unknown> <detail>" for the schema changes this release planned.
migration_state() {
  "$python_bin" - "$database_file" "$work/migrations.json" <<'PY' 2>/dev/null || echo "unknown (the migration records could not be read)"
import contextlib
import json
import pathlib
import sqlite3
import sys

database, state_file = sys.argv[1:3]
state = json.loads(pathlib.Path(state_file).read_text())
total = len(state["pending"]) + int(state["bookkeepingUpgrade"])
if not total:
    print("none (no schema change was pending)")
    raise SystemExit
with contextlib.closing(sqlite3.connect(pathlib.Path(database).as_uri() + "?mode=ro", uri=True)) as live:
    columns = {row[1] for row in live.execute("PRAGMA table_info(__drizzle_migrations)")}
    names = {row[0] for row in live.execute("SELECT name FROM __drizzle_migrations")} if "name" in columns else set()
done = sum(name in names for name in state["pending"]) + int(state["bookkeepingUpgrade"] and "name" in columns)
kind = "none" if done == 0 else "applied" if done == total else "partial"
print(f"{kind} ({done} of {total} pending schema changes recorded in {database})")
PY
}

service_summary() {
  "$python_bin" "$runner" --root "$root" --node "$node_bin" status 2>/dev/null |
    "$python_bin" -c 'import json, sys; s = json.load(sys.stdin); print("running PID %s at %s" % (s["pid"], s.get("revision") or "an unknown revision") if s.get("running") else "stopped")' 2>/dev/null ||
    echo "unknown (runner status failed)"
}

# A rollback checkout ($1, shell text) needs the previous revision's dependencies when this release
# replaced them: the parked tree while it exists, else a fresh install.
previous_dependencies_into() {
  if [[ -n $parked_tree && -d $parked_tree ]]; then
    echo "    mv -T $(q "$parked_tree") $1/node_modules   # the parked previous tree; if release.sh refuses it as shared, delete it and run npm ci there"
  else
    echo "    (cd $1 && npm ci)"
  fi
}

# After the checkout moved (or changed under the release), print the state and the documented recovery.
report_after_switch() {
  local head_now migrations rerun flags=
  head_now=$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)
  migrations=$(migration_state)
  rerun=$(printf '%q ' "$release_script" --root "$root" --candidate "$candidate" --revision "$head")
  [[ -z $checkpoint_root ]] || rerun+=$(printf -- '--checkpoint %q ' "$checkpoint_root")
  # Reverting a dependency release changes the install inputs back.
  ((!dependencies)) || flags=" --dependencies"
  [[ $head_now == "$head" ]] || rerun+=${flags# }
  cat >&2 <<EOF
Release $previous -> $head failed after the stop. Current state:
  checkout:   HEAD $head_now (previous $previous, candidate $head)$([[ -z $(git -C "$root" status --porcelain 2>/dev/null) ]] || echo ", with uncommitted changes")
  Web:        $web_state
  deps:       $dependency_state
  service:    $(service_summary)
  migrations: ${migrations#* }
  checkpoint: ${checkpoint:-none}
Recovery (docs/RUNBOOK.md, 恢复与回退):
  Inspect:    tail -n 200 $(q "$log_file")
  Finish this release after fixing the cause:
EOF
  # The candidate's tree went live; the candidate tools need a copy of it to run again.
  [[ -e $candidate/node_modules ]] || echo "    cp -al $(q "$root/node_modules") $(q "$candidate/node_modules")" >&2
  echo "    $rerun" >&2
  if [[ ${migrations%% *} == none ]]; then
    {
      echo "  Or roll back without a database restore: release a revert of $previous..$head from the candidate:"
      echo "    git -C $(q "$candidate") revert --no-edit $previous..$head"
      echo "    git -C $(q "$candidate") diff --quiet $previous HEAD"
      ((!dependencies)) || previous_dependencies_into "$(q "$candidate")"
      echo "    (cd $(q "$candidate") && npm run build)"
      echo "    $(printf '%q ' "$release_script" --root "$root" --candidate "$candidate")--revision \"\$(git -C $(q "$candidate") rev-parse HEAD)\"$flags"
    } >&2
  elif [[ -n $checkpoint ]]; then
    {
      echo "  Or roll back to the checkpoint taken before the migrations (writes since then are lost; get authorization):"
      echo "    rollback=\$(mktemp -d $(q "$(dirname "$root")")/issue-pilot-rollback.XXXXXXXX)"
      echo "    git -C $(q "$root") worktree add --detach \"\$rollback\" $head"
      echo "    git -C \"\$rollback\" revert --no-edit $previous..$head"
      echo "    git -C \"\$rollback\" diff --quiet $previous HEAD"
      if ((dependencies)); then
        previous_dependencies_into '"$rollback"'
      else
        echo "    cp -al $(q "$root/node_modules") \"\$rollback/node_modules\""
      fi
      echo "    (cd \"\$rollback\" && npm run build)"
      echo "    curl -fsS $(q "$base_url/health/activity")   # running and queued must be 0"
      echo "    exec {lock}>>$(q "$operation_lock"); flock -n \"\$lock\""
      echo "    $(runner_command)--lock-fd \"\$lock\" stop"
      echo "    evidence=\$(mktemp -d $(q "$control_dir")/failed-database.XXXXXXXX)"
      echo "    for file in $(q "$database_file") $(q "$database_file-wal") $(q "$database_file-shm"); do if [[ -e \$file ]]; then mv \"\$file\" \"\$evidence/\"; fi; done"
      echo "    install -m 600 $(q "$checkpoint/database.sqlite") $(q "$database_file")"
      echo "    exec {lock}>&-"
      echo "    \"\$rollback/scripts/host/release.sh\" --root $(q "$root") --candidate \"\$rollback\" --revision \"\$(git -C \"\$rollback\" rev-parse HEAD)\"$flags"
      echo "    git -C $(q "$root") worktree remove \"\$rollback\""
    } >&2
  else
    echo "  A migration may have run without a checkpoint; preserve the database and inspect before any rollback." >&2
  fi
}

# Before the fast-forward the previous revision may start only on its own tree: move both trees back.
reverse_dependencies() {
  local to_candidate to_root
  to_candidate="mv -T $(q "$root/node_modules") $(q "$candidate/node_modules")"
  to_root="mv -T $(q "$parked_tree") $(q "$root/node_modules")"
  if [[ $phase == deps_swapped ]] && ! mv -T "$root/node_modules" "$candidate/node_modules"; then
    unreversed_dependencies "$to_candidate" "$to_root"
    return 1
  fi
  if ! mv -T "$parked_tree" "$root/node_modules"; then
    unreversed_dependencies "$to_root"
    return 1
  fi
  parked_tree=
  phase=stopped
  dependency_state="unchanged (the swap was reversed before the fast-forward)"
  echo "Dependency swap reversed: the previous tree is live again and the candidate tree is back in the candidate." >&2
}

unreversed_dependencies() {
  {
    echo "Reversing the dependency swap failed; the previous revision was not started. Move the trees back, then start it:"
    printf '  %s\n' "$@"
    echo "  $(runner_command)start --revision $previous"
    echo "Inspect: tail -n 200 $(q "$log_file")"
    [[ -z $checkpoint ]] || echo "Checkpoint $checkpoint was created before the failure; no migration ran."
  } >&2
}

# Before the fast-forward the checkout and Web still match the previous revision, so it can start again.
recover_before_switch() {
  local healthy_now
  if [[ $(git -C "$root" rev-parse HEAD 2>/dev/null) != "$previous" || -n $(git -C "$root" status --porcelain 2>/dev/null) ]]; then
    echo "The live checkout is no longer clean at the previous revision $previous; it was not restarted." >&2
    report_after_switch
    return 0
  fi
  echo "Release failed after the stop and before the fast-forward; starting the previous revision $previous again." >&2
  echo "Start: $(utc "$(now_epoch)")" >&2
  if "$python_bin" "$runner" --root "$root" --node "$node_bin" --lock-fd "$release_lock" start --revision "$previous"; then
    healthy_now=$(now_epoch)
    echo "Healthy: $(utc "$healthy_now"); the previous revision runs again with unchanged sources, dependencies and Web. Downtime: $(seconds_between "$stop_requested" "$healthy_now") s." >&2
  else
    echo "The previous revision did not start; the service is down. Inspect: tail -n 200 $(q "$log_file"); then start it: $(runner_command)start --revision $previous" >&2
  fi
  if [[ -n $checkpoint ]]; then
    echo "Checkpoint $checkpoint was created before the failure; no migration ran." >&2
  fi
}

# 5. Do not touch the live sources or assets unless the old process has drained and exited. Re-check the
# activity right before the stop so work admitted during the preflight is not drained unnoticed.
if ((service_running)); then
  check_activity
fi
phase=stopping
stop_requested=$(now_epoch)
echo "Stop requested: $(utc "$stop_requested")"
"$python_bin" "$runner" --root "$root" --node "$node_bin" --lock-fd "$release_lock" stop
stopped=$(now_epoch)
phase=stopped
echo "Stopped: $(utc "$stopped") ($(seconds_between "$stop_requested" "$stopped") s after the request)"

# 6. Checkpoint only when this release will migrate, from the stopped consistent database.
if ((pending_count > 0)); then
  checkpoint=$($python_bin - "$database_file" "$checkpoint_root" <<'PY'
import contextlib
import pathlib
import sqlite3
import sys
import tempfile

source = pathlib.Path(sys.argv[1])
root = pathlib.Path(sys.argv[2])
if not source.is_absolute() or not source.is_file() or source.is_symlink():
    raise SystemExit("database must be an existing regular file at an absolute path")
if not root.is_absolute() or not root.is_dir() or root.is_symlink() or root.stat().st_mode & 0o7777 != 0o700:
    raise SystemExit("checkpoint root must be an existing private 0700 directory")
checkpoint = pathlib.Path(tempfile.mkdtemp(prefix="db-checkpoint-", dir=root))
partial = checkpoint / "database.sqlite.partial"
partial.touch(mode=0o600, exist_ok=False)
with contextlib.closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as live:
    with contextlib.closing(sqlite3.connect(partial)) as saved:
        live.backup(saved)
        if saved.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise SystemExit("checkpoint integrity check failed; preserve partial for inspection")
        if saved.execute("PRAGMA foreign_key_check").fetchall():
            raise SystemExit("checkpoint foreign key check failed; preserve partial for inspection")
partial.rename(checkpoint / "database.sqlite")
print(checkpoint)
PY
)
  echo "Checkpoint: $checkpoint"
fi

# 7. Switch the checkout and Web after shutdown. Publish assets before their entry points.
[[ $(git -C "$root" rev-parse HEAD) == "$previous" ]] || fail "Live HEAD changed during release."
[[ -z $(git -C "$root" status --porcelain) ]] || fail "Live checkout changed during release."
# Whole-tree renames on one filesystem: the previous tree is parked intact, never edited in place.
if ((dependencies)); then
  parked_tree="$park/node_modules.$previous"
  mv -T "$root/node_modules" "$parked_tree"
  phase=deps_parked
  dependency_state="none live; the previous tree is parked at $parked_tree"
  mv -T "$candidate/node_modules" "$root/node_modules"
  phase=deps_swapped
  dependency_state="the candidate tree; the previous tree is parked at $parked_tree"
  echo "Dependencies: the candidate tree is live; the previous tree is parked at $parked_tree."
fi
git -C "$root" merge --ff-only "$head"
phase=switched
[[ $(git -C "$root" rev-parse HEAD) == "$head" ]] || fail "Live HEAD did not reach the candidate."
if cmp -s "$build/index.html" "$web_root/index.html" && cmp -s "$build/.vite/manifest.json" "$web_root/.vite/manifest.json"; then
  echo "Web entry and manifest already match the build."
else
  web_state="partially copied from the candidate build; its entry may still be the previous one"
  mkdir -p "$web_root/assets"
  cp -rp "$build/assets/." "$web_root/assets/"
  cp -p "$build/.vite/manifest.json" "$web_root/.vite/manifest.json.tmp"
  mv -f "$web_root/.vite/manifest.json.tmp" "$web_root/.vite/manifest.json"
  cp -p "$build/index.html" "$web_root/index.html.tmp"
  mv -f "$web_root/index.html.tmp" "$web_root/index.html"
fi
web_state="the candidate build (old files not pruned)"

# 8. Keep the checkout and Web generation coherent on failure. Refuse a partial rollback.
start_requested=$(now_epoch)
echo "Start: $(utc "$start_requested")"
if ! "$python_bin" "$runner" --root "$root" --node "$node_bin" --lock-fd "$release_lock" start --revision "$head"; then
  if ! "$python_bin" "$runner" --root "$root" --node "$node_bin" --lock-fd "$release_lock" stop; then
    fail "The failed process did not stop. Sources, dependencies and Web retained; inspect the runner and logs before recovery."
  fi
  fail "Start failed; the new process was stopped. Sources, dependencies and Web stay paired at $head."
fi
phase=started

curl -fsS --max-time 10 "$base_url/health" || fail "Health endpoint did not confirm the new process."
healthy=$(now_epoch)
echo
downtime=$(seconds_between "$stop_requested" "$healthy")
echo "Healthy: $(utc "$healthy"); downtime $downtime s from the stop request."
"$python_bin" "$runner" --root "$root" --node "$node_bin" status

# The record survives the run so the next operator can see what changed and how long it took.
"$python_bin" - "$control_dir/last-release.json" "$previous" "$head" "$stop_requested" "$stopped" "$start_requested" "$healthy" "$work/migrations.json" "$checkpoint" "$dependencies" "$("$node_bin" --version)" <<'PY'
import datetime
import json
import os
import sys

target, previous, revision = sys.argv[1:4]
stop_requested, stopped, started, healthy = map(float, sys.argv[4:8])
state = json.loads(open(sys.argv[8]).read())


def utc(epoch):
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


record = {
    "previous": previous,
    "revision": revision,
    "stopRequestedAt": utc(stop_requested),
    "stoppedAt": utc(stopped),
    "startedAt": utc(started),
    "healthyAt": utc(healthy),
    "downtimeSeconds": round(healthy - stop_requested, 1),
    "migrations": state["pending"] + (["migration bookkeeping upgrade"] if state["bookkeepingUpgrade"] else []),
    "checkpoint": sys.argv[9] or None,
    # A rollback across a dependency release needs its own install and --dependencies.
    "dependencies": {"changed": sys.argv[10] == "1", "node": sys.argv[11]},
}
temporary = target + ".tmp"
descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.fchmod(descriptor, 0o600)
with os.fdopen(descriptor, "w") as output:
    output.write(json.dumps(record, indent=2) + "\n")
os.replace(temporary, target)
PY
echo "Release record: $control_dir/last-release.json"

# The previous tree goes only when no process still maps, opens or runs from it; keeping it fails nothing.
if [[ -n $parked_tree ]]; then
  if users=$("$python_bin" - "$parked_tree" <<'PY'
import os
import sys

tree = os.path.realpath(sys.argv[1])
users = []
for pid in filter(str.isdigit, os.listdir("/proc")):
    base = f"/proc/{pid}"
    paths = []
    try:
        for link in ["cwd", "exe", "root"] + [f"fd/{fd}" for fd in os.listdir(f"{base}/fd")]:
            try:
                paths.append(os.readlink(f"{base}/{link}"))
            except OSError:
                pass
        with open(f"{base}/maps") as maps:
            paths += [fields[5] for fields in (line.split(None, 5) for line in maps) if len(fields) == 6]
    except OSError:
        continue
    if any(path.strip() == tree or path.startswith(tree + "/") for path in paths):
        users.append(pid)
print(" ".join(users))
PY
  ) && [[ -z $users ]] && rm -rf "$parked_tree"; then
    echo "Deleted the previous dependency tree $parked_tree."
    dependency_state="the candidate tree; the previous tree was deleted after health"
  else
    echo "Warning: kept the previous dependency tree $parked_tree${users:+ (in use by PID $users)}; delete it once no process uses it, before the next dependency release." >&2
  fi
fi

# 9. Prune retired outputs only after health succeeds; never pipe output (EPIPE aborts deletion).
"$node_bin" "$root/scripts/prune-web-assets.ts" "$web_root" >"$work/prune-dry-run.txt"
sed -n '1p' "$work/prune-dry-run.txt"
"$node_bin" "$root/scripts/prune-web-assets.ts" "$web_root" --apply >"$work/prune-applied.txt"
sed -n '1p' "$work/prune-applied.txt"
echo "Current Web build verified; release complete at revision $head."
success=1
