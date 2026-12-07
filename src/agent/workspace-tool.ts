import { eq } from "drizzle-orm";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, obj, oneOf, opt, str, union, unknown as unknownSchema, type Static } from "@earendil-works/pi-schema";
import type { Database } from "../db/client.ts";
import { loadMcpConnections, serviceMcpConnections } from "../configuration/service-mcp.ts";
import { publicMcpUrl } from "../configuration/mcp.ts";
import { deploymentContext } from "../configuration/service-context.ts";
import { issues, issueRepositories, issueWorkspaces, repositories as repositoryCatalog } from "../db/schema.ts";
import { capabilityTextResult, structuredJsonResult } from "../capabilities/contracts.ts";
import { canModifyIssueCode, configuredCapabilities, isDevelopmentEnvironment, isSshRepositoryUrl, versionBranchName, type EnvironmentKind } from "../domain/contracts.ts";
import { issueCommandEnvironment, issueLocalCommands } from "./native-tools.ts";
import { objectToolParameters } from "./tool-schema.ts";
import { currentIssueScope, issueServiceIds, listEnvironmentServices, loadServiceRepositorySet, proposedServiceIds, setServiceIncluded, type ServiceScopeChange } from "../workspace/issue-services.ts";
import { loadDeploymentRepositories } from "../workspace/deployment.ts";
import path from "node:path";
import { issueRepositoryWorkspaceNames, repositoryStorePath, type SharedCheckoutLease } from "../workspace/git.ts";
import type { IssueProjectManager, PreparedIssueProject } from "../workspace/project.ts";
import type { PersonalGitEnvironment } from "../workspace/git-credentials.ts";
import { resolveRecordedRepository } from "../workspace/runtime.ts";
import { syncBoundBranch } from "./branch-sync.ts";
import { readIssueBranchCommit, readIssueMergeHead } from "../workspace/issue-git.ts";
import { classifyRepositoryState } from "../workspace/state.ts";
import { executeLocalCommand } from "../process.ts";
import { assertNoEmbeddedRepository, trustedGitArgs } from "../workspace/git-command.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { domainError } from "../domain/errors.ts";
import { prepareIssueCommand } from "./issue-sandbox.ts";

type Issue = typeof issues.$inferSelect;
const inputShapes = {
  list: obj({ operation: lit("list") }),
  describe: obj({ operation: lit("describe"), service: str(), environment: str() }),
  change: obj({ operation: oneOf(["include", "remove"]), service: str() }),
  index: obj({ operation: oneOf(["stage", "unstage"]), repository: str(), paths: arr(str(), { minItems: 1, maxItems: issuePilotConfig.limits.sourceBrowser.changeFiles }) }),
  commit: obj({ operation: lit("commit"), repository: str(), message: str({ minLength: 1, maxLength: 4000 }) }),
  push: obj({ operation: lit("push"), repository: str() }),
  // A version child may update from its version branch instead of the branch's own name on origin.
  sync: obj({ operation: lit("sync"), repository: str(), source: opt(lit("version")) }),
  merge: obj({ operation: lit("merge"), repository: str(), localTip: str({ pattern: "^[a-f0-9]{40}$" }), remoteTip: str({ pattern: "^[a-f0-9]{40}$" }), source: opt(lit("version")) }),
};
type WorkspaceInput = Static<(typeof inputShapes)[keyof typeof inputShapes]>;
type GitInput = Extract<WorkspaceInput, { repository: string }>;
type WorkspaceToolOptions = {
  stateRoot: string;
  runtimeRoot: string;
  personalGit?: PersonalGitEnvironment;
  commitEnvironment: Record<string, string>;
  networkDomains: readonly string[];
  checkoutLease?: SharedCheckoutLease;
  onScopeChanged?: (readRoots?: string[]) => void;
};

