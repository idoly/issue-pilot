# Storage, Transactions and Recovery

AI reference. [Index](README.md) · [Architecture](ARCHITECTURE.md) · [Human runbook](../RUNBOOK.md)

## Sources of truth and state classes

| Data | Authority | Classification |
| --- | --- | --- |
| Users, configuration, Issue relations, parameters, paths and session bindings | SQLite / [schema.ts](../../src/db/schema.ts) | Durable |
| Conversation, tool results and session branches | Pi JSONL | Durable |
| Attachment originals | Files plus DB size/hash metadata | Durable |
| Scripts, reports and query exports | Ordinary work files | Durable |
| Issue branches, private objects and indexes | Git | Durable |
| Modified/untracked/ignored development working files | Recorded checkout; at release, the private store's `refs/issue-pilot/uncommitted/<branch>` capture | Durable |
| Runtime manifests/wrappers, clean shared snapshots, reproducible dependency caches | Owning subsystem | Generated, but unknown/abnormal contents still require inspection |

Human Issue comments and their rows were removed by [migration 0081](../../drizzle/20261118000000_0081_drop_issue_comments/migration.sql); Pi conversations stay in JSONL. [Migration 0082](../../drizzle/20261119000000_0082_retire_private_secrets/migration.sql) removed the retired `user_credentials.model_api_keys`, `application_settings.mysql_stdio` and `application_settings.max_concurrent_issues` columns and the retired `nacos`, `db`, `redis`, `mq`, `es` and `mcpServices` deployment keys after an offline export from a verified checkpoint; [migration 0083](../../drizzle/20261120000000_0083_redundant_trigger_cleanup/migration.sql) removed redundant retired triggers and closed the scope-transition work-mode set. A SQLite rollback cannot restore files/Git. Secret projection is not encryption. A cache/tmp/legacy name alone never proves deletability.

## Relations and identifiers

Keys use ISSUE-YYYYMMDD-NNN... in the configured time zone; internal issueId is UUID. The HTTP Issue DTO's id is the business key, not that UUID. SQLite reserves the next number for that day before the root is claimed. Failed creation can leave a gap; deletion never returns an allocated number. Migration seeds the counter from existing Issues; numbers already deleted before migration cannot be recovered from those rows.

Each Issue matches a valid Service/Environment Deployment and owns exactly one Workspace. resolved iff resolved_at is non-null. Repository records, session binding, attachments, relations, CC, pins and scope transitions have separate persisted relations.

[Migration 0078](../../drizzle/20261115000000_0078_issue_detail_revision/migration.sql) adds an internal `issues.detail_revision` counter. SQLite advances it in the same transaction as a description change, scope-history append, attachment/related-Issue/included-service membership change, or repository/session binding change. These triggers follow the current write contracts and add no route-level invalidation work. Existing rows start at zero without backfilling details. Migration 0081 dropped the comment trigger with the comment table. The counter tracks Issue-owned database writes; filesystem availability and changes to separately managed display names can still be sampled independently.

[Migration 0080](../../drizzle/20261117000000_0080_closed_domain_guards/migration.sql) guards the closed sets that startup recovery and lifecycle SQL match literally: Issue status/priority, Workspace status and Environment kind abort with `invalid_issue_status`, `invalid_issue_priority`, `invalid_workspace_status` or `invalid_environment_kind` (internal failures, not client conflicts). Like 0070 it refuses to upgrade when existing rows fall outside these sets instead of rewriting them. It also mirrors the 0035 deployment guard for included services: a deployment used through an Issue's included service scope in that Issue's environment cannot be deleted or moved (`deployment_is_used_by_issues`). Keep the trigger lists in step with [contracts.ts](../../src/domain/contracts.ts) through a new migration.

[Migration 0083](../../drizzle/20261120000000_0083_redundant_trigger_cleanup/migration.sql) keeps the 0070 Issue type triggers, drops the redundant `issues_retired_type_*` pair, and replaces `scope_transitions_retired_mode_*` with `issue_scope_transitions_work_mode_valid_*`. The new triggers refuse any `from_work_mode`/`to_work_mode` outside the closed set with `invalid_issue_work_mode`, after the same refuse-if-existing-rows check as 0070/0080.

