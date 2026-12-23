import { eq } from "drizzle-orm";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, obj, oneOf, opt, str, union, unknown as unknownSchema, type Static } from "@earendil-works/pi-schema";
import type { Database } from "../db/client.ts";
import { loadMcpConnections, serviceMcpConnections } from "../configuration/service-mcp.ts";
import { publicMcpUrl } from "../configuration/mcp.ts";
import { deploymentContext } from "../configuration/service-context.ts";
import { type issues, issueRepositories, repositories as repositoryCatalog } from "../db/schema.ts";
import { capabilityTextResult, structuredJsonResult } from "../capabilities/contracts.ts";
import { canModifyIssueCode, configuredCapabilities, isDevelopmentEnvironment, isSshRepositoryUrl, type EnvironmentKind, type QueryCapability } from "../domain/contracts.ts";
import { issueCommandEnvironment, issueLocalCommands } from "./native-tools.ts";
import { objectToolParameters } from "./tool-schema.ts";
import { currentIssueScope, issueServiceIds, planServiceChange, selectedRepositoryUrls } from "../workspace/issue-services.ts";
import { loadDeploymentRepositories } from "../workspace/deployment.ts";
import path from "node:path";
import { issueRepositoryWorkspaceNames, repositoryStorePath } from "../workspace/git.ts";
import type { RoundInputs } from "./round-inputs.ts";
import type { IssueProjectManager } from "../workspace/project.ts";
import type { ResolvePersonalGit } from "../workspace/git-credentials.ts";
import { resolveRecordedRepository } from "../workspace/runtime.ts";
import { pushBoundBranch, syncBoundBranch } from "./branch-sync.ts";
import { readIssueBranchCommit, readIssueMergeHead } from "../workspace/issue-git.ts";
import { classifyRepositoryState } from "../workspace/state.ts";
import { executeLocalCommand } from "../process.ts";
import { assertNoEmbeddedRepository, trustedGitArgs } from "../workspace/git-command.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { domainError } from "../domain/errors.ts";
import { prepareIssueCommand } from "./issue-sandbox.ts";

