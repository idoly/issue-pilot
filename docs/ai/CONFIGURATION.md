# Configuration, Identity and Credentials

AI reference. [Index](README.md) · [Human configuration guide](../CONFIGURATION.md)

## Configuration layers

| Source | Authority | Application boundary |
| --- | --- | --- |
| [issue-pilot.config.ts](../../issue-pilot.config.ts) | State, listeners, time zone, bootstrap, hard budgets, parameter defaults | API restart; rebuild Web for values it imports |
| SQLite | Users, repositories, services/deployments, MCP, credentials, model selection, preferences, parameter overrides | Owning API transactions, revisions and hot-update rules; Agent sessions pick up changes at each Issue's next round ([session freshness](#session-freshness)) |
| Runtime user's Pi directory | Model definitions, settings, instructions, skills, prompts, extensions | Session preparation; not a promise to refresh existing sessions |

[config.ts](../../src/config.ts) resolves state.directory from the source root and databaseFile from state root, independent of shell cwd. The current path is data/issues.db. There is no state/database environment override, business .env or user/service YAML projection. Never fill missing DB values from historical private files.

bootstrapUser inserts only into an empty user table; changing it does not rename existing users. Bootstrap synchronizes default environment names. SQLite remains authoritative; deployment model overrides and retired YAML import/export must not return.

Service, repository and user edits, personal credentials, shared DMS/SLS credential updates and the shared model group (PUT /api/config/agent; GET /api/config returns agent.revision) require a nonnegative safe-integer expectedRevision from their current read projection. Missing or invalid revisions return invalid_configuration_revision (400); stale revisions return configuration_changed (409), before writes. Creation does not require a revision. Keep drafts on conflict and reread before merging; never omit the revision or pair an old draft with a newer revision to force a save. Owner: [domain/input.ts](../../src/domain/input.ts).

## Operator model catalog

Pi getAgentDir() defaults to ~/.pi/agent. SDK PI_CODING_AGENT_DIR changes resources, not application state. Verify the actual process user, HOME and permissions; another shell's configuration is not equivalent.

For providers beyond XHGJ, merge real providers, baseUrl, api, model IDs and capabilities into the user's models.json.providers; the locked SDK's docs/models-configuration.md owns the full format. Do not overwrite unrelated definitions. Omitted pricing is not a cost guarantee.

This offline check does not call a model or mutate the business DB; its private temporary runtime is closed:

```bash
node --input-type=module <<'NODE'
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { PiAgentModelCatalog } from './src/agent/model-runtime.ts';
const catalog = new PiAgentModelCatalog();
try {
  console.log('Pi directory:', getAgentDir());
  const models = await catalog.list();
  if (!models.length) throw new Error('global_agent_model_unavailable');
  console.log(models.map(({ provider, id }) => ({ provider, id })));
} finally {
  await catalog.close();
}
NODE
```

[model-runtime.ts](../../src/agent/model-runtime.ts) lists Operator providers in provider/id order, then the team `xhgj` chats in [root configuration](../../issue-pilot.config.ts) order. An existing `xhgj` provider with a different or unspecified base URL retains its Operator definition. Startup and settings work offline without host authentication. [Empty-DB initialization](../../src/configuration/agent.ts) chooses the first candidate, prefers medium thinking or its first supported level, and enables Codemode. Existing selections stay unchanged.

[XHGJ](../../src/agent/xhgj.ts) uses a fixed team URL. When creating a keyed runtime, read `GET /v1/models` with the selected literal SQLite key, a 3-second deadline, cancellation, no redirects and a 2 MiB response limit. Cache successful grants in process for 15 minutes by key digest. A failed refresh stops startup of that session. Never try another identity or model. The private team runtime ignores Operator model files and credentials.

Merge endpoint types by ID. Intersect the team list with granted IDs and Pi definitions, keeping Pi's input, context, thinking and pricing metadata. Chat uses the native Pi API for the source provider and requires a compatible endpoint when types are present. Team Responses requests omit unsupported `prompt_cache_options` and `prompt_cache_retention`, including during compaction. Pi still controls cache keys. Before binding extensions, drop queued registrations for the team provider so a global extension cannot replace the selected grants and protocol settings at load time. No inference probe runs. See [Codemode](AGENT.md#mcp-and-codemode) for auxiliary models and [XHGJ tests](../../tests/agent/xhgj.test.ts) for protocol and isolation coverage.