[Migration 0088](../../drizzle/20261219121500_0088_retire_issue_versions/migration.sql) retires the workflow introduced in [0084](../../drizzle/20261206000000_0084_issue_versions/migration.sql). The original membership, approval, content revision, status and dependency edges are offline evidence in `retired_issue_versions`, never an input to live queries or a reason to rebind Git. Former main Issues in `open` or `in_progress` become `pending` so a human can resolve them without first starting Pi. Their interrupted workspaces keep the restart failure diagnostic; ordinary Issues still use bootstrap recovery. All relation pairs keep their existing read-only visibility, IDs and timestamps; the kind discriminator and the workflow triggers are gone. Sessions, workspaces, repository records and files remain in place. The [migration fixture](../../tests/db/issue-versions.test.ts) also checks replay of retired tool results, receipt deduplication and explicit continuation on the original JSONL.

[Migration 0089](../../drizzle/20261228082000_0089_ticketops_import/migration.sql) adds nullable `user_credentials.ticketops` and copies every DingTalk binding into `issue_imports`, retaining base, table, record, Issue, URL, importer and timestamp. TicketOps uses its normalized site, collection and ticket number or numeric Bug ID. Each provider has an independent key space. Creation commits the binding with the Issue, Workspace and attachment metadata. Deleting the Issue cascades its binding.

The database is Node's built-in `node:sqlite` through drizzle's node-sqlite driver, opened with foreign keys off. Transactions are synchronous: a transaction callback cannot await, so no other request runs between its statements and the writer is held only for that synchronous section (the driver types reject promise-returning callbacks). Migrations are `drizzle/<UTC timestamp>_<tag>/migration.sql` folders applied in name order, all pending ones in one transaction; `__drizzle_migrations` records each by name. Records written before this layout carried only the SQL hash and creation time; the first open matches them by hash and adds the `name`/`applied_at` columns, a bookkeeping schema change the [release preflight](../../scripts/host/release.sh) treats like a pending migration. Every database open (server startup and the migrate script) then runs `PRAGMA foreign_key_check` and fails with `database_foreign_key_violation` before the API listens, instead of only after a migration ran, because the advanced migration records would let the next start skip the check. [schema-drift.test.ts](../../tests/db/schema-drift.test.ts) compares a freshly migrated database with schema.ts; its explicit exception list records the known differences.

Owners: [contracts.ts](../../src/domain/contracts.ts), [schema.ts](../../src/db/schema.ts), [bootstrap.ts](../../src/db/bootstrap.ts), [drizzle](../../drizzle). Published migration SQL is immutable. Normal startup does not infer, adopt or repair legacy directories.

## Layout and modes

The current root configuration selects data. [state.ts](../../src/workspace/state.ts) owns paths:

```text
data/
├── issues.db{,-wal,-shm}
├── vectors.db                   # optional, generated vector index
├── git/                         # shared objects, read-only snapshots and development bases
├── workspaces/<lowercase-key>/
│   ├── <repository>/            # dev worktree or read-only code entry
│   ├── .issue-git/              # private Git and <store>.overlay/{base,upper,work}
│   ├── .session-*.jsonl         # current and prior conversations
│   ├── .attachment-*            # original attachments
│   ├── .issue-runtime.json
│   └── ordinary work files and caches
└── control/                     # lease and transaction/recovery material
```

State is 0700, DB/JSONL 0600, originals exact 0400 regular files. Managed files may be listed but not downloaded as ordinary files. Host tools, application dependencies and Web builds stay outside state; there is no application project .venv.

The optional search index is private (0600), outside the authoritative Issue database. It stores Issue IDs, chunk positions, full-text fingerprints and little-endian float32 vectors for the fixed Qwen3 model in a plain SQLite file; a search ranks every Issue version by its closest chunk's cosine distance in process. Only the current chunked table is supported; runtime refresh does not migrate older index formats. Unchanged vectors covering the full text are reusable, and changed documents do not match until refreshed. Credential changes can reuse vectors; a model change requires a rebuild. The index is excluded from business database checkpoints. The search settings and Token stay in issues.db. Startup does not inspect the index. The first refresh publishes the file after the schema and first page commit; later pages update the published index transactionally. Follow the [search API contract](HTTP.md#issue-vector-search) to refresh it; preserve unknown or redirected paths.

