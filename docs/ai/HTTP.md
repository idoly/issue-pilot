# HTTP, SSE and Inbound MCP

AI reference. [Index](README.md) · [Configuration](CONFIGURATION.md)

These are current source contracts, not a generated complete schema. Route owners live in [src/http](../../src/http), Web requests/DTOs in [client.ts](../../src/web/src/data/client.ts), and inbound MCP in [server.ts](../../src/mcp/server.ts).

## Identity and access

The application issues no login session. X-Issue-Pilot-Subject selects a DB user; it is not authentication. A trusted gateway must authenticate, overwrite client identity and protect Web/API/download/SSE/MCP without direct-access bypass. There is no per-Issue ACL.

[requireCurrentUser](../../src/configuration/access.ts) requires active identity, pins implicit selection by createdAt/subject, and reloads authorization after relevant waits. Deactivation never switches identity. developer and isAdmin are independent.

Code lives in analysis (prod/test) or code-writable (dev) environments, and only the developer role may change it: every Source mutation and every Agent message/retry that can run a dev Issue requires `role=developer` (403 `developer_role_required`). isAdmin does not grant it. Metadata and relation edits by other roles may save, but cannot enqueue a dev Agent round. Analysis Issues still accept Agent messages from every role. [canWriteIssueCode](../../src/domain/contracts.ts) is the one predicate the server and Web use; the routes re-read the person, the Issue and its environment kind after reservation/admission waits.

Session lists, history pages and complete query reads reauthorize inside the configuration scope after waiting. Complete query reads also reauthorize after session preparation. SSE reauthorizes after catalog/transcript preparation and before sending headers; a deactivated reader receives an ordinary error, not a successful replay. This admission check does not revoke an already established stream. Regression: [session-read-identity.test.ts](../../tests/http/session-read-identity.test.ts).

Not every GET checks identity: examples include /api/issues, /api/issues/:key, /api/users, /api/catalog and /api/config. Work-file list/download, attachment originals and Source reads require an active current user and reauthorize after the scope queue or shared-checkout wait. Download links opened as plain navigation carry no page-selected subject header, so in selectable mode they resolve through the implicit identity rule (the oldest active user); only the Web fetch paths send the selected subject. Assignee/reporter relations are not read access control. API/MCP private,no-store headers (selected by matched route, so query strings do not bypass them) are not authorization or encryption.

Root `http.identity` (server-only, default "selectable") selects the identity mode; buildApi's identity option overrides it for tests. GET /api/me returns the person plus identityLocked (true for "gateway"). When locked, the Web hides the account switcher, never sends a page-selected subject header and forgets the remembered choice; it keeps the resolved subject only as a late-response guard. Requests issued before the first /api/me response may still carry a previously remembered subject, so the gateway must overwrite it. The Web receives the Issue list only from the identity-free application stream, whose EventSource never sends a page-selected subject. The flag is not authentication.