async function updateBoundBranch(database: Database, issue: Issue, input: GitInput, options: WorkspaceToolOptions, signal?: AbortSignal) {
  const rows = await database.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue.id));
  if (classifyRepositoryState(rows) !== "development_workspace") throw new Error("workspace_git_read_only");
  const names = issueRepositoryWorkspaceNames(rows);
  const repository = rows.find((row) => names.get(row.url) === input.repository);
  if (!repository) throw new Error("workspace_repository_not_found");
  const { root, store } = await resolveRecordedRepository(options.stateRoot, issue.key, repository, input.repository, "development_workspace");
  if (!store || !repository.workingBranch) throw new Error("workspace_git_read_only");
  const branch = repository.workingBranch;
  const synchronizing = input.operation === "sync" || input.operation === "merge";
  const remoteBranch = "source" in input && input.source === "version" ? await versionBranchOf(database, issue) : branch;
  if (synchronizing) {
    const deadline = AbortSignal.timeout(issuePilotConfig.limits.process.gitOperationMs);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  const git = async (args: string[], network = false, allowExitOne = false) => {
    signal?.throwIfAborted();
    if (network && (!options.personalGit?.env.GIT_SSH_COMMAND || !isSshRepositoryUrl(repository.url))) throw new Error("personal_git_ssh_credentials_required");
    const prepared = await prepareIssueCommand(
      {
        writeRoot: options.runtimeRoot,
        stateRoot: options.stateRoot,
        writableGitStore: store,
        readRoots: [path.join(repositoryStorePath(options.stateRoot, repository.url), "objects"), ...(network ? (options.personalGit?.readRoots ?? []) : [])],
        networkDomains: options.networkDomains,
      },
      ["git", ...trustedGitArgs(["-C", root, "--literal-pathspecs", "-c", "maintenance.auto=false", "-c", "commit.gpgSign=false", ...args])],
      root,
    );
    let failure: unknown;
    try {
      const result = await executeLocalCommand(prepared.argv[0]!, prepared.argv.slice(1), {
        cwd: root,
        ...(signal ? { signal } : {}),
        timeout: issuePilotConfig.limits.process.gitOperationMs,
        maxOutputBytes: issuePilotConfig.limits.process.gitOutputBytes,
        strictStdoutUtf8: synchronizing,
        environment: issueCommandEnvironment({
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          ...(network ? options.personalGit?.env : options.commitEnvironment),
        }),
      });
      signal?.throwIfAborted();
      if (result.killed) throw new Error("workspace_git_operation_timeout");
      if (result.code !== 0 && !(allowExitOne && result.code === 1)) throw new Error(`workspace_git_${input.operation}_failed: ${result.stderr.trim() || result.stdout.trim() || result.code}`);
      if (input.operation === "stage") await assertNoEmbeddedRepository(root);
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await prepared.cleanup();
      } catch (error) {
        // oxlint-disable-next-line no-unsafe-finally -- preserve the command error when cleanup also fails.
        throw new AggregateError(failure === undefined ? [error] : [failure, error], "workspace_git_cleanup_failed");
      }
    }
  };
  // Historical worktrees can be browsed without an origin. Network operations cannot use a missing,
  // ambiguous or rebound origin, and must never guess a replacement from the deployment catalog.
  if (synchronizing || input.operation === "push") {
    if ((await git(["remote", "get-url", "--all", "origin"])).stdout !== `${repository.url}\n`) throw new Error("workspace_git_configuration_invalid");
  }
  const details = { operation: input.operation, repository: input.repository, branch, ...(remoteBranch !== branch ? { remoteBranch } : {}) };
  if (input.operation === "sync" || input.operation === "merge") {
    const result = await syncBoundBranch(input, { stateRoot: options.stateRoot, root, store, branch, remoteBranch, url: repository.url }, git, signal!);
    return structuredJsonResult(capabilityTextResult(JSON.stringify({ ...details, ...result }), { operation: input.operation }));
  }
  await readIssueBranchCommit(store, branch);
  let args: string[];
  if ("paths" in input) {
    if (input.paths.some((value) => !value || value.includes("\0") || path.isAbsolute(value))) throw new Error("invalid_workspace_git_path");
    args = input.operation === "stage" ? ["add", "-A", "--", ...input.paths] : ["reset", "-q", "HEAD", "--", ...input.paths];
  } else if ("message" in input) {
    const message = input.message.trim();
    if (!message || message.includes("\0")) throw domainError("invalid_source_commit_message");
    // Staging refuses new gitlinks; a commit must not depend on that earlier admission.
    await assertNoEmbeddedRepository(root);
    args = ["commit", "-m", message];
  } else {
    if (await readIssueMergeHead(store, root)) throw new Error("workspace_git_merge_in_progress");
    const ref = `refs/heads/${repository.workingBranch}`;
    args = ["push", "--no-follow-tags", "--recurse-submodules=no", "--", "origin", `${ref}:${ref}`];
  }
  await git(args, input.operation === "push");
  return structuredJsonResult(capabilityTextResult(JSON.stringify(details), { operation: input.operation }));
}