No old .issue-pilot compatibility directory, symlink or mount is maintained. Textual old paths in durable JSONL do not drive current file resolution. Execute with the current cwd override; do not rewrite conversation content to normalize paths.

## Missing or redirected Issue roots

Only claimIssueRoot may exclusively claim an empty root during creation. Code preparation, admission and export require the original root to exist. Reject redirected roots or invalid types rather than creating empty state or changing bindings.

Missing roots yield issue_root_missing; invalid roots yield invalid_issue_root. Preserve permission/I/O error meaning. Existing roots may rebuild generated manifests/read-only entries. Generated runtime links are not write-protected in the sandbox, so an absent manifest link is rebuilt on the next preparation; a replaced link (other target or a non-link) and an absent or changed generated file are refused. Missing roots require inspection of DB, Git, remaining files and known recovery sources; shared or remote branches are not substitutes for recorded history.

Runtime preparation validates the entire previous manifest, then changes only entries whose content, target or mode differs, plus missing generated links. Unchanged entries stay at their public paths with the same inodes and never participate in rollback. The manifest still publishes last; failure restores changed entries, and post-publication cleanup failures retain their diagnostics.

Source resolution preserves structured system errors and classified owner failures, including cold-snapshot checks. They must not become source_git_binding_invalid conflicts; HTTP reports internal failures without publishing filesystem paths. Regression: [source failure tests](../../tests/http/source-failures.test.ts).

Work-file access checks the durable Issue root before resolving repository read roots, then validates the path again when opening it. A root listing does not treat a missing Issue root as an empty directory.

Tests: [state.test.ts](../../tests/workspace/state.test.ts), [message-admission.test.ts](../../tests/agent/message-admission.test.ts), [work-files.test.ts](../../tests/workspace/work-files.test.ts), [work-files HTTP test](../../tests/http/work-files.test.ts).

## Issue state audit

Ordinary startup does not compare all Issue records with filesystem entries. Creation still refuses a target occupied in `workspaces/`, and root validation and lifecycle mutations refuse unrepresented contents for the selected Issue. No operation adopts or removes unowned directories as a result of the audit.