In "selectable" mode a missing subject header selects the oldest active user. In "gateway" mode an onRequest hook in [api.ts](../../src/http/api.ts) rejects any /api/* or /mcp request (by matched route, otherwise path without query) whose X-Issue-Pilot-Subject is missing or empty with 401 {"error":"current_subject_required"}; there is no implicit selection. /health, /health/activity and Web assets are exempt.

Browser writes to `/api/*` and `/mcp` must come from the same origin, not merely the same site. When Fetch Metadata is absent but `Origin` is present, it must match the request scheme and host seen by the server. Header-less native clients still require the ordinary identity checks; the origin guard is not authentication.

Native browser EventSource does not send the page-selected subject header. In "gateway" mode the gateway must inject the header into SSE requests too, or the stream is refused; in "selectable" mode the server uses its implicit user selection. Protect SSE as well as ordinary fetches.

## Requests and responses

:key is the business key, accepted case-insensitively. Issue DTO id also returns the canonical key; do not substitute the internal UUID. Ordinary writes use JSON; file/stream responses are different protocols.

| Request | Meaning |
| --- | --- |
| GET /health | {"ok":true} after a lock-free `SELECT 1` on the open database connection; 503 {"ok":false,"error":"database_unavailable"} when it fails. Fastify also answers 503 while closing. No model/external-service health guarantee |
| GET /health/activity | {"running":n,"queued":n}: Issues whose Agent round holds an execution slot, and Issues with other admitted or queued Agent work (the run states of the Issue summaries). Counts only, no Issue identifiers; the host release script refuses to stop while either is non-zero |
| GET /api/me, /api/catalog | Current user and service/environment catalog |
| GET /api/issues | Full summaries from one SQLite statement, sorted by creation/key descending; no server filtering/paging. Summaries (and the detail, which extends them) include reporterSubject and sorted ccSubjects, loaded by a correlated subquery in the same statement. The shared [summary projection](../../src/http/issue-summary.ts) includes the actual sorted CC list and the [internal detail counter](STORAGE.md#relations-and-identifiers) in the revision digest. Same-second edits invalidate open details without reading descriptions or other detail rows in the list read. |
| GET /api/issues/:key | Details, workspace (status, sourceAvailable, runtimeReady, lastError, retryable), attachments, repositories, relations and scope history from one SQLite read snapshot. Live Agent state and filesystem availability are sampled separately. |
| POST /api/issues | 201, persisted and scheduled, not model completion |
| PATCH /api/issues/:key | 200, complete metadata form, not arbitrary partial merge |
| POST .../agent-messages | 202, empty body, input admitted; developer required while the Issue's environment can modify code, rechecked by the engine's reauthorize callback. Inbound MCP issue_message uses this route |
| GET .../agent-messages/:id | Sender-scoped durable receipt; queued / started / rejected / unknown |
| GET .../sessions/:sessionId/query-results/:entryId | Exact saved successful native query text, text/plain, private/no-store; validated Issue/reset chain and displayed branch, at most 1 MiB UTF-8. Unknown/non-query entries are 404; oversized results are 413. No filesystem path input or query execution. |
| POST .../abort | 200 after current/queued cancellation cleanup |
| POST .../retry | 202 when unresolved, the environment's role gate allows the caller and reservation checks permit |
| PATCH .../status | Manual pending → resolved or resolved → open; Web rereads after a transition conflict without repeating the write |
| POST .../approval | Approve a version's child Issue at `{contentRevision}`; product or developer; returns the summary; no session close or enqueue (see [Versions](#versions)) |
| POST .../version-merge, .../version-revert | Developer; merge an approved child (`{contentRevision}`) into dev-<version>, or revert its merges; per-repository results (see [Versions](#versions)) |
| GET /api/version-merges | Merge state of every child of an unresolved version, by key, from local Git only |
| DELETE /api/issues/:key | Admin permanent deletion, 204; not code release |
| GET .../files?path=... | Directory entries; managed files list-only; active current user |
| GET .../files/download?path=... | Authorized ordinary file download; active current user |
| GET .../attachments/:attachmentId | Original verified for mode, size, hash and path; active current user |
| GET /api/workspaces/stats | Last sampled statistics without waiting |
| POST /api/workspaces/stats/refresh | Requires an active current user and, like every write, passes the cross-site check; starts a full scan at most once per root `http.workspaceStatisticsRefreshIntervalMs` (30 s) and returns the same envelope. Earlier refreshes return 429 workspace_statistics_refresh_too_frequent |

Issue comments are retired: there is no comment write route, detail has no comments field and inbound MCP exposes none. [Migration 0081](../../drizzle/20261118000000_0081_drop_issue_comments/migration.sql) dropped the issue_comments table and its rows.

Configuration, users, repositories, MCP, capability switches, pins and statistics have separate owners. Do not infer bodies/permissions or impose one concurrency mechanism on all endpoints. Admin PUT /api/config/agent replaces the shared model, runtime and optional key update; it requires `expectedRevision` from GET /api/config `agent.revision`, checks it inside the configuration scope queue before writing, and returns `{ ok: true, revision }`. A stale draft gets `configuration_changed`; the Web keeps it and offers a reload. Configuration, user, credential, repository and capability writes are not refused while Issues run and do not close their sessions; running rounds keep their inputs and each Issue's next round picks up the change ([session freshness](CONFIGURATION.md#session-freshness)). A development round that was recording a new working branch on a repository such a write unbound fails with `issue_repository_configuration_changed` (409 category, reported as the Workspace error) and can be retried.

Failure classification follows owner outcomes first. A constraint nested in AggregateError or SuppressedError cannot make a combined operation/cleanup failure a retryable conflict. The shared diagnostic reader traverses causes, aggregate members and suppressed failures; logging projects the outer error without exposing private nested messages or SQL parameters.

Request logging is one line per request an operator needs, written by [RequestLogController](../../src/http/request-log.ts) when the response errored, the status is at least 400, the method is not GET/HEAD, or a read not asking for text/event-stream took at least 1000 ms: method, matched route pattern (an unmatched request logs its path without the query), status and response time. Successful reads and SSE streams write nothing, and routes registered with logLevel "silent" (paths or bodies naming files, subjects or credentials) stay silent. The root http.logger switch still turns the application log on or off.

## Issue vector search

Owner: [issue-search-routes.ts](../../src/http/issue-search-routes.ts) and [issue-index.ts](../../src/search/issue-index.ts). See the [configuration guide](../CONFIGURATION.md#工单语义搜索) for the operator workflow.

- Search configuration is owned by the [runtime parameters](CONFIGURATION.md#runtime-parameters) editor API: admin GET /api/config/parameters?include=issueSearch exposes enabled, accountId, tokenConfigured and revision in issueSearch, and PUT /api/config/parameters saves that group together with parameter overrides. Updates require expectedRevision, enabled and accountId; omitted apiToken keeps it for the same account, null clears it. The Token is only sent to the fixed Cloudflare HTTPS origin. A committed settings change aborts in-flight search operations. Ordinary catalog exposes only issueSearchEnabled when true.
- POST /api/issue-search takes a nonempty query (max 500 characters). Any active user can search across all accounts. Results are at most 10 business keys with current title, status and assignee name (subject if unnamed, null if unassigned). Each Issue ranks once by the lowest local cosine distance across its chunks. Deleted Issues and Issues whose full text no longer matches the indexed digest are skipped. One embedding request ranks IDs/digests in memory by each document version's closest chunk; batches of 40 are checked against current Issue text until 10 valid hits or exhaustion. Distances are computed once, but ranking sorts all candidates; each batch rechecks cancellation and authorization. Closing the connection discards the ranking. This is not a cross-database mutation snapshot. There is no keyword fallback or implicit refresh.
- Admin POST /api/issue-search/refresh starts with {} and follows nextCursor by sending { after }. Each call checks up to 256 Issue rows. It embeds the title and complete description in chunks of at most 7,000 UTF-8 bytes, normally up to 16 chunks per call; an oversized historical Issue uses serial batches of up to 16. A write replaces all chunks for an Issue atomically. Counts refer to Issues, and a full pass also removes deleted entries. Cursor traversal is not a cross-mutation snapshot. Completed batches remain useful if a later batch fails; restart traversal to pick up earlier edits.
- Cloudflare uses the Qwen3 embeddings REST endpoint with separate document (12-second deadline) and query (20-second deadline) inputs. Timeout, access denial, malformed results and rate limits return stable errors without a provider body. Requests are not retried automatically. Disabled search, missing credentials or a client that disconnected before admission cannot start a provider request. A later disconnect aborts ongoing work. Startup and settings saves do not open or build the index.

## Creation and complete-form edits

Creation requires title, priority, serviceKey and workMode. Mappings belong to [contracts.ts](../../src/domain/contracts.ts); environmentKey/type are not extra create inputs. HTTP requires p0–p3 explicitly, unlike MCP defaults.

```json
{
  "title": "Inspect the demonstration module",
  "description": "Read-only analysis; do not modify code.",
  "priority": "p2",
  "serviceKey": "demo-service",
  "workMode": "test_analysis",
  "assigneeSubject": null,
  "ccSubjects": [],
  "relatedIssueKeys": []
}
```

Replace the example service with a configured service. Dev requires active developer creator and credential owner; reassigning to a non-developer fails. Unassigned Issues use reporter credentials and appear in no one's assigned queue scope.

Attachments use multipart: issue holds complete JSON; files can carry uploads. Issue creation and edit check the current active subject before staging multipart files, then reauthorize after queue waits. Originals are part of Issue transactions, not an independent upload-write API. HTTP file streaming has no business file-size/count ceiling, but fields, transport and proxies retain limits. MCP Base64 and pasted Agent images have distinct budgets.

PATCH still requires title/priority. Omitted description/assigneeSubject/ccSubjects become empty/unassigned/empty list. relatedIssueKeys is the complete related set; unlike those fields, omitting it keeps the current relations so a metadata-only caller cannot detach them, and [] clears them. dependencyIssueKeys follows the same rule for a version child's dependencies. removedAttachmentIds removes named originals; others remain. Service/environment/type/workMode cannot be changed through ordinary editing.

GET detail includes editVersion, a SHA-256 digest of metadata, scope, attachment IDs, CC subjects and relation tokens (a reference is its related Issue ID, a dependency `depends_on:<id>`, so reference-only Issues keep their earlier version). The Web editor captures this version when opened and sends expectedEditVersion; background refresh never changes the draft's baseline. PATCH compares it inside the scope queue and Issue reservation before side effects, returning 409 issue_edit_conflict on mismatch. Agent progress and timestamps do not invalidate the version. Conflicts retain the local draft and uploads until explicit reload succeeds; identity/navigation guards reject late reloads. expectedEditVersion is required for every edit, including multipart and save-with-reset requests; missing or malformed versions return 400 invalid_issue_edit_version. There is no unconditional-write path.

Only a bound Issue includes the opaque `resetVersion` in detail, derived from its SQLite binding without reading transcript contents. `resetSession:true` requires `expectedResetVersion` from the editor's original detail as well as `expectedEditVersion`. A missing/malformed token is 400 `invalid_reset_version`; a replaced session is 409 `agent_session_changed` before session close, original publication or metadata changes. A normal save needs no reset token. The independent reset endpoint still uses `expectedSessionId`. Coordinate backend and Web rollout: old editors cannot submit this reset precondition and must refresh before resetting.

After developer/unresolved/session checks, metadata, attachment records, CC recipients and the new session binding commit in one SQLite transaction. Transaction failure rolls back these records and removes the prepared file; attachment originals retain their own rollback/finalize owner. Subsequent enqueue, reset notification or summary failure returns 500 with `outcome:"committed"` and `issue_edit_enqueue_unconfirmed`, `issue_edit_reset_notification_failed` or `issue_edit_summary_unavailable` respectively. An unconfirmed enqueue may have happened. The editor offers only a read after a known commit; a lost/unreadable receipt is not evidence of a rollback.

Owners: [edit-command.ts](../../src/issues/edit-command.ts), [issue-routes.ts](../../src/http/issue-routes.ts). Tests: [issue-api.test.ts](../../tests/http/issue-api.test.ts), [session-reset.test.ts](../../tests/http/session-reset.test.ts).

## Messages, cancellation and retry

Text uses {"message":"..."}, trimmed and nonempty, bounded by limits.agentMessageChars. Identity and X-Issue-Pilot-Message-Id are checked before the body (including multipart images) is read, and identity is checked again afterwards. Multipart images require one message field and repeated images files, declared PNG/JPEG/GIF/WebP. Root [agentImage limits](../../issue-pilot.config.ts) independently bound file bytes, total bytes and count; text is still required.

Persist before dispatch/acknowledgment, pin sender and reauthorize after waits. X-Issue-Pilot-Message-Id accepts 1–128 ASCII letters, digits, underscores or hyphens; absent IDs are generated by the server. The Web composer generates its ID with Web Crypto randomness available on both HTTP and HTTPS. The existing JSONL admission stores the ID and sender. Repeating an admitted ID with identical text/images acknowledges it without execution; changed payloads return agent_message_id_conflict (409). Receipts cover the current session and its validated reset history. started is a conservative dispatch marker, not evidence of completion. unknown is inconclusive and never authorizes automatic replay. Resolved Issues reject new input but can acknowledge an existing receipt. Input sent while a round runs is admitted queued like any other; its receipt becomes started when the running round pulls it at a turn boundary or its own round starts it (see [Agent](AGENT.md#admission-and-recovery)). Receipt lookup reads the session without waiting for the scope queue, so it answers while a configuration or scope write holds that queue. Receipt lookup reuses an in-memory index of archived reset generations keyed by file identity (device, inode, size, mtime); the bound session is always read again. Closing the page or stream does not cancel Engine work.

Abort has no required body and waits for cancellation/cleanup, without undoing completed effects. The detail-view retryable flag is not the retry endpoint's complete permission rule. Delivery/recovery metadata belongs to [Agent](AGENT.md#admission-and-recovery).

## Relations, scope and sessions

### Related Issues

Relations are edited with the Issue (PATCH relatedIssueKeys); there is no separate relation endpoint. Reject self, duplicates, missing keys and excess count. An unchanged set involves no related Issue: the edit reserves only the Issue itself. A change also follows the relation rules: the Issue must be unresolved, additions need a ready/stopped workspace with a prepared runtime view (removals do not), and the edit reserves the old and new related Issues as well. The relation rows, runtime invalidation and the metadata commit in one transaction; the edit's version check covers concurrent relation changes. Owners: [edit-command.ts](../../src/issues/edit-command.ts), [relations.ts](../../src/issues/relations.ts).

### Versions

A version is a main Issue: creation with `versionName` (workMode `production_analysis`, while creating a version still requires the developer role (`developer_role_required`); `parseVersionName` in [contracts.ts](../../src/domain/contracts.ts): letters, digits, `.`, `_`, `-`, starting with a letter or digit, at most 64, no `..`, no trailing `.` or `.lock`). Its children are created with `parentIssueKey` (dev work modes only) and optional `dependencyIssueKeys`. Refusals: `invalid_version_name`, `version_name_exists`, `version_requires_production_analysis`, `invalid_version_input` (both fields), `version_child_requires_development`, `version_parent_unavailable` (missing, not a version or complete). A child may be created as soon as its version exists, in any service with a development deployment; a version's services are its main Issue's entry service and its children's services. Creating a main Issue starts no Agent round (a version number is not a task); a child starts one like any other Issue. Membership never changes afterwards (trigger `version_membership_immutable`).

Summaries carry `versionName`, `parentId` (the main Issue's key), sorted `dependsOn` keys, `contentRevision` and `approval` (`null` unless a child; `pending`, `approved`, or `stale` when the content changed after approval), all inside the revision digest. Detail `relatedIssues` lists references only; dependencies and children reach the Web through the summary list.

Dependencies (`dependencyIssueKeys` on creation and PATCH) name other children of the same parent (`dependency_not_sibling`), never form a cycle (`dependency_cycle`) and never repeat a related key (`dependency_also_related`); together with references they share the related-Issue limit. They are hints: nothing waits on them. Unlike added references they need no prepared runtime view, so never-run children can be ordered; the edit still reserves the old and new related Issues.

POST .../approval `{contentRevision}` requires product or developer (`version_approval_role_required`, 403) and one conditional update: the child must be unresolved (`version_approval_not_allowed`) and still at that content revision (`issue_content_changed`). Approving again is accepted. The content revision advances with title, description and attachment changes (not assignee, CC or priority), which makes an approval stale. Owner: [version.ts](../../src/issues/version.ts).

POST .../version-merge `{contentRevision}` requires a developer (`developer_role_required`, 403), takes the child's reservation (`issue_already_running`) and reauthorizes; then [version.ts](../../src/issues/version.ts), which owns the approval rule, requires a child (`version_merge_not_allowed`), that content revision (`issue_content_changed`) and an approval of it (`version_merge_requires_approval`). A pending two-parent merge in a child worktree refuses it (`workspace_git_merge_in_progress`). The push uses only the child's credential owner's personal SSH key and Git identity (`user_git_ssh_credentials_required`, `issue_developer_owner_required`, `issue_credential_owner_inactive`, 409; a failed fetch is 502 `personal_git_fetch_failed`), never the actor's, the Operator's or a shared one. For every repository whose branch moved past its baseline it fetches dev-<version> into the shared mirror and builds one squash commit in the child's private store: on the fetched branch through `git merge-tree`, or, where origin has no such branch, on the child's own production baseline so the push creates it. A repository whose recorded baseline is dev-<version> while origin no longer has it refuses the request (`version_branch_missing`); the branch is never recreated from production. A merge of a child that was merged before takes the previously merged tip as its base, so only later commits apply. Any conflict refuses the whole request with 409 `{error:"version_merge_conflict", repositories}` before anything is pushed. Each repository is then pushed without force (a branch that moved meanwhile refuses it) and the mirror's tracking ref is compare-and-swapped to the new commit. The 200 response lists `{repository, result, error?}` per repository: `merged`, `already_merged` (a commit on the branch already names this tip, or the child has merges and its squash would change nothing because it updated from the branch since), `unchanged` (no commits, or no merges and a squash that would change nothing, as after only fast-forwarding to the branch) or `failed` (`version_branch_moved`, `version_push_failed`, `version_mirror_update_failed` after a push that landed). Repeating the same request finishes a partial failure. POST .../version-revert `{}` has the same guards except approval and builds one commit per repository applying the inverse of each unreverted merge of the child, newest first (`reverted`, `unchanged` when there is nothing to revert or the inverse changes nothing, `failed`). A commit whose tree equals its parent's is never pushed.

The squash subject is `feat|fix(<service keys>): <title> [<key>]` (`revert(...)` for a revert) and the trailers record `Issue-Pilot-Issue`, then `Issue-Pilot-Source: <tip>` or one `Issue-Pilot-Reverts: <commit>` per reverted merge. Merge state has no table: GET detail on a main or child Issue includes `version` from the mirror's copy of dev-<version> and the children's private branch tips, local only. `children` maps every child to `merged` (every repository with commits holds its current tip, or its tip adds no non-merge commit beyond the version branch and the tip of its newest merge, as after updating from the branch), `outdated` (some of its work is merged, newer commits or repositories are not), `unchanged` (no repository has a commit of its own yet, including a child not prepared yet or one that only fast-forwarded to the branch: nothing to merge, and not merged for dependency hints) or `unmerged`; `branches` gives each repository the children use with whether the branch exists and its unreverted merges; a child also gets `merge` (next subject, the owner whose key pushes, and per repository its baseline, its commits since it that the version branch does not already hold, state and whether the merge creates the branch). A branch tip that cannot be read only leaves that child's comparison to its merges. These display reads run only read-only Git in each child's private store, so they validate its path, configuration and hooks but skip the full walk for links that writes keep ([issue-git.ts](../../src/workspace/issue-git.ts)), and read up to four children at a time. A merge or revert that pushed anything advances every version member's detail revision. GET /api/version-merges gives the tree the same `children` states for every unresolved version; concurrent requests share computations, with at most one running and one waiting, and a request arriving during a computation gets the waiting one, which starts after it. Summaries stay SQL-only. Tests: [version-merges.test.ts](../../tests/http/version-merges.test.ts).

Completing a version is PATCH .../status `{status:"resolved"}` on the main Issue, accepted from `open` as well as `pending` because the main Issue may never have run a round; it is refused while a child is unresolved (`version_has_unresolved_children`); reopening a child under a completed version is refused (`version_parent_resolved`); deleting a main Issue with children is refused (`version_has_children`); scope transitions on main and child Issues are refused (`version_issue_scope_fixed`). Tests: [issue-versions.test.ts](../../tests/http/issue-versions.test.ts).

### Scope transitions

POST .../scope-transition/plan takes target serviceKey/workMode. Planning is read-only, not a guarantee that later credential/worktree/activity checks pass.

Apply sends the same target with expectedIssueUpdatedAt and expectedPlanHash. scope_transition_plan_stale requires renewed confirmation, not merely replacing the hash. Allowed transitions are described in [Usage](../USAGE.md#范围解决与重开); owner: [scope-transition.ts](../../src/workspace/scope-transition.ts).

### Independent session reset

GET sessions, select the current sessionId, then an active developer POSTs reset-session with expectedSessionId. Success returns a new sessionId, status=open, no automatic run, with the old JSONL retained.

Require idle/unresolved state. Reusing an old ID conflicts; do not reread a new ID and automatically reset again after an uncertain response. Reset is not root, Git or JSONL repair.

### Permanent deletion

Admin deletion requires no activity/inbound relations and valid clean registered roots/worktrees. No force option. DB commit and file finalization can partially succeed; after 500/disconnection follow [Storage](STORAGE.md#deletion-and-cross-medium-failure), not blind retries.

## Source APIs

Prefix: /api/issues/:key/source/. First GET repositories for name/url/branch/baseCommit/access; baseCommit is the recorded preparation commit (the prod/test snapshot, or a development Issue's base). Later operations use the returned repository name and dedicated headers, not arbitrary host paths.

| Request | Inputs / concurrency |
| --- | --- |
| GET .../tree | Repository required, Path optional; returns path/entries/truncated |
| GET .../file | Repository/Path; returns content/size/sha256 |
| PUT .../file | Same plus previously read Sha256, text/plain full content |
| POST .../file, .../directory | Dedicated creation, not simulated with PUT |
| DELETE .../path, POST .../rename | Dedicated transactions and cleanup |
| GET .../history | nextCursor; subsequent Revision/Offset headers |
| GET .../diff, .../diff-file | Uncommitted changes: HEAD against the working tree (staged or not) plus untracked files; diff-file returns head/working-tree sides |
| GET .../issue-diff, .../issue-diff-file | The Issue's cumulative change: the base commit against the working tree including untracked files, or against the released commit of a development snapshot; files carry additions/deletions (null for binary files or past the read budget). The base is the recorded commitBefore, except for a version child whose store holds `refs/remotes/origin/dev-<version>` (written by its sync from the version branch) and whose commitBefore is an ancestor of that ref's merge base with the tip: then it is that merge base and `versionBranch` names the branch (otherwise null), so siblings' merged work is not shown ([issueComparisonBase](../../src/workspace/issue-git.ts)). Prod/test snapshots and a base the local store lacks return 409 source_issue_base_unavailable; nothing is fetched |
| POST .../discard, .../commit | Current writable dev repository; earlier access=write is not permanent permission. commit stages every change (refusing embedded repositories) and commits it in one reservation; partial staging belongs to the Agent's workspace tool |

Headers include X-Issue-Pilot-Repository, X-Issue-Pilot-Path and X-Issue-Pilot-Sha256. Encode Source-specific values with encodeURIComponent; identity/Content-Type follow their own contracts. Reads require an active current user and reauthorize after the shared-checkout wait. Mutations require the developer role before and after the reservation, refuse a resolved Issue with 403 source_read_only, and retain repository/Git checks. The Issue reservation refuses while its Agent runs (409 issue_already_running); the code browser keeps drafts and disables writes meanwhile instead of sending them. A test/prod repository stays read via the repository owner, not this route.

Hash conflict is source_file_changed; read-only is source_read_only. Finalization failure may leave a complete target: reread before retrying. Owners: [source-browser-routes.ts](../../src/http/source-browser-routes.ts), [source-contracts.ts](../../src/workspace/source-contracts.ts).

## Service capability configuration

GET /api/config returns each deployment's database target identity (field `dbhub`) (type, host, port, username, database) with passwordConfigured, which is all the service editor needs; it never returns the password. A target keeps its stored password when that identity is unchanged and password is omitted (empty string); a changed identity needs the password again. GET /api/services/:key/configuration-description (developer) renders the description with deployment-owned MCP Authorization but never database target passwords, native DMS Authorization or SLS keys. Ordinary configuration GET projects all credentials out.

## Personal credentials

| Route | Access and behavior |
| --- | --- |
| GET /api/me/credentials | Active current user; status only: model selection without key, gitSshConfigured, DMS/SLS configured flags and the DMS URL, and `revision`. Never a secret |
| PUT /api/me/credentials | `{expectedRevision, model?, git?, production?}`; at least one group; an omitted group keeps its stored values. Every save advances the one personal revision. `git` requires the developer role; the other groups are open to every role |

`invalid_credential_update` (unknown mode or fields) is 400 and a stale personal revision is `configuration_changed` (409); a refused PUT writes nothing. Rules: [Configuration](CONFIGURATION.md#secret-mutation-and-projection). Owner: [user-routes.ts](../../src/http/user-routes.ts).

## DingTalk import

GET /api/dingtalk/source reports preferences/connection configuration, not remote connectivity.

POST /api/dingtalk/import requires url/serviceKey/workMode/priority; assigneeSubject/startAgent are optional. HTTP starts only for explicit true. The page defaults assignee to current user and explicitly starts. MCP defaults priority p2, no start, omitted assignee=current caller. Duplicate imports do not reassign/restart.

The response includes created/existing status and issueKey. A successful import with connectionCleanup: "failed" means the Issue result is committed or confirmed but MCP connection closure failed; inspect connection diagnostics without retrying creation solely for cleanup. If closure and import both fail, the server retains both causes and returns dingtalk_connection_close_failed. Source deduplication/manual matching rules are in [Configuration](CONFIGURATION.md#service-mcp-and-dingtalk).

Each import shares its start-time timeout signal, with client disconnect cancellation. Cancellation is not an immediate bound on all queues/cleanup. Ordinary timeout is 408; staging/stream cleanup failure remains a 500, not ordinary cancellation. Read existing Issues after uncertain outcomes.

## MCP connections

配置 → 能力 edits personal and deployment rows (配置 → 端点 is the inbound /mcp page); global rows have no Web editor. Scopes and their Agent use are in [Configuration](CONFIGURATION.md#mcp-connections). Generated DBHub rows are deployment-bound and refuse PATCH/DELETE with mcp_managed_by_service (409).

| Route | Access and behavior |
| --- | --- |
| GET /api/mcp-services | Global and deployment rows (never personal ones), without secrets: id, name, public URL (query removed), transport, enabled, credentialConfigured, deploymentId, `service` (`{serviceKey, serviceName, environmentKey}` or null) |
| GET /api/mcp-services/:id/configuration | Admin; private `mcpServers` entry including Authorization header or stdio command/args/env |
| POST /api/mcp-services | `{name, transport, url, enabled, credentialUpdate, serviceKey?, environmentKey?}` → 201 projection. With serviceKey and environmentKey (developer) the row binds to that deployment and must be remote (`mcp_stdio_not_allowed`; unknown deployment `service_deployment_not_found`); without them it is a global row (admin; streamable_http, sse or stdio). HTTP transports need an https URL without user info or fragment; stdio uses `url: ""` |
| POST /api/mcp-services/import | Admin; standard `{"mcpServers": {...}}` (`type` http/streamable_http/sse or `command` for stdio; only an Authorization header) inserted atomically as global rows, never executed → 201 projections |
| PATCH /api/mcp-services/:id | Admin for global rows, developer for deployment rows; same body as POST (the scope never changes), or one `mcpServers` entry; unchanged input is a no-op |
| DELETE /api/mcp-services/:id | Same access as PATCH; 204 |
| POST /api/mcp-services/:id/test | Developer for remote deployment rows, admin for global or stdio rows; connects, lists tools and closes → `{tools: [{name, readOnly}]}`; failures return stable `mcp_*` codes (502) |
| GET /api/me/mcp-services | Active current user; their own personal rows, same projection, ordered by name |
| POST /api/me/mcp-services | Active current user; `{name, transport: "streamable_http"\|"sse", url, enabled, credentialUpdate}` → 201; stdio is `mcp_stdio_not_allowed`. Names are unique per owner (`mcp_name_conflict`). Since the server itself connects, the URL may not name localhost or a loopback, link-local, multicast or cloud-metadata literal, including IPv4 inside IPv6 transition forms (`invalid_mcp_url`; the sandbox's automatic-grant rule `isHostControlTarget` in [issue-sandbox.ts](../../src/agent/issue-sandbox.ts)); private networks stay allowed |
| GET /api/me/mcp-services/:id/configuration | The owner only; the stored configuration as `{mcpServers: {name: {url, type?, headers?.Authorization, enabled?}}}`, for editing in the Web. Other users get `mcp_service_not_found` and never see the credential; list projections still omit it |
| PATCH / DELETE /api/me/mcp-services/:id | The owner only, with the same URL rule; another user's row is 404 |
| POST /api/me/mcp-services/:id/test | The owner only; as the deployment test |

credentialUpdate is `{mode: "replace", values: {authorization}}` or `{mode: "replace", values: {stdio: {command, args?, env?, cwd?}}}`, `{mode: "preserve"}` (same transport and URL, else mcp_credentials_target_changed) or `{mode: "clear"}`; an enabled stdio row needs a launch configuration. Writes stay inside the configuration scope queue and never reserve or close Issue sessions; each Issue's next round reads them ([session freshness](CONFIGURATION.md#session-freshness)). A duplicate name returns mcp_name_conflict. Stdio stderr is drained and counted, never retained or published. Operator logs identify the connection and byte count, not child output or launch parameters. Owners: [mcp-routes.ts](../../src/http/mcp-routes.ts), [mcp.ts](../../src/configuration/mcp.ts), [client.ts](../../src/mcp/client.ts).

## Async execution, SSE and paging

GET .../agent-stream sends durable/current replay, then snapshot_ready, then live events/heartbeat. Ordinary frames have id/data; named frames have event. A live `issue_user` frame uses the same admission entry ID as its replay, even when the snapshot overlaps the admission flush. Snapshot always includes agent model, footer, runState, issueStatus and issueRevision. Start buffering live events at the same synchronous boundary as transcript, current replay and runState capture. A reset observed while preparing the initial response invalidates that replay before headers.

Shutdown ends admitted streams. A request still preparing when shutdown starts cannot start a stream and receives 503 agent_stream_closing if still connected and otherwise valid.

Reconnect is full replay, not Last-Event-ID continuation. Deduplicate durable entry/event IDs and replace totals with snapshots. Preserve backpressure and queue budgets; slow clients disconnect on overflow. http.sseQueuedBytes bounds frames waiting behind the head frame (the next one to write); the head frame itself is exempt, so a single frame larger than the budget (for example pasted images up to agentImage.requestBytes) waits instead of disconnecting every viewer. Invalid frames invalidate the client connection; generation checks reject late old-stream events.

[compression.ts](../../src/http/compression.ts) owns response encoding with node:zlib only. Complete JSON and text/plain bodies of at least 32 KiB (for example GET /api/issues and saved query results) are sent with Brotli (quality 5), else gzip, as Accept-Encoding allows (q-values and `*` honoured, q=0 refuses) and carry `Vary: Accept-Encoding`; smaller bodies, downloads (Content-Disposition), streams and static assets are not compressed. Both SSE streams open through `openEventStream`, which sends `Vary: Accept-Encoding` and, when gzip is accepted, flushes every write with Z_SYNC_FLUSH so no frame waits for later output. The ordered writer keeps its order, backpressure and http.sseQueuedBytes budget over the uncompressed frames; the encoder only adds its own bounded input buffer before signalling backpressure, as a socket buffer does. Each gzip stream holds a deflate context (about 256 KiB) for its lifetime.

A backpressured replay resumes on either drain or completion of the blocked write. ServerResponse can finish writing without emitting drain; waiting only for that event can strand replay before snapshot_ready and before heartbeats start. Late callbacks from earlier frames must not release a newer blocked write, and close/error must release replay waits.

Tool text is bounded before HTTP serialization by web.agentToolOutputCharacters, retaining head/tail and displayTruncated; the Web does not bound again. The agent stream and history pages also drop fields the Web never reads and send saved query evidence as its reference ([Agent](AGENT.md#conversation-and-cost-projection)). Do not modify originals or treat this as a bound on images, metadata or total transcript size. Owners: [agent-routes.ts](../../src/http/agent-routes.ts), [sse.ts](../../src/http/sse.ts), [event-display.ts](../../src/agent/event-display.ts).

The stream carries only event types the Web conversation reads ([Agent](AGENT.md#conversation-and-cost-projection)); the others are dropped before projection and never count toward the buffer. Events arriving during replay are projected before entering the display buffer. Its UTF-8 byte budget counts the projected event, including all remaining images/metadata, and retains each queued size for draining. The oldest buffered event is exempt, as at the writer head. Raw events remain unchanged for other observers. Projection failure closes the subscription and reports the error, as does queue overflow.

GET /api/events is the application stream for open Web pages; like GET /api/issues it carries no per-identity data and checks no current user. Each connection starts with one `snapshot` frame `{ issues }` holding every summary, serialized and ordered like GET /api/issues, then `issues` frames with `{ changed, removed }` (complete summaries whose revision changed, and keys that disappeared), `workspace_stats` when a statistics sample or maintenance pass starts or ends (readers re-read GET /api/workspaces/stats), and heartbeats. The Web lists Issues only from this stream: every reconnect starts from a new snapshot. [application-events.ts](../../src/http/application-events.ts) compares summaries instead of having each writer announce its rows: a non-GET request finishing, an Agent run-state/status/session-reset/prompt-start event, the end of a `workspace` tool call and a statistics notification each request one coalesced comparison, which re-reads all summaries in one statement and sends only changed revisions. A connecting page first triggers a comparison that sends pending changes to the pages already connected; that same read becomes its snapshot and the baseline for later comparisons, and the page is registered before anything awaits, so no change can fall between snapshot and changes. Nothing is compared while no page is connected. Frames use the same ordered writer and http.sseQueuedBytes budget as the conversation stream; an overflowing client is disconnected and resynchronizes on reconnect. Shutdown ends open streams.

| Reader | Paging |
| --- | --- |
| HTTP GET Issues | No server paging |
| HTTP sessions/:sessionId | Zero-based offset, 50 events/page, events/nextOffset |
| MCP lists/conversation | Zero-based offset, default 30/max 100, total/offset/items/nextOffset |
| Source history | Dedicated cursor, not caller-incremented offset |

History offsets count visible events on the selected branch, not raw JSONL entries. History validates the complete bound file, then projects only through the first visible event beyond the requested page. SSE and inbound MCP still take complete snapshots. Pages are not stable cross-mutation cursors. Incomplete sessions fail SSE before headers with agent_session_file_incomplete; no Agent startup or automatic file repair.

## Inbound Issue MCP

/mcp supports stateless Streamable HTTP POST only; GET/DELETE return 405. It uses HTTP-selected identity. The Web endpoint configuration page generates the client entry (`mcpServers.issue-pilot`, `type: http`, with the `X-Issue-Pilot-Subject` header) for Pi, Cursor, Claude Code, VS Code and Codex.

Tools: services_list, users_list, issues_search, issue_get, issue_create, issue_message, issue_conversation, dingtalk_import, attachment_read, work_files, work_file_read. Discover users/services first. Success JSON is in content[].text; HTTP 200 can still carry isError=true.

- Base64 has no data prefix. Root default: at most 20 attachments, 20 MiB each and decoded aggregate.
- Raw JSON request budget is 32 MiB, enforced before parsing; tool-level budget failures can be isError. Do not split/repeat creation on failure.
- Text defaults to 200 lines/page, max 1000; whole-file read budget 64 MiB and response budget 1 MiB. Non-inline responses do not authorize arbitrary host paths.
- issues_search filters sorted summaries by key/title/service/environment/status, not description full text.
- issue_message accepts an optional messageId (same 1–128 character rule) forwarded as X-Issue-Pilot-Message-Id. Retrying with the same ID and text acknowledges the admitted message without re-running it; without an ID every call is a new message.
- Managed files are list-only; attachments retain original validation and work files retain storage authorization.

Owner: [server.ts](../../src/mcp/server.ts). Tests: [application-mcp.test.ts](../../tests/http/application-mcp.test.ts), [application-mcp-create.test.ts](../../tests/http/application-mcp-create.test.ts).

## Errors and retry

Ordinary errors usually return {"error":"stable_code"}; framework routing errors are exceptions. After file/SSE headers, failure may terminate the connection instead of returning JSON. Owners throw `DomainError(code, category)` and the [HTTP boundary](../../src/http/api.ts) maps the category once (bad_request 400, forbidden 403, not_found 404, conflict 409, payload_too_large 413, timeout 408, rate_limited 429, unavailable 503, internal 500, upstream 502); routes do not keep code-to-status catalogs or infer status from message text, and route refusals use the same class and categories. Request parsing shared by routes and configuration owners lives in [domain/input.ts](../../src/domain/input.ts). SQLite constraint failures are translated once by [constraints.ts](../../src/db/constraints.ts) from the driver's structured constraint code: UNIQUE/primary key → `conflict`, foreign key → `resource_in_use`, and the schema triggers `issue_deployment_required`, `deployment_is_used_by_issues` and `issue_resolution_state_invalid` → their own code, all 409; other trigger codes stay internal, and query parameters are never read. `OperationError` outcomes and operational failure codes found anywhere in the chain take precedence over a nested constraint. A route that names a fallback code for unexpected failures (for example `user_credentials_save_failed`) passes classified failures through unchanged. The [DMS](../../src/capabilities/dms.ts) and [MCP client](../../src/mcp/client.ts) owners throw their stable `dms_*`/`mcp_*` failures as `upstream` (502) `DomainError`s whose message is the code, so tool results keep the same text; the DMS scope test and MCP connection test log the code and publish any other failure as `dms_scope_resolve_failed`/`mcp_connection_failed` 502. Lifecycle and scope-transition refusals are conflict `DomainError`s that keep the owner failure as cause; they republish only stable codes, never `OperationError` outcomes, [operational failure codes](../../src/domain/errors.ts) or unpublishable messages. Issue summaries, detail and SSE snapshots carry the same opaque change token (`revision` on HTTP projections, `issueRevision` on SSE). Its fixed-length digest (the first 16 hex digits of a SHA-256) covers Issue, Workspace, Agent and joined display facts without including the source text. Clients compare tokens for equality; no route accepts it as a write precondition, which is what editVersion, resetVersion and the content revision are for.

| Condition | Required handling |
| --- | --- |
| 400 input/identity | Correct request, no automatic repeat |
| 403 role/admin | Do not switch identities to bypass |
| 404 missing resource | Verify canonical key and actual resource |
| 409 activity/revision/hash/plan conflict | Reread and confirm changes |
| 413/415 | Respect channel-specific size/type limits |
| 500 missing/invalid root or session | Preserve state, inspect; do not recreate |
| Rollback/finalize/post-commit failure | Do not assume complete rollback or safe retry |

After ordinary creation commits, failure to confirm enqueue or read the summary returns HTTP 500 with `{error, outcome:"committed", issueKey}`. `issue_created_enqueue_unconfirmed` does not mean the Agent definitely did or did not start. `issue_created_summary_unavailable` means the response projection failed. Open the returned key; never repeat creation to repair its receipt. Inbound MCP preserves these receipts as JSON text in an error result. Ordinary creation has no generic client idempotency key; Agent messages use the scoped admission IDs above. Lost responses do not prove no effect. Read Issues/conversations/files first. DingTalk source deduplication does not generalize to other mutations.

Configuration revisions, source hashes and Git CAS protect different facts. Do not apply one retry/locking rule everywhere. Fixture tests do not prove comprehensive real-model/external-service safety.

Mutation owners report known commit boundaries as { error, outcome }, where outcome is committed, not_committed or unknown. These structured operation failures take precedence over nested SQLite conflicts; causes remain diagnostic-only. Absence of outcome does not prove no side effect. A committed cleanup failure calls for rereading the result, not repeating the mutation.