/** The version branch a child updates from; membership is immutable, so this read cannot go stale within the call. */
async function versionBranchOf(database: Database, issue: Issue): Promise<string> {
  const [parent] = issue.parentIssueId ? await database.select({ versionName: issues.versionName }).from(issues).where(eq(issues.id, issue.parentIssueId)).limit(1) : [];
  if (!parent?.versionName) throw new Error("workspace_git_not_version_child");
  return versionBranchName(parent.versionName);
}

// Development preparation creates/removes real worktrees using the persisted membership.
// On failure undo only this operation's membership change, never an existing include.
async function prepareDevelopmentScope(database: Database, issue: Issue, scope: ServiceScopeChange, prepare: () => Promise<PreparedIssueProject>, signal?: AbortSignal) {
  const included = scope.operation === "include";
  const changed = scope.before.includes(scope.serviceId) !== included;
  loadServiceRepositorySet(database, proposedServiceIds(scope), issue.environmentId);
  const recordMembership = (present: boolean) =>
    database.transaction((tx) => {
      if (changed) setServiceIncluded(tx, issue.id, scope.serviceId, present);
      tx.update(issueWorkspaces).set({ runtimeReady: false, releasedAt: null, updatedAt: new Date() }).where(eq(issueWorkspaces.issueId, issue.id)).run();
    });
  await recordMembership(included);
  try {
    const project = await prepare();
    signal?.throwIfAborted();
    await database.update(issueWorkspaces).set({ runtimeReady: project.runtimeReady, releasedAt: null, updatedAt: new Date() }).where(eq(issueWorkspaces.issueId, issue.id));
    return project;
  } catch (error) {
    try {
      await recordMembership(!included);
    } catch (revertError) {
      throw new AggregateError([error, revertError], "workspace_scope_revert_failed");
    }
    throw error;
  }
}