## Identity and permissions

[access.ts](../../src/configuration/access.ts) treats X-Issue-Pilot-Subject as a selector, not authentication. Selectable mode assumes mutually trusted users. For untrusted access a gateway must authenticate, overwrite incoming identity and prevent bypass. Some catalog/detail GETs have no identity check; there is no per-Issue ACL. Root http.identity only controls whether the Web offers the account switcher; see [HTTP identity](HTTP.md#identity-and-access).

Without an explicit subject, select the first active user by createdAt/subject and pin it to the request. Reload authorization after relevant waits; deactivation never switches identity. developer and isAdmin are independent checks.

User mutations protect required active users, developers, administrators and at least one active developer with management access. UI visibility is not authorization. Owner: [user-routes.ts](../../src/http/user-routes.ts); regression: [mutation-identity.test.ts](../../tests/http/mutation-identity.test.ts).

## Credential owner and selection

Owner = assignee, else reporter, and must be active. Selection belongs to [user-credentials.ts](../../src/configuration/user-credentials.ts) and [credentials.ts](../../src/configuration/credentials.ts). Failed credentials never switch identity.

| Group | Selection/failure rule |
| --- | --- |
| Model | Any role's complete personal provider/model/thinking/Codemode/key replaces the shared group; otherwise shared. Missing/failed selected keys fail without fallback |
| Git | Developer's own SSH identity only; no Operator, ssh-agent, another user or shared fallback |
| DMS | Complete personal URL/Authorization in prod/test, else shared; incomplete personal group fails |
| SLS | Complete personal AK ID/Secret in prod/test, else shared; incomplete personal group fails |
| Personal MCP | The owner's own enabled [MCP connections](#mcp-connections) in every environment kind; no shared group or fallback. None: no personal tools and no error |

[user-credentials.ts](../../src/configuration/user-credentials.ts) owns completeness once. DMS and SLS resolve independently into one result per configured capability: a failed group disables only that capability, and the tool boundary reports its error when that capability is selected. Model selection and its key resolve together, so a caller cannot pair a personal selection with the shared key or the reverse.

Development evidence queries explicitly select prod/test. Credentials do not create targets; an MCP connection's own server and credential bound what it reaches ([Agent](AGENT.md#remote-mcp-authority)). Shared model/runtime settings are global; deployments have no model override. Personal models replace selection and key, not the global runtime.

Operator auth.json/models.json keys and headers do not reach application model requests. Request runtimes isolate the SQLite-selected key and disable host credential fallback. [PiSessionRuntime](../../src/agent/pi-session.ts) requires that key for every session and builds each runtime through its keyed-runtime factory; there is no unkeyed Operator runtime path, and tests inject a fake factory rather than bypass the key. The shared Operator runtime only lists the model catalog. Initialization/close failures retain cleanup ownership. Verify with [model-runtime.test.ts](../../tests/agent/model-runtime.test.ts).

Personal SSH uses -F /dev/null, IdentityAgent=none and BatchMode; SSH config aliases, ProxyJump and interactive passphrases are not used. Put non-default ports in the repository URL, e.g. ssh://git@git.example.test:2222/team/repo.git. The host user verifies known_hosts in advance; saving credentials is not a connectivity test. Owner: [git-credentials.ts](../../src/workspace/git-credentials.ts).

## Secret mutation and projection

- Configuration GET responses return the stored credential values (DMS URL/Authorization, SLS keys, database passwords, model API keys, personal and shared groups) for internal operator use, and the Web editors show them. Service descriptions and model/prompt context still omit native capability credentials and database passwords; developer-only selected descriptions/MCP editors keep their documented fields only.
- Connection secrets never enter prompts, tool input, argv, diagnostics or ordinary logs. Explicitly requested authorized business tokens from DMS/SLS may be returned with source/time; they do not expand query scope.
- Unchanged UI secrets are retained by omitting fields/requests. API empty strings do not mean retain, except for database targets: an omitted or empty password keeps the stored value while type/host/port/database/username are unchanged, and a changed identity requires the password again. Clearing is explicit; replacement requires a complete group. Changed DMS URL requires Authorization again; changed model provider cannot retain another provider's key. Configuration GET returns database targets' stored password plus passwordConfigured; the configuration description omits their passwords.
- MCP list projections return the stored Authorization and full URL alongside credentialConfigured. Keeping a stored credential requires the same URL and transport (`mcp_credentials_target_changed`).
- Shared models live in global_agent_configuration (its own revision covers model, runtime and key), personal models in user_credentials, shared DMS/SLS in application_settings with separate revisions, not deployments. Migration 0082 removed the retired per-provider `model_api_keys` column after an offline export; only `model_credentials` selects a personal group.
- Credential, model, user, service, repository, capability and MCP connection writes neither reserve Issues nor close sessions, and are not refused while Issues run; see [session freshness](#session-freshness). Optimistic revisions and transaction-wide connection name/ID checks still apply. Parameter updates use a different path and must not become a global session rebuild.

Owners: [user-routes.ts](../../src/http/user-routes.ts), [configuration-routes.ts](../../src/http/configuration-routes.ts), [read.ts](../../src/configuration/read.ts).

## Session freshness

Rounds are logically stateless: a live Agent session is only a cache of one round's preparation, validated by the reader. [round-inputs.ts](../../src/agent/round-inputs.ts) reads everything a round takes from SQLite in one snapshot and hashes it into a key, which the engine stores on the session it starts. Before an idle session serves another round the engine reloads the inputs; a different key, or inputs that no longer load, stops that session and prepares a fresh round like the non-reusable path. A turn-boundary input pull applies the same check and takes nothing from a session that no longer matches. Writers therefore need not know which sessions read what they change.

The key covers the Issue's own scope (entry service, environment, work mode, reporter/assignee) and included services; the credential owner's role, activity and identity and the revision of their personal model/SSH/DMS/SLS groups and their enabled personal MCP connections; the shared model/runtime/key revision and the shared DMS and SLS revisions; enabled capability switches; every service deployment the Issue can see (the service revision advances with metadata, deployments, capability and database targets and repository bindings, including catalog URL cascades; an unchanged save advances it too, costing those sessions one re-preparation) and the service MCP connections in its scope (each connection by id, target, enabled state, update time and a digest of its credential); and, for each related Issue, its scope, resolution, release marker and recorded repository rows. Secret-bearing groups enter only by revision. Application parameters, Pi resources, the Issue's status, its own repository rows, workspace and session binding are excluded: rounds write the latter themselves, and lifecycle operations that change them keep reserving the Issue and closing its session.

A running round retains its original inputs; a credential, model or configuration change does not wait for or interrupt it, but stops further input pulls. Git additionally rechecks active developer identity and credential revision on personal SSH acquisition and immediately before push. Its session is stopped when the round ends. An idle session whose inputs changed is stopped by its Issue's next round or after `sessionIdleMs` without work, whichever comes first, and keeps its prepared resources (keyed model runtime, temporary personal SSH material, service MCP processes) until then. The idle stop runs in the Issue's session queue and skips a session that any admission, round, abort or reservation has taken up since the timer was armed; the next round reopens the bound session file; model and remote tool changes take effect at the next round, not retroactively. Deactivating or demoting a credential owner is not refused either: the next round of each Issue they own fails with issue_credential_owner_inactive or issue_developer_owner_required, never switching identity.

Owners: [round-inputs.ts](../../src/agent/round-inputs.ts), [engine.ts](../../src/agent/engine.ts). Regression: [session-reuse.test.ts](../../tests/agent/session-reuse.test.ts), [running-input.test.ts](../../tests/agent/running-input.test.ts).

## MCP connections

One table, `mcp_services`, holds every configured MCP connection; its scope is structural ([service-mcp.ts](../../src/configuration/service-mcp.ts)):

| Scope | Columns | Who manages | Agent use |
| --- | --- | --- | --- |
| Deployment | `deployment_id` | Developers, remote HTTPS only | Issues whose entry or included services own the deployment |
| Personal | `owner_subject` | The owner, remote HTTPS only | Every Issue whose active credential owner is the owner, in any environment |
| Global | neither | Administrators, including stdio | Never; application imports such as DingTalk only |

Migration 0087 adds triggers that refuse (`mcp_scope_invalid`) a row with both `deployment_id` and `owner_subject`, or a stdio row with either, from every writer; rows written earlier keep their scope. Names are unique per owner (`ifnull(owner_subject, '')`, migration 0086), so deployment and global rows share one namespace and each user has their own. A session names each server by a short slug of its configured name and describes it as personal or by its service and environment. Writes are round inputs, never reservations: a running round keeps its connections and each Issue's next round sees the change. Migration 0086 moved every complete personal Dgate group into an enabled personal row named `dgate` and dropped the retired Dgate switch and columns. Regression: [personal-mcp.test.ts](../../tests/http/personal-mcp.test.ts), [personal-mcp-migration.test.ts](../../tests/db/personal-mcp-migration.test.ts), [mcp-scope-guard-migration.test.ts](../../tests/db/mcp-scope-guard-migration.test.ts).

## Runtime parameters

GET /api/config/parameters returns revision, overrides, values, defaults and bounds. Admin GET with ?include=issueSearch and admin PUT also return the projected issueSearch configuration. Admin PUT takes { expectedRevision, overrides, issueSearch? }. Overrides is a complete snapshot: omitted fields use root defaults; {} clears all overrides. Do not submit a one-field patch as the whole snapshot. An included issueSearch update uses its [own revision and credential rules](HTTP.md#issue-vector-search); both updates commit in one SQLite transaction. A stale revision yields configuration_changed. Unchanged parameter overrides do not reset runtime budgets or the maintenance timer.

Root defaults below are not the installation's effective values:

| Parameter | Default | Effect |
| --- | --- | --- |
| maxConcurrentIssues | 4 | New execution slots; lowering does not cancel existing work. Rounds may start JVM or Node builds, so raise it only with measured host memory headroom |
| modelResponseIdleMs | 300 seconds | Continuous assistant inactivity outside tools and context compaction |
| modelCompactionTimeoutMs | 180 seconds | Total time for one context compaction, including split summaries and retries; captured at compaction start, even on a reused session |
| sessionIdleMs | 10 minutes | Idle time after which a kept session is stopped with its stdio MCP processes, keyed model runtime and personal SSH material; read when the session becomes idle |
| workspaceRetentionMs | 7 days | From resolvedAt, followed by safety checks |
| workspaceHighWaterBytes / workspaceTargetBytes | 20 / 16 GiB | Issue-root capacity trigger, excluding shared Git; not a disk quota |
| workspaceMaintenanceIntervalMs | 60 minutes | Delay from listen or from the end of the last pass; zero disables automatic passes. Each pass measures every Issue root one at a time (root `workspace.taskConcurrency`), so a pass costs tens of seconds of disk work |
| capabilityConnectionMs | 10 seconds | Future SLS CLI connect timeout, rounded up to seconds, and database connect timeout |
| mcpExecutionMs | 120 seconds | Each new MCP tool/resource request |
| dmsExecutionMs / databaseExecutionMs / slsExecutionMs | 120 / 120 / 30 seconds | New native queries; databaseExecutionMs is also set as the server-side statement limit |
| dingtalkAttachmentHosts | Root host list | Subsequent imports |
| networkMode / networkAllowedDomains | open / root list | New proxy connections; existing connections remain |

[parameters.ts](../../src/configuration/parameters.ts) validates bounds: concurrency 1–64, retention one hour–365 days, nonzero maintenance at least one minute, nonzero high water greater than target, lists at most 100 with no duplicates. API units are integer milliseconds/bytes; display conversion must not round unchanged fields.

Persist first, then replace the process snapshot. Update the Engine limit, workspace policy or sandbox allowlist only when its effective values change. The sandbox reads network mode from the snapshot on each decision. An unrelated edit does not invalidate workspace measurements. Do not reserve every Issue, close every session or replay in-flight requests; parameters are not round inputs. MCP budgets use the [SDK getter patch](../../patches/README.md#service-mcp-request-budgets). Ports, state, time zone and hard budgets are not hot parameters. Regression: [application-parameters.test.ts](../../tests/http/application-parameters.test.ts).

## Issue network access

open allows outbound operations supported by the existing proxy; it does not distinguish remote reads from writes. allowlist uses the parameter base list plus global Agent runtime additions. Entries may include ports; no port matches any port. Bare * is rejected. Switching mode retains the list.

Each new request/CONNECT reads current policy; existing tunnels are not terminated. Explicit SRT allow/deny rules precede automatic open grants. Automatic grants exclude non-explicit local, loopback, link-local and cloud metadata targets; application-port restrictions remain. DNS, NAT and upstream proxies independently affect routing. Public EIP hairpin and provider metadata reachability are deployment properties, not guarantees of the host address filter; restrict egress at the network boundary when required.

This setting does not provision a browser, site login or general UDP/ICMP capability, and never relaxes filesystem isolation. Owner: [issue-sandbox.ts](../../src/agent/issue-sandbox.ts). Failed hot synchronization retries on later sandbox acquisition, not by replaying business operations.

## Services and query targets

The repository catalog owns URL, name and independent group. Services bind repositories; prod/test deployments own baselines and targets. Dev baselines derive from the same service's prod deployment. Recorded Issue paths/branches remain historical and cannot be guessed from changed configuration. While an unresolved development Issue records a working branch for a URL, changing that catalog URL or dropping it from a service in the Issue's scope returns 409 repository_has_development_bindings, checked while planning and again inside the transaction that commits the change; otherwise the next round would drop the recorded checkout from the selected set. A development round records a new working branch only while its repository is still bound, in its own transaction: if such a write committed while the round prepared, the round discards the new worktree and fails with issue_repository_configuration_changed (409), and a retry prepares from the new binding. Resolved Issues do not block: their rows stay history, and reopening one after such a move is refused with issue_repository_binding_changed (see [Storage](STORAGE.md)).

Service writes require an explicit deployments array; omission is not clearing. When editing an existing service, the Web submits only existing and explicitly added deployments, not placeholders for missing environments. Each deployment input is closed to `environmentKey`, `capabilities`, `repositoryBranches`, `dbhub` and the capability sections; any other field (model overrides, MCP bindings, retired capability keys) is refused with invalid_service_deployment. Keep drafts on revision conflict. Repository URL cascades advance service revisions; group-only edits do not rebind Issues. Owner: [service-deployments.ts](../../src/configuration/service-deployments.ts).

- DMS records instanceAlias/schema intent; the server resolves actual instances/databaseId using the selected credentials, not client-supplied host/ID guesses.
- SLS records region/project/logstores or multiple targets. A configured * still requires a concrete logstore at call time; there is no custom target name.
- Actual deployment targets determine native availability. Do not hard-code environment exclusions. Retired NACOS/DB/Redis/MQ/ES settings and historical MCP bindings were removed by migration 0082 after an offline export; they never execute or project. Deployment writes do not carry them forward.
- Database targets (`dbhub` key, the historical name kept to avoid a data migration) list MySQL, MariaDB or PostgreSQL databases with their own account; each database name appears once per deployment, because the Agent selects a target by name. Hosts that are loopback, link-local or cloud metadata addresses are refused on write and again before connecting, since the application connects from the host itself. They are not MCP connections and have no capability switch: removing a deployment's targets removes the capability. DBHub's generated stdio connections and its package were removed; migration 0075 history stays as written.

Querying ([database.ts](../../src/capabilities/database.ts)): service_query `database` checks the statement with validateReadOnlySql, takes one of four process-wide slots, connects with `capabilityConnectionMs`, sets the session read-only (`SET SESSION TRANSACTION READ ONLY`; PostgreSQL `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`) and a server-side statement limit from `databaseExecutionMs` (MySQL `max_execution_time`, MariaDB `max_statement_time`, PostgreSQL `statement_timeout`), and streams rows. Inline rows stop at the inline result budget with database_result_too_large_use_export; an export streams CSV or JSON into an Issue work file up to `limits.capability.database.exportBytes` and replaces an existing file only on success. Dates, times and large numbers keep the server's text; binary becomes `\x`-prefixed hex. Driver failures become stable codes; SQL errors return the server's SQLSTATE and message. Deadline or cancellation closes the socket; the server-side limit bounds the statement it leaves. A read-only account remains the boundary. Parsing: [database-targets.ts](../../src/configuration/database-targets.ts); regression: [database.test.ts](../../tests/capabilities/database.test.ts), [database-targets.test.ts](../../tests/http/database-targets.test.ts).

The service catalog is not the Issue checkout set. New Issues can start without code or an SSH key. A developer needs personal SSH only when acquiring remote code, refreshing an analysis snapshot, synchronizing or pushing. Reusing a bound development branch needs no remote access. Development deployments require SSH URLs for all linked repositories. Service writes and catalog URL updates enforce this together; analysis-only services may retain HTTPS. Developer credential owners still use only personal SSH identity in every environment, so opening an HTTPS analysis repository as a developer remains an explicit runtime refusal, never an identity fallback.

## TicketOps import

[TicketOps](../../src/configuration/ticketops.ts) uses the active importing caller's personal SQLite group for every role. Verify the HTTPS site and literal token via `GET /api/users/current` before saving and again before reading. Reject fallback identities, redirects and incomplete groups. The site determines every API destination. Recheck the caller, mode and selected group after remote waits before publication. The token stays out of Agent round inputs. There is no shared group or remote write.

[Record reading](../../src/issues/ticketops.ts) only projects report fields, the canonical detail link and report attachments. Download ticket files by ticket number and object key, Bug evidence by numeric evidence ID. Treat external-only references as missing originals. [Import routes](../../src/http/import-routes.ts) share source binding, scoped manual matching, creation and attachment staging with DingTalk. Manual TicketOps matches use exact title, external number or the combined Issue title. Multiple matches fail with `ticketops_manual_match_ambiguous` (409).

## Service MCP and DingTalk

Service MCP tools come only from remote rows developers bind to a deployment. Global rows (Streamable HTTP, SSE or stdio) serve DingTalk import ([HTTP routes](HTTP.md#mcp-connections)); personal rows are described in [MCP connections](#mcp-connections). Connections require deployment ownership, allowed environment and Issue entry/included service scope. Ownership is structural: enabled deployment-bound rows are service tools whatever their name, and global rows without deployment_id or owner are never Agent tools. DingTalk import selects only an enabled global row named by the preference (default `dingtalk`); a preference naming a deployment-bound row yields dingtalk_mcp_not_configured. Owners: [service-mcp.ts](../../src/configuration/service-mcp.ts), [import-routes.ts](../../src/http/import-routes.ts). Pi owns discovery, connections and shutdown.

Global connection management, private reads, stdio tests and testing are admin-only; developers manage and test remote deployment rows. Discovery and close must both succeed for a successful test. Read-only hints are descriptive, not authorization; preserve budgets, cancellation and input/result checks.

DingTalk preferences hold only source and field mappings; personal values override shared values, not gateway credentials. The optional reporterNote mapping defaults only to a unique column named 提单人备注; nonempty text is appended under that heading to the description of a newly created Issue and counts toward the import description limit. Import deduplicates exact source records first. A valid new record may match a manual same-title or external-number Issue only in the requested service and work mode environment. Multiple matching manual Issues return dingtalk_manual_match_ambiguous (409) without choosing one. An invalid service/work mode target cannot succeed through manual matching.

Only files from the exact `query_records` row may be downloaded. Compare the mapped attachment cell, even when empty, with `query_stats` groups by resource ID, name and size. DingTalk can group several files under one filename and show a single representative. Accept such a group only when that representative matches, the group identifier equals the filename and the row contains exactly the reported number of same-name files with distinct resource IDs. Keep each file. Filter by the mapped number or title. For a key other than an auto number, first verify a unique match to the requested record ID. Group data may contain private paths and identifiers. Never use those as download URLs or expose them in warnings. Unavailable, ambiguous or inconsistent evidence yields an unverified warning. Cancellation still stops the import.

Attachments require allowed HTTPS hosts, no redirects and no forwarded MCP key. Stream/staging cleanup failures must not become ordinary cancellation. Start defaults and warnings are documented in [Protocols](HTTP.md#dingtalk-import). Owners: [dingtalk.ts](../../src/mcp/dingtalk.ts), [import-routes.ts](../../src/http/import-routes.ts), [import-attachments.ts](../../src/http/import-attachments.ts).

## Pi resources

Use the runtime user's Pi resources, not application-private skills/extensions or Issue-local extensions. Resource inspection discovers without executing extensions. Operator extensions cannot override protected application tools.

Pi settings are the baseline; SQLite runtime.settings overrides only domain/contracts.ts allowlisted fields, with omission restoring baseline. Network additions belong to global runtime. See [Agent](AGENT.md) for session lifecycle and execution boundaries.