type Issue = typeof issues.$inferSelect;
const remoteBranch = opt(str({ minLength: 1 }));
const includeFields = { operation: lit("include"), repositories: opt(arr(str({ minLength: 1, maxLength: 100 }), { minItems: 1 })) };
const inputShapes = {
  list: obj({ operation: lit("list") }),
  describe: obj({ operation: lit("describe"), service: str(), environment: str() }),
  include: obj({ ...includeFields, service: str() }),
  remove: obj({ operation: lit("remove"), service: str() }),
  index: obj({ operation: oneOf(["stage", "unstage"]), repository: str(), paths: arr(str(), { minItems: 1, maxItems: issuePilotConfig.limits.sourceBrowser.changeFiles }) }),
  commit: obj({ operation: lit("commit"), repository: str(), message: str({ minLength: 1, maxLength: 4000 }) }),
  push: obj({ operation: lit("push"), repository: str(), remoteBranch }),
  sync: obj({ operation: oneOf(["compare", "sync"]), repository: str(), remoteBranch }),
  merge: obj({ operation: lit("merge"), repository: str(), remoteBranch, localTip: str({ pattern: "^[a-f0-9]{40}$" }), remoteTip: str({ pattern: "^[a-f0-9]{40}$" }) }),
};
type WorkspaceInput = Static<(typeof inputShapes)[keyof typeof inputShapes]>;
type GitInput = Extract<WorkspaceInput, { repository: string }>;
type WorkspaceToolOptions = {
  environmentServices: RoundInputs["environmentServices"];
  stateRoot: string;
  runtimeRoot: string;
  personalGit?: ResolvePersonalGit;
  beforeMutation?: () => Promise<void>;
  authorizePush?: () => void;
  commitEnvironment: Record<string, string>;
  networkDomains: readonly string[];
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
  const synchronizing = input.operation === "compare" || input.operation === "sync" || input.operation === "merge";
  if (synchronizing) {
    const deadline = AbortSignal.timeout(issuePilotConfig.limits.process.gitOperationMs);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  const git = async (args: string[], network = false, allowExitOne = false) => {
    signal?.throwIfAborted();
    const identity = network && isSshRepositoryUrl(repository.url) ? await options.personalGit?.([repository.url]) : undefined;
    if (network && !identity?.env.GIT_SSH_COMMAND) throw new Error("personal_git_ssh_credentials_required");
    const prepared = await prepareIssueCommand(
      {
        writeRoot: options.runtimeRoot,
        stateRoot: options.stateRoot,
        writableGitStore: store,
        readRoots: [path.join(repositoryStorePath(options.stateRoot, repository.url), "objects"), ...(identity?.readRoots ?? [])],
        networkDomains: options.networkDomains,
      },
      ["git", ...trustedGitArgs(["-C", root, "--literal-pathspecs", "-c", "maintenance.auto=false", "-c", "commit.gpgSign=false", ...args])],
      root,
    );
    let failure: unknown;
    try {
      signal?.throwIfAborted();
      if (network && input.operation === "push") {
        if (!options.authorizePush) throw new Error("workspace_git_push_owner_required");
        options.authorizePush();
      }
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
          ...(identity?.env ?? options.commitEnvironment),
        }),
      });
      signal?.throwIfAborted();
      if (result.killed) throw new Error("workspace_git_operation_timeout");
      if (result.code !== 0 && !(allowExitOne && result.code === 1))
        throw Object.assign(new Error(`workspace_git_${input.operation}_failed: ${result.stderr.trim() || result.stdout.trim() || result.code}`), { code: result.code });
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
  const details = { operation: input.operation, repository: input.repository, branch, ...("remoteBranch" in input ? { remoteBranch: input.remoteBranch } : {}) };
  if (synchronizing) {
    const result = await syncBoundBranch(input, { stateRoot: options.stateRoot, root, store, branch, url: repository.url }, git, signal!);
    return structuredJsonResult(capabilityTextResult(JSON.stringify({ ...details, ...result }), { operation: input.operation }));
  }
  await readIssueBranchCommit(store, branch);
  if ("paths" in input) {
    if (input.paths.some((value) => !value || value.includes("\0") || path.isAbsolute(value))) throw new Error("invalid_workspace_git_path");
    await git(input.operation === "stage" ? ["add", "-A", "--", ...input.paths] : ["reset", "-q", "HEAD", "--", ...input.paths]);
  } else if ("message" in input) {
    const message = input.message.trim();
    if (!message || message.includes("\0")) throw domainError("invalid_source_commit_message");
    // Staging refuses new gitlinks; a commit must not depend on that earlier admission.
    await assertNoEmbeddedRepository(root);
    await git(["commit", "-m", message]);
  } else {
    if (await readIssueMergeHead(store, root)) throw new Error("workspace_git_merge_in_progress");
    await pushBoundBranch(input, branch, git);
  }
  return structuredJsonResult(capabilityTextResult(JSON.stringify(details), { operation: input.operation }));
}

function repositoryNames(database: Database) {
  return new Map(
    database
      .select({ url: repositoryCatalog.url, name: repositoryCatalog.name })
      .from(repositoryCatalog)
      .all()
      .map(({ url, name }) => [url, name]),
  );
}