export async function createWorkspaceTool(database: Database, issue: Issue, environmentKind: EnvironmentKind, projects: IssueProjectManager, options: WorkspaceToolOptions) {
  const { runtimeRoot, personalGit, onScopeChanged } = options;
  const available = listEnvironmentServices(database, issue.environmentId);
  // Development environments carry no investigation capability configuration of their own.
  const investigationCapabilities = (row: (typeof available)[number]) => configuredCapabilities(isDevelopmentEnvironment(row.environment.kind) ? {} : row.deployment.config);
  const keys = available.filter((row) => row.environment.id === issue.environmentId).map((row) => row.service.key);
  const schema = objectToolParameters(
    structuredClone(
      union([
        inputShapes.list,
        ...available.map((row) => obj({ operation: lit("describe"), service: lit(row.service.key), environment: lit(row.environment.key) })),
        obj({ operation: oneOf(["include", "remove"]), service: oneOf(keys) }),
        ...(canModifyIssueCode(environmentKind) ? [inputShapes.index, inputShapes.commit, inputShapes.push, inputShapes.sync, inputShapes.merge] : []),
      ]),
    ),
  );
  const validateInput = compile(structuredClone(schema));
  return defineTool({
    name: "workspace",
    label: "Cross-service workspace",
    description:
      "List code services and investigation sources; describe an explicit source environment before service_query. include/remove manage repositories in this Issue's code environment. In development, stage/unstage take repository-relative paths, commit saves staged changes, and push sends only the bound branch to origin under the same name. On a sync request, sync fetches only that same-name branch (or, with source version, a version child's version branch dev-<version>), fast-forwards a clean worktree or reports both tips and unique commits. On explicit merge authorization, merge takes those localTip/remoteTip hashes (and the same source) and prepares a two-parent merge without committing. Resolve reported conflicts, stage named files and review before an authorized commit/push. Select the repository by its workspace directory name. Do not use bash to change Git metadata. No branch creation, switching, or target-branch publication.",
    parameters: schema,
    outputSchema: unknownSchema(),
    execute: async (_id, raw, signal) => {
      if (!validateInput.check(raw)) throw new Error("invalid_workspace_input");
      // Dynamic selector tuples lose static variants; derive the union from their shared shapes.
      const input = raw as WorkspaceInput;
      if (input.operation === "list") {
        const included = issueServiceIds(database, issue);
        const names = new Map((await database.select().from(repositoryCatalog)).map((row) => [row.url, row.name]));
        // Load deployments concurrently; they are independent reads and a serial loop made the tool O(services) round trips.
        const services = await Promise.all(
          available.map(async (row) => {
            const deployment = loadDeploymentRepositories(database, { serviceId: row.service.id, environmentId: row.environment.id });
            return {
              key: row.service.key,
              name: row.service.name,
              environment: row.environment.key,
              entry: row.service.id === issue.serviceId && row.environment.id === issue.environmentId,
              included: row.environment.id === issue.environmentId && included.includes(row.service.id),
              configuredCapabilities: investigationCapabilities(row),
              repositories: deployment.repositories.map(({ repository, baseBranch }) => ({ name: names.get(repository.url), baseBranch })),
            };
          }),
        );
        return structuredJsonResult(capabilityTextResult(JSON.stringify({ environment: environmentKind, services }), { operation: "list" }));
      }
      if (input.operation === "describe") {
        const target = available.find((row) => row.service.key === input.service && row.environment.key === input.environment);
        if (!target) throw new Error("service_not_available_in_environment");
        const mcpRows = loadMcpConnections(database).map(({ id, name, url, transport, enabled, deploymentId }) => ({ id, name, url, transport, enabled, deploymentId }));
        const mcp = serviceMcpConnections(mcpRows, [target.deployment.id]);
        const definition = loadDeploymentRepositories(database, { serviceId: target.service.id, environmentId: target.environment.id });
        const names = new Map((await database.select().from(repositoryCatalog)).map((row) => [row.url, row.name]));
        const repositories = definition.repositories.map((row) => ({ name: names.get(row.repository.url) ?? row.repository.alias, url: row.repository.url, branch: row.baseBranch }));
        const context = deploymentContext(target.environment, target.deployment.config, mcp);
        return structuredJsonResult(
          capabilityTextResult(
            JSON.stringify({
              service: target.service.key,
              name: target.service.name,
              environment: target.environment.key,
              repositories,
              description: [target.service.description, context].filter(Boolean).join("\n\n"),
              capabilities: investigationCapabilities(target),
              mcp: mcp.filter((row) => row.enabled).map((row) => ({ ...row, url: publicMcpUrl(row.url) })),
            }),
            { operation: "describe" },
          ),
        );
      }
      return issueLocalCommands.run(runtimeRoot, async () => {
        signal?.throwIfAborted();
        const current = currentIssueScope(database, issue);
        if ("repository" in input) return updateBoundBranch(database, current, input, options, signal);
        const target = available.find((row) => row.service.key === input.service && row.environment.id === issue.environmentId);
        if (!target) throw new Error("service_not_available_in_environment");
        if (input.operation === "remove" && target.service.id === issue.serviceId) throw new Error("entry_service_cannot_be_removed");
        const included = issueServiceIds(database, issue);
        const [workspace] = await database.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, issue.id)).limit(1);
        const include = input.operation === "include";
        if (include !== included.includes(target.service.id) || (include && !workspace?.runtimeReady)) {
          const scope = { before: included, serviceId: target.service.id, operation: input.operation };
          const development = canModifyIssueCode(environmentKind);
          const prepare = () =>
            development
              ? prepareDevelopmentScope(database, current, scope, () => projects.prepare(current, environmentKind, personalGit?.env), signal)
              : projects.prepare(current, environmentKind, personalGit?.env, signal, scope);
          let readRoots: string[] | undefined;
          try {
            const project = await (options.checkoutLease ? options.checkoutLease.run(prepare) : prepare());
            readRoots = project.readRoots;
          } finally {
            onScopeChanged?.(readRoots);
          }
        }
        const rows = await database.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue.id));
        const names = issueRepositoryWorkspaceNames(rows);
        return structuredJsonResult(
          capabilityTextResult(
            JSON.stringify({
              service: target.service.key,
              operation: input.operation,
              repositories: rows.map((row) => ({
                name: names.get(row.url),
                branch: row.workingBranch ?? row.baseBranch,
                baseCommit: row.commitBefore,
                path: row.localPath ?? path.join(runtimeRoot, names.get(row.url)!),
                writable: canModifyIssueCode(environmentKind),
              })),
            }),
            { operation: input.operation },
          ),
        );
      });
    },
  });
}
