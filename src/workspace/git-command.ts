import { executeLocalCommand, localCommandExecutor, type CommandExecutor } from "../process.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { domainError } from "../domain/errors.ts";
import { OperationError } from "../operation-error.ts";

/**
 * Trusted Git runs outside SRT on model-writable worktrees. Repository-controlled configuration,
 * including the config of an embedded repository Git would recurse into, must never select a program.
 * Command-line configuration outranks repository files and is inherited by any child Git process.
 */
const trustedGitConfiguration = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "diff.ignoreSubmodules=all",
  "-c",
  "submodule.recurse=false",
  "-c",
  "core.hooksPath=/dev/null",
  // Issue stores borrow objects from the shared stores through alternates; automatic GC after a fetch must never delete them.
  "-c",
  "gc.pruneExpire=never",
] as const;

export function trustedGitArgs(args: readonly string[]): string[] {
  return [...trustedGitConfiguration, ...args];
}

/** The operator's global configuration stays available (credential helpers); the system file is never read. */
export function trustedGitEnvironment(environment: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) if (value !== undefined) result[key] = value;
  result.GIT_CONFIG_NOSYSTEM = "1";
  return result;
}

export interface GitRunOptions {
  /** Extra environment, merged over the process environment; trusted Git variables cannot be overridden. */
  environment?: Readonly<Record<string, string | undefined>> | undefined;
  signal?: AbortSignal;
  timeout?: number;
  /** null retains all output; the default bounds it like other local commands. */
  maxOutputBytes?: number | null;
  strictStdoutUtf8?: boolean;
}

/**
 * The one trusted Git runner. Process-group termination ends credential helpers and hooks with Git,
 * abort signals cancel a running command, and non-zero exits reject with the exit status as `code`
 * (callers distinguish e.g. `show-ref --exists` code 2).
 */
export async function runGit(args: readonly string[], options: GitRunOptions = {}): Promise<string> {
  const { gitOperationMs, gitOutputBytes } = issuePilotConfig.limits.process;
  const result = await executeLocalCommand("git", trustedGitArgs(args), {
    timeout: options.timeout ?? gitOperationMs,
    maxOutputBytes: options.maxOutputBytes === undefined ? gitOutputBytes : options.maxOutputBytes,
    environment: trustedGitEnvironment({ ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.environment }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.strictStdoutUtf8 ? { strictStdoutUtf8: true } : {}),
  });
  if (result.killed || result.code !== 0) {
    const error: Error & { code?: number; stderr?: string } = new Error(`git_failed:${args.join(" ")}\n${result.stderr}`);
    error.code = result.code;
    error.stderr = result.stderr;
    throw error;
  }
  return result.stdout;
}

/** Require a receipt for this branch even when the remote has not advanced. */
export async function fetchOriginBranch(source: string, git: (args: string[], network?: boolean) => Promise<string>): Promise<string> {
  const ref = `refs/heads/${source}`,
    tracking = `refs/remotes/origin/${source}`;
  // Fetch follows symbolic destinations, including dangling ones. Never let it
  // move or create a local branch through a redirected tracking ref.
  const target = await git(["symbolic-ref", "--quiet", "--no-recurse", "--", tracking]).catch((error: unknown) => {
    if ((error as { code?: number })?.code === 1) return null; // Direct or absent.
    throw error;
  });
  if (target !== null) throw new Error("workspace_git_remote_ref_invalid");
  // Override the configured wildcard refmap. Only the selected tracking ref may move, including when
  // the server rewound it. A failed fetch never authorizes using its previous value.
  // Even a full fetch source can match a different ref by Git's shorthand rules. Exclude those
  // expansions; a filtered fetch succeeds with no updates, so require a record even if unchanged.
  const fetched = await git(
    [
      "-c",
      "remote.origin.followRemoteHEAD=never",
      "fetch",
      "--atomic",
      "--verbose",
      "--porcelain",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--refmap=",
      "--",
      "origin",
      `+${ref}:${tracking}`,
      `^refs/${ref}`,
      `^refs/tags/${ref}`,
      `^refs/heads/${ref}`,
      `^refs/remotes/${ref}`,
      `^refs/remotes/${ref}/HEAD`,
    ],
    true,
  );
  const remoteTip = (await git(["show-ref", "--verify", "--hash", "--", tracking])).trim();
  if (!/^[a-f0-9]{40}$/.test(remoteTip) || !fetched.endsWith(` ${remoteTip} ${tracking}\n`)) throw new Error("workspace_git_remote_ref_invalid");
  return remoteTip;
}