export function createWorkspaceTool(database: Database, issue: Issue, environmentKind: EnvironmentKind, projects: IssueProjectManager, options: WorkspaceToolOptions) {
  const { runtimeRoot, personalGit, onScopeChanged, environmentServices: available } = options;
  const writable = canModifyIssueCode(environmentKind);
  // Development environments carry no investigation capability configuration of their own.
  const investigationCapabilities = (row: (typeof available)[number]): QueryCapability[] =>
    isDevelopmentEnvironment(row.environment.kind) ? [] : [...configuredCapabilities(row.deployment.config), ...(row.deployment.config.dbhub?.length ? (["database"] as const) : [])];
  const keys = available.filter((row) => row.environment.id === issue.environmentId).map((row) => row.service.key);
  const schema = objectToolParameters(
    structuredClone(
      union([
        inputShapes.list,
        ...available.map((row) => obj({ operation: lit("describe"), service: lit(row.service.key), environment: lit(row.environment.key) })),
        obj({ ...includeFields, service: oneOf(keys) }),
        obj({ operation: lit("remove"), service: oneOf(keys) }),
        ...(writable ? [inputShapes.index, inputShapes.commit, inputShapes.push, inputShapes.sync, inputShapes.merge] : []),
      ]),
    ),
  );
  const validateInput = compile(structuredClone(schema));
  return defineTool({
    name: "workspace",
    label: "Cross-service workspace",
    description:
      'List services and repository aliases, or describe a service in a specific environment for investigation notes. In the Issue environment, include adds service context; pass repositories: ["alias"] to open selected code, including for the entry service. Selections accumulate. remove drops a non-entry service and its unshared repositories.' +
      (writable
        ? " Use the workspace directory name for Git. stage/unstage take relative paths; commit saves staged changes. compare fetches one origin branch and reports both tips and unique commits without changing HEAD, index or files. sync can also fast-forward a clean checkout. merge requires explicit authorization and reviewed localTip/remoteTip for divergent branches; it does not commit. push sends the bound branch. remoteBranch is the optional origin source (push: destination), defaulting to the local name. No branch switching, force push, deletion or Git writes through bash."
        : ""),
    parameters: schema,
    outputSchema: unknownSchema(),
    execute: async (_id, raw, signal) => {
      if (!validateInput.check(raw)) throw new Error("invalid_workspace_input");
      // Dynamic selector tuples lose static variants; derive the union from their shared shapes.
      const input = raw as WorkspaceInput;
      if (input.operation === "list") {
        const included = issueServiceIds(database, issue);
        const selected = selectedRepositoryUrls(database, issue.id);
        const names = repositoryNames(database);
        const services = available.map((row) => {
          const { repositories } = loadDeploymentRepositories(database, { serviceId: row.service.id, environmentId: row.environment.id });
          const inScope = row.environment.id === issue.environmentId && included.includes(row.service.id);
          return {
            key: row.service.key,
            name: row.service.name,
            environment: row.environment.key,
            entry: row.service.id === issue.serviceId && row.environment.id === issue.environmentId,
            included: inScope,
            configuredCapabilities: investigationCapabilities(row),
            repositories: repositories.map(({ repository, baseBranch }) => ({ alias: repository.alias, name: names.get(repository.url), baseBranch, opened: inScope && selected.has(repository.url) })),
          };
        });
        return structuredJsonResult(capabilityTextResult(JSON.stringify({ environment: environmentKind, services }), { operation: "list" }));
      }
      if (input.operation === "describe") {
        const target = available.find((row) => row.service.key === input.service && row.environment.key === input.environment);
        if (!target) throw new Error("service_not_available_in_environment");
        const mcpRows = loadMcpConnections(database).map(({ id, name, url, transport, enabled, deploymentId }) => ({ id, name, url, transport, enabled, deploymentId }));
        const mcp = serviceMcpConnections(mcpRows, [target.deployment.id]);
        const definition = loadDeploymentRepositories(database, { serviceId: target.service.id, environmentId: target.environment.id });
        const names = repositoryNames(database);
        const repositories = definition.repositories.map((row) => ({
          alias: row.repository.alias,
          name: names.get(row.repository.url) ?? row.repository.alias,
          url: row.repository.url,
          branch: row.baseBranch,
        }));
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
        await options.beforeMutation?.();
        signal?.throwIfAborted();
        const current = currentIssueScope(database, issue);
        if ("repository" in input) {
          // Refuse before acquiring credentials. The network boundary checks again after async preparation.
          if (input.operation === "push") options.authorizePush?.();
          return updateBoundBranch(database, current, input, options, signal);
        }
        const target = available.find((row) => row.service.key === input.service && row.environment.id === issue.environmentId);
        if (!target) throw new Error("service_not_available_in_environment");
        const change = planServiceChange(database, current, target.service.id, input);
        if (change) {
          let readRoots: string[] | undefined;
          try {
            const project = await projects.prepare(current, environmentKind, { personalGit, signal, change });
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
                writable,
              })),
            }),
            { operation: input.operation },
          ),
        );
      });
    },
  });
}