[check-issue-state.ts](../../scripts/check-issue-state.ts) opens SQLite read-only and checks required Workspace rows, resolution state, release-marker/repository agreement and directory ownership in both directions: every recorded Issue needs its canonical real root, and unowned directories need inspection. Use the [runbook](../RUNBOOK.md#工单状态审计) command when investigating storage drift, with writers stopped for a consistent comparison. Add `--shared-git` to also audit every shared snapshot's binding and file content against its commit. `--development-git` selects a separate audit of recorded development branches, private stores and reciprocal worktree bindings. It reports mirror differences and exits nonzero for unresolved bindings. A shared-only worktree or released shared ref is reported as evidence, never as a healthy replacement for the required private store; either makes the audit exit nonzero. The audit does not publish refs, switch bindings or recover missing data. Operations that use a root or Git binding also check it on access. The migration that adds indexed recovery validates existing Issue relations before applying it; this migration can take time proportional to the database size once.

## Attachments

[attachments.ts](../../src/workspace/attachments.ts) streams uploads once into private staging under `control`, calculates size/SHA-256 and syncs the sealed 0400 file. On the same filesystem, publish that inode under a new no-clobber name in the Issue root, remove the staging name, and sync the root before committing metadata. There is no attachment copy or backup. Reads verify direct root ownership, regular-file type, exact 0400, size and hash. Recheck the opened descriptor's real location and send from that descriptor, avoiding check/reopen races.

Mutation reserves the Issue and closes the old session before applying files; it does not repair abnormal roots. Keep the old original addressable until the transaction replaces its active record with an exact retirement record. After commit, verify and unlink only those recorded originals. A failed unlink leaves the record and evidence for the next successful edit; no directory sweep claims unrepresented files. Preserve primary and cleanup failures; cleanup failure does not undo a committed edit.

Preparation reads originals without automatic editable copies. Explicit editing creates work files. Pasted images stay in Pi messages. Regression: [attachment-api.test.ts](../../tests/http/attachment-api.test.ts).

## Work files and source writes

[work-files.ts](../../src/workspace/work-files.ts) atomically replaces query exports only after same-directory temporary writing and protocol close both succeed. Earlier failure retains old content, never automatically reruns SQL. Serialize same-path operations and permit cancellation while waiting: a cancelled waiter settles immediately and never runs its producer; once started, the producer owns cancellation and cleanup.

File/source APIs check paths, managed names, Git controls and actual opened locations, not arbitrary host paths. Work-file listings read incrementally through the pinned directory and reject on the first entry beyond the budget; virtual repository entries count toward the same limit. Clean only temporaries owned by the current operation. Retired publication/snapshot/download layers stay retired. Real outputs/work/attachments directories are ordinary paths, not legacy aliases.

[source-browser.ts](../../src/workspace/source-browser.ts) creates files through exclusive temporaries and no-clobber publication. Competing creation cannot overwrite another result. source_create_cleanup_failed may leave a complete published target: reread before retrying. Saves require the previously read SHA-256; never remove conflict checking.

Source previews and save preconditions share one bounded descriptor reader. Enforce the byte limit during reading, even when a file grows after stat; returned size and hash describe the actual bytes read. This is a read budget, not a filesystem snapshot.

Preview, source, diff and MCP inline limits are separate from ordinary downloads and total durable history. Regression: [source-pagination.test.ts](../../tests/workspace/source-pagination.test.ts).

## Git and workspaces

Shared bare stores retain baseline objects/refs. A shared snapshot `git/checkouts/<store>/<commit>` is an immutable file tree with a read-only `.git` directory (HEAD at the commit, commondir pointing to the store, a prebuilt index); it is not registered as a worktree of the store, but Git commands in it (log, show, blame, grep, status) work. It is built privately under control and published by one rename, so its presence means it is complete, and its commit is retained under `refs/issue-pilot/snapshots/` at build time. Local `rsync` seals regular files (0444/0555) and uses `--link-dest` with checksums and permissions to reuse unchanged paths from the latest sibling snapshot. The temporary link source contains only real directories and regular files, preventing a symlink in the earlier commit from redirecting a lookup outside that snapshot. The final tree preserves the new commit's symlinks. Hard links stay within the shared pool for the same repository and layout. Writable Issue paths never link directly into the pool. Dev Issues retain private branches, objects, indexes and worktrees while reusing shared objects read-only through alternates. Because a borrowed object may be unreachable from every shared ref, application Git never prunes unreachable objects (`gc.pruneExpire=never`), including the automatic GC a fetch can start; a manual GC of a shared store must do the same. Never share writable cross-Issue hardlinks.

Trusted Git runs outside the sandbox against model-writable worktrees, so every application invocation goes through [git-command.ts](../../src/workspace/git-command.ts): it prepends `core.fsmonitor=false`, `core.untrackedCache=false`, `diff.ignoreSubmodules=all`, `submodule.recurse=false`, `core.hooksPath=/dev/null` and `gc.pruneExpire=never`, sets `GIT_CONFIG_NOSYSTEM=1`, and every `status`/`diff`/`diff-index` call also passes `--ignore-submodules=all`. Repository-controlled configuration, including configuration of a nested repository Git might inspect, therefore never selects a program. Submodules are never recursed into. A staged gitlink that HEAD does not already contain is an embedded repository: the shared Git owner unstages only those literal paths and refuses staging/committing with `embedded_repository_not_allowed`. Web and Agent use the same rule. If this cleanup throws, times out or exits unsuccessfully, report `workspace_git_index_cleanup_failed` with outcome `unknown`, preserving the rejection and cleanup diagnostics instead of claiming the index was restored. Submodules already recorded in HEAD remain inspectable as plain gitlinks.

Git index paths must decode losslessly as UTF-8. Invalid bytes refuse inspection before any cleanup reset and preserve the entire index; replacement decoding must never turn one path into another. Literal path handling still permits valid Unicode names and Git pathspec punctuation.

An Issue with no selected repositories and no release marker has no code. It can be prepared, resolved and reopened without Git; it is not eligible for code release. Never infer the selected set from all repositories configured on a service. The classifications below are for nonempty code sets.

| Repository-set classification | local_path | working_branch |
| --- | --- | --- |
| read_only | All null | All null |
| development_workspace | All non-null | All non-null |
| development_snapshot | All null | All non-null |
| invalid | Mixed or other combination | Refuse and preserve |

Code reads validate the selected binding against its recorded prod/test commit or local dev working branch. Before exposing a shared snapshot to the code browser, work-file reader or Agent, check that its `.git` directory names the recorded commit and store; this runs no Git and reads no file content. Snapshot immutability rests on read-only files, the sandbox's read-only mount and application code never writing there; the offline audit compares every path, mode and byte. Preserve a changed snapshot and refuse access to it; unrelated snapshots do not block startup or other reads. Read-only recovery checks related context before starting Git work. Recovery checks HEAD, common directory, pointers and branch. Fetch the exact branch using full refs. Refuse symbolic tracking destinations, including dangling ones. Allow a non-fast-forward update only to the selected origin tracking ref so a rewritten upstream branch can be compared again. Verify the Git porcelain receipt against the tracking tip, including unchanged tips. An old tracking ref or a same-name tag cannot replace a missing branch. Restore dev only from valid recorded local branches: no reset, remote fallback or guessed rebinding. Ref publication uses compare-and-swap and rejects unexpected external changes.

Before removing a development worktree, publish and retain its exact private branch tip under `refs/issue-pilot/snapshots/`. A released Issue derives its repository entries from the recorded branch and publication commit; release does not write repository links or rebuild its runtime manifest. Previously generated links, if present, must still match the recorded commit. If an older release has no retained ref, the exact shared mirror can establish local reachability only after validating the private branch and publication marker. The code browser can read a cold snapshot directly from Git. Work-file access exposes a repository entry even without a link and requests the exact shared checkout only for filesystem reads. A related Agent round links the checkout from its own runtime and grants read access for that session. No read fetches from the remote or reconstructs a missing Issue root.

The application never removes a shared checkout. A snapshot holds no unique data: when one is missing, the retained ref lets the next filesystem read materialize the same commit again without the remote. Snapshots that were registered Git worktrees (the earlier format) are refused as changed.

New development checkouts have one independent work directory per selected URL. The private Git directory owns HEAD, index and refs (`core.bare=false`). A relative `.git` file points there; a private `gitdir` file points back to that exact file. The server owns [FUSE mounts](../../src/workspace/checkout-overlay.ts) during its state lease. Opening a new development checkout stages the index with native read-tree, a private `<store>.overlay/{base,upper,work}` and an empty mount point. The immutable lower directory `git/bases/<store>/<commit>` is shared across development Issues at that tip. It retains ordinary checkout modes for copy-up, separate from sealed analysis snapshots. Only the merged view is writable by the Issue. The private upper holds the Git pointer, changed files, whiteouts and build products. Preserve the layer, extended attributes and exact base binding. A missing bound base or unexpected mount point must stop restoration. Validate a mounted view against its upper directory inode and the visible private pointer. A merged .git file can report the lower directory inode after enumeration. An offline audit reads the pointer in the upper without mounting.

A normal shutdown detaches opened views after sessions stop. Reads restore existing layers on demand without fetching. Release captures the merged contents before detaching, and retains private HEAD and refs. A busy unmount refuses removal. Standalone Git operations outside a server lease have no mount lifetime and create ordinary independent directories. Historical private bare stores continue to use their own linked registrations. Check that `core.bare` matches the recorded layout as well as validating both pointers and commondir; a mismatch must stop release before unlinking. The development audit checks the recorded branch even on released independent stores. Use explicit Git directories for store commands so a damaged store never redirects publication into an enclosing application checkout.

The private store is the sole runtime authority for recorded development branches. A missing store fails even if a shared mirror exists. Normal preparation validates an existing worktree without rewriting its Git registration. Git preparation and restoration validate the creation-owned Issue root before touching repositories; they never create or remove that root. New Issue branches are created directly in the private store at the configured baseline, without upstream tracking or a shared worktree registration. Recorded baselines and branches stay history. A configuration change is not a removal request. Validate current ownership of recorded URLs before preparing a scope change; recheck removals against the old scope in the final transaction before committing the new one. A retained ref protects the borrowed baseline objects, both at creation and when a removed repository is included again with a refreshed baseline. The first publication compares the shared ref against absence; later publications compare against the previous published commit and refuse external changes. New shared stores are published only after their origin is configured. Before fetching, require exactly one effective origin fetch URL matching the requested repository; never repair drift in place. An unrecognized store, mismatched HEAD or historical worktree registration needs inspection, not conversion or automatic rebinding.

Release requires resolved, idle and correctly bound state. Uncommitted work does not block it: without touching the worktree or its index, the Git owner records every file (tracked, untracked and ignored, through a temporary index) as a commit whose first parent is HEAD and whose second parent holds the staged tree, sets `refs/issue-pilot/uncommitted/<branch>` in the private store to it and only then removes the checkout. Even a clean Git status can hide byte differences. New captures use a temporary Git directory, an empty attribute source and the existing object database to preserve working bytes independently of the staged tree. Restore captures marked `issue-pilot: raw worktree at release` without conversions and apply normal checkout conversions to older captures. Recheck the captured or clean state, binding and exact published tip before removal; an intervening change stops release. Reopening, and a removal's own rollback, recreate the worktree at the recorded tip and restore that commit's files and staged tree exactly; a capture whose first parent is not the tip is refused. Every removal rewrites or deletes that ref, so a later restore never revives an older capture, and a reopen rollback discards restored files only while they still equal the capture. State a capture cannot represent still blocks release and every other removal: a pending `MERGE_HEAD` (the second parent is still uncommitted), unmerged entries, `assume-unchanged` or `skip-worktree` entries (Git can omit their local edits), nested repositories and recorded gitlinks that are not absent or empty real directories (checked without running Git inside). Scope removal and Issue deletion still require a clean worktree. Remove only registered code; retain Issue root, conversations, originals, work files and private branches. Failed release compensation is an unknown outcome requiring inspection; maintenance reports it as a failure, not a blocked candidate. Missing roots cannot be released/reopened. Reopening a development Issue also requires its entry or included services to still bind every recorded repository URL with a working branch; otherwise it returns issue_repository_binding_changed (checked after the root checks), because the next round could no longer use the recorded checkout. `issue_workspaces.released_at` is the sole release marker: it is committed in the same transaction as the snapshot repository rows, survives runtime rehydration, and is cleared by reopen, conversion or scope migration. Maintenance selects and completes releases from that marker instead of inferring them from status, `runtime_ready` and repository rows separately.

Owners: [git.ts](../../src/workspace/git.ts), [issue-git.ts](../../src/workspace/issue-git.ts), [lifecycle.ts](../../src/workspace/lifecycle.ts).

Read-only to development conversion validates and captures the recorded local snapshot before replacing runtime links. If Git or the database finalize fails, restore those captured links without fetching upstream or rewriting repository rows; an advancing or unavailable remote must not change the analyzed version.

## Deletion and cross-medium failure

Admin DELETE /api/issues/:key permanently deletes an Issue; it is not workspace release. Refuse active work, inbound relations, abnormal roots and dirty registered worktrees; there is no force option.

Close the session before the final root, layout and Git cleanliness checks, because shutdown hooks may still write files. Detach registered views, stage the entire Issue root including private Git and upper layers at control/deletions/<key>-<uuid>, then delete DB relations transactionally. On DB failure move the same root back and remount detached views without rebuilding files. This retains file identities, permissions, indexes and Git registration exactly. Deletion performs no Git publication, retention or worktree mutation, and runs no Git command at the staged location. After commit delete staged content. Originals, JSONL, work files and private Git are permanently deleted; unrelated Issues, shared caches and published branches are outside scope.

Files and SQLite cannot commit atomically. A 500/disconnection does not prove no deletion occurred. Post-commit cleanup failure does not restore partially removed contents. Inspect DB presence, the exact staging path, Git registrations and relevant constraints before retrying. Never broadly clean or recreate empty records/roots.

## Capacity sampling

Issue totalBytes includes originals, JSONL, work files, caches, private Git and upper layers. Use `du -x` to exclude merged mount points. sharedGitBytes counts the shared pools separately. Neither is whole-disk usage or an atomic filesystem snapshot.

GET /api/workspaces/stats returns { snapshot, sampling, error } immediately. snapshot is the last complete sample or null before the first sample; ordinary reads never wait for the lifecycle queue or rescan an existing snapshot. A cold read starts one background sample. POST /api/workspaces/stats/refresh requests a background sample and overlapping requests join the active work. Polls do not automatically retry a failed sample. The next scheduled pass or explicit refresh retries; failures retain the last successful snapshot and expose only a stable error code. Lifecycle/policy changes supersede in-flight publication without discarding the previous display. sampledAt marks batch completion; candidate bytes are not guaranteed reclaimable bytes. This response envelope requires the Web and API to be deployed together.

The background pass measures Issue roots for high water, updates their sizes after release, and publishes complete statistics using those measurements, plus Git eligibility and shared Git usage. A failed size command may print a lower bound; the affected Issue is skipped, other candidates continue, and the last complete snapshot remains visible. High water excludes shared Git and is not a filesystem quota. Retention and quota release only eligible development worktrees; a recorded release still counts toward capacity but has no worktree to release. Capacity sampling does not rebuild or inspect its generated view; explicit inspection, reads and reopen verify their recorded bindings. The first scheduled pass waits one configured interval after listening (root default 15 minutes); zero disables automatic passes but permits explicit sampling. Each scheduled pass finishes before the next delay starts.

Whole background jobs serialize on their own queue. Each measurement/inspection batch contains at most taskConcurrency Issues and joins the lifecycle queue separately; each automatic release and the shared Git measurement also join it separately. A foreground reopen, release or other lifecycle mutation can run between batches, after reauthorization, instead of waiting for the whole fleet scan. A single batch, Git measurement or release may still take time. A queued foreground mutation or policy update supersedes the pass's measurements: remaining automatic releases are skipped and the old pass cannot replace the displayed snapshot. Actual removal still rechecks state and measures bytes under the Issue reservation, with lifecycle queue → Issue reservation acquisition preserved. HTTP snapshot reads do not join either queue. Shutdown refuses new work, drains all batches of admitted background jobs, then drains remaining lifecycle work.

The home page's workspace storage card reads a snapshot when the page opens, on each `workspace_stats` event and on every application-stream reconnect (see [Protocols](HTTP.md#async-execution-sse-and-paging)); it does not poll. It never overlaps read requests, cancels them on navigation/disposal, preserves displayed results through errors, and exposes an explicit background resample button. Display the full sample timestamp and the retention due date derived from resolvedAt, not the Issue key's creation date. Released code still retains private Git (including any release capture), originals, JSONL and ordinary work files; the released code view shows the published branch tip, and captured uncommitted files return on reopen.

Shared checkouts have no capacity budget and no automatic removal; they count toward the shared Git usage the statistics report.

## Database checkpoints

Current policy is database-only recovery checkpoints, not new full Issue-file backups. Routine inspection/restart creates none. Before a migration or high-risk DB mutation, create/validate a consistent checkpoint; retain only the latest and previous valid checkpoints after success. Inspect unknown failed materials before rotation.

Obtain operation authorization, verify the target, block admission, drain work, stop all writers and release the lease first. Copying only a live WAL main file is invalid. Checkpoints do not restore originals, sessions, work files or Git. If that recovery scope is insufficient, stop instead of silently creating full file backups.

The example requires explicit absolute paths. Its parent directory must exist outside state, be non-symlink and private 0700. The script does not stop the application; do not use default live paths for experiments.

```bash
DATABASE_FILE='/absolute/path/to/state/issues.db' \
CHECKPOINT_ROOT='/absolute/path/to/private-checkpoints' \
python3 - <<'PY'
import contextlib
import os
import pathlib
import sqlite3
import tempfile

source = pathlib.Path(os.environ['DATABASE_FILE'])
root = pathlib.Path(os.environ['CHECKPOINT_ROOT'])
if not source.is_absolute() or not source.is_file() or source.is_symlink():
    raise SystemExit('database must be an existing regular file at an absolute path')
if not root.is_absolute() or not root.is_dir() or root.is_symlink() or root.stat().st_mode & 0o7777 != 0o700:
    raise SystemExit('checkpoint root must be an existing private 0700 directory')
checkpoint = pathlib.Path(tempfile.mkdtemp(prefix='db-checkpoint-', dir=root))
partial = checkpoint / 'database.sqlite.partial'
partial.touch(mode=0o600, exist_ok=False)
with contextlib.closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live:
    with contextlib.closing(sqlite3.connect(partial)) as saved:
        live.backup(saved)
        if saved.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise SystemExit('checkpoint integrity check failed; preserve partial for inspection')
        if saved.execute('PRAGMA foreign_key_check').fetchall():
            raise SystemExit('checkpoint foreign key check failed; preserve partial for inspection')
partial.rename(checkpoint / 'database.sqlite')
print(checkpoint)
PY
```

Only database.sqlite signifies completion of this example's copy and checks; preserve .partial for inspection. Record source revision, root configuration, source DB path and time without secrets. Passing SQLite checks does not validate file/Git alignment or old-code compatibility.

The retired secrets removed by migration 0082 survive only in the private pre-release export recorded in the [runbook](../RUNBOOK.md#退役密钥留证). Keep it like a credential; the one-off export tool was removed after the release.

### Restoring a checkpoint

Only after authorization for the write loss. Stop every writer first: the application and every offline tool that uses the same state lease. Keep the broken configured database plus its `-wal`/`-shm` sidecars aside as evidence; do not delete or overwrite them. Copy the checkpoint's `database.sqlite` to the configured database path as a 0600 regular file owned by the runtime user, with no sidecars from the broken copy. Then start the code revision that matches the checkpoint; do not start a newer revision and expect it to downgrade the schema.

Everything written after the checkpoint is lost. JSONL conversations, attachments, work files and Git are not restored and may no longer match the restored rows; replaying them is not a supported reconstruction. Migrations 0079 and later cannot be rolled back by code alone. If the checkpoint predates them, restore the matching older revision and preserve the failed database for inspection. The release rollback rules are in [Deployment](../DEPLOYMENT.md#协调发布后端与-web); ordinary restarts create no checkpoint.

## Build artifacts

[Artifact cleanup](../../src/workspace/build-artifacts.ts) previews all workspaces in bounded batches. Each batch joins the lifecycle queue and each Issue has its own reservation. Report skipped or busy Issues to the administrator. Cleanup only processes selected Issues, one reservation at a time, closes the session before removal, rechecks admin access after waits and requests one fresh capacity sample after the batch. The server enumerates files again and compares the selected groups with their preview tokens before unlinking any files. An interrupted cleanup can be partial. Never replay after an unknown outcome.

Use project Git ignores, a tracked build manifest, the output path and file type together. Exclude HEAD/index files, nested repositories, symlinks and shared files. Maven cache downloads require both Maven Resolver remote attribution and a matching checksum. For npm and pnpm v3, match each single-link blob against both its index integrity and SHA-512 content address. Check only the Issue root and its direct hidden tool directories containing a local node_modules. Remove verified npm HTTPS fetch records before their content, only if the group is complete. Stale npm hits can break subsequent installs. Keep pnpm indexes, locally installed dependencies, Maven metadata and all unclassified files. Only remove specifically enumerated files and empty subdirectories. No tool controlled by a model invokes this operation. See [HTTP coverage](../../tests/http/workspace-artifacts.test.ts).

[Checksum cancellation](../../tests/workspace/build-artifacts.test.ts) must close the file even when the request ends during open. Check cancellation after opening the descriptor and pass the signal to the stream for cancellation during reads.

The read-only [usage breakdown](../../src/workspace/lifecycle.ts) uses the same allocated-block and filesystem boundary as the capacity sample. Charge private overlay data to code and exclude mounted checkout views. Directory names are estimates for display only. The remaining bytes include ordinary work files and directory metadata. Usage never authorizes deletion.

## Retention and cleanup

After migration, live storage/Git repair or abnormal recovery, verify relevant integrity/FK, modes/hashes, session bindings, refs/worktrees and unmanaged paths. Routine Web/backend releases use health, artifacts and focused behavior checks instead of full state scans.

Preserve unknown/unrepresented directories, quarantine, failed staging and changed worktrees. Existing recovery archives need provenance and cross-medium consistency; a DB or branch alone is not a complete recovery point. This does not authorize accumulating new full-state snapshots.

Documentation archives are not required. Their removal does not authorize deleting durable business history, immutable migration SQL, fixtures or operational recovery evidence.