interface GitIndexOptions {
  executor?: CommandExecutor;
  gitExecutable?: string;
  environment?: Record<string, string>;
  timeout?: number;
  signal?: AbortSignal;
}

/**
 * List index gitlink changes against HEAD. Comparing HEAD with the index never inspects a
 * submodule worktree, and plumbing diff-index ignores the porcelain diff.ignoreSubmodules setting.
 */
export async function indexGitlinkChanges(root: string, options: GitIndexOptions = {}): Promise<Array<{ path: string; added: boolean }>> {
  const executor = options.executor ?? localCommandExecutor;
  let pending = "";
  const changes: Array<{ path: string; added: boolean }> = [];
  let header: { oldMode: string; newMode: string } | null = null;
  const consume = (chunk: string) => {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\0")) >= 0) {
      const field = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (!header) {
        // U is an unresolved index entry: other conflict paths may legitimately be staged one at a time.
        const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} [ADMTU]$/.exec(field);
        if (!match) throw new Error("workspace_git_index_invalid");
        header = { oldMode: match[1]!, newMode: match[2]! };
      } else {
        if (!field) throw new Error("workspace_git_index_invalid");
        if (header.oldMode === "160000" || header.newMode === "160000") changes.push({ path: field, added: header.newMode === "160000" && header.oldMode !== "160000" });
        header = null;
      }
    }
  };
  const result = await executor.execute(
    options.gitExecutable ?? "git",
    trustedGitArgs(["--no-optional-locks", "-C", root, "diff-index", "--cached", "--raw", "-z", "--no-renames", "--ignore-submodules=none", "HEAD", "--"]),
    {
      timeout: options.timeout ?? issuePilotConfig.limits.process.gitOperationMs,
      maxOutputBytes: null,
      // These decoded paths may become reset arguments; replacement decoding could select another index entry.
      strictStdoutUtf8: true,
      environment: trustedGitEnvironment(options.environment),
      onStdout: consume,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (result.stdout) consume(result.stdout);
  if (result.killed || result.code !== 0 || pending || header) throw new Error("workspace_git_index_invalid", { cause: new Error(result.stderr) });
  return changes;
}

/** Refuse new embedded repositories and unstage only their exact paths; recorded submodules remain usable. */
export async function assertNoEmbeddedRepository(root: string, options: GitIndexOptions = {}): Promise<void> {
  const gitlinks = await indexGitlinkChanges(root, options).catch((error: unknown) => {
    throw new Error("workspace_git_index_invalid", { cause: error });
  });
  const added = gitlinks.filter((entry) => entry.added).map((entry) => entry.path);
  if (!added.length) return;
  const refusal = domainError("embedded_repository_not_allowed");
  try {
    const result = await (options.executor ?? localCommandExecutor).execute(
      options.gitExecutable ?? "git",
      trustedGitArgs(["--literal-pathspecs", "-C", root, "reset", "-q", "HEAD", "--", ...added]),
      {
        // Once inspection found an invalid index, settle this bounded cleanup even if the caller cancels.
        timeout: options.timeout ?? issuePilotConfig.limits.process.gitOperationMs,
        maxOutputBytes: issuePilotConfig.limits.process.gitOutputBytes,
        environment: trustedGitEnvironment(options.environment),
      },
    );
    if (result.killed || result.code !== 0) throw new Error("workspace_git_index_reset_failed", { cause: result });
  } catch (cleanup) {
    throw new OperationError("workspace_git_index_cleanup_failed", "unknown", { cause: new AggregateError([refusal, cleanup]) });
  }
  throw refusal;
}
