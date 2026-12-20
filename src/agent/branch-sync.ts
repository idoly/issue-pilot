import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { OperationError } from "../operation-error.ts";
import type { CommandExecutionResult } from "../process.ts";
import { readIssueBranchCommit, readIssueMergeHead } from "../workspace/issue-git.ts";
import { WorktreeManager } from "../workspace/git.ts";

type BoundGit = (args: string[], network?: boolean, allowExitOne?: boolean) => Promise<CommandExecutionResult>;

async function selectedBranch(input: { remoteBranch?: string }, branch: string, git: BoundGit) {
  if (!("remoteBranch" in input)) return branch;
  const name = input.remoteBranch;
  // Git accepts some revision aliases as branch names and can expand @{-n}. Never normalize a selector.
  const pseudoRef = /^(?:@|HEAD|[A-Z_]+_HEAD|AUTO_MERGE|MERGE_AUTOSTASH|BISECT_EXPECTED_REV)$/;
  if (!name || name.includes("\0") || /^(?:[+-]|refs\/)/.test(name) || pseudoRef.test(name)) throw new Error("invalid_workspace_remote_branch");
  if ((await git(["check-ref-format", "--branch", name])).stdout !== `${name}\n`) throw new Error("invalid_workspace_remote_branch");
  return name;
}

export async function pushBoundBranch(input: { remoteBranch?: string }, branch: string, git: BoundGit) {
  const target = await selectedBranch(input, branch, git);
  await git(["push", "--no-follow-tags", "--recurse-submodules=no", "--", "origin", `refs/heads/${branch}:refs/heads/${target}`], true);
}

/** Fixed commands only. The caller holds the Issue command queue throughout; only fetch receives SSH. */
export async function syncBoundBranch(
  input: ({ operation: "compare" | "sync" } | { operation: "merge"; localTip: string; remoteTip: string }) & { remoteBranch?: string },
  repository: { stateRoot: string; root: string; store: string; branch: string; url: string },
  git: BoundGit,
  signal: AbortSignal,
) {
  const { root, store, branch, url } = repository;
  const source = await selectedBranch(input, branch, git);
  const localTip = await readIssueBranchCommit(store, branch);
  const pendingResult = async (mergeHead: string) => {
    const unmerged = (await git(["ls-files", "--unmerged", "-z"])).stdout;
    const paths = [
      ...new Set(
        unmerged
          .split("\0")
          .filter(Boolean)
          .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
      ),
    ];
    return {
      status: paths.length ? "conflicts" : "ready_to_commit",
      localTip,
      mergeHead,
      conflictCount: paths.length,
      conflictPaths: paths.slice(0, issuePilotConfig.limits.sourceBrowser.changeFiles),
    };
  };
  const pending = await readIssueMergeHead(store, root);
  if (input.operation === "merge" && (localTip !== input.localTip || (pending && pending !== input.remoteTip))) throw new Error("workspace_git_sync_tips_changed");
  // Reopening the Issue or repeating the request must not restart a merge or replace its second parent.
  if (pending) return pendingResult(pending);

  const ref = `refs/heads/${source}`,
    tracking = `refs/remotes/origin/${source}`;
  // Override the configured wildcard refmap. Only this private tracking ref may move, including when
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
      `${ref}:${tracking}`,
      `^refs/${ref}`,
      `^refs/tags/${ref}`,
      `^refs/heads/${ref}`,
      `^refs/remotes/${ref}`,
      `^refs/remotes/${ref}/HEAD`,
    ],
    true,
  );
  const remoteTip = (await git(["show-ref", "--verify", "--hash", "--", tracking])).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(remoteTip) || !fetched.stdout.endsWith(` ${remoteTip} ${tracking}\n`)) throw new Error("workspace_git_remote_ref_invalid");
  if (input.operation === "merge" && remoteTip !== input.remoteTip) throw new Error("workspace_git_sync_tips_changed");
  const counts = (await git(["rev-list", "--left-right", "--count", `${localTip}...${remoteTip}`, "--"])).stdout.trim();
  if (!/^\d+\s+\d+$/.test(counts)) throw new Error("workspace_git_comparison_invalid");
  const [ahead, behind] = counts.split(/\s+/).map(Number) as [number, number];
  const tips = { localTip, remoteTip, ahead, behind };
  const unique = async (from: string, exclude: string) =>
    (await git(["rev-list", `--max-count=${issuePilotConfig.limits.sourceBrowser.historyCommits}`, `${exclude}..${from}`, "--"])).stdout.trim().split("\n").filter(Boolean);
  const comparison = async (status: string) => ({ status, ...tips, localOnly: ahead ? await unique(localTip, remoteTip) : [], remoteOnly: behind ? await unique(remoteTip, localTip) : [] });
  if (input.operation === "merge" && (!ahead || !behind)) throw new Error("workspace_git_merge_requires_divergence");
  if (!behind) return comparison(ahead ? "ahead" : "up_to_date");
  // A comparison updates the selected private tracking ref, never the index, work files or HEAD.
  if (input.operation === "compare" || (ahead && input.operation === "sync")) return comparison(ahead ? "diverged" : "behind");
  if (input.operation === "merge" && (await git(["merge-base", localTip, remoteTip], false, true)).code === 1) throw new Error("workspace_git_unrelated_histories");

  // Use the same clean-index, ignored/untracked and nonempty-gitlink checks as lifecycle mutations.
  const worktrees = new WorktreeManager(repository.stateRoot);
  try {
    await worktrees.withSignal(signal, () => worktrees.withGitEnvironment({ GIT_CONFIG_GLOBAL: "/dev/null" }, () => worktrees.assertClean(url, root, branch)));
  } catch (error) {
    if (error instanceof Error && error.message === "workspace_has_changes") return comparison("dirty");
    throw error;
  }
  if ((await readIssueBranchCommit(store, branch)) !== localTip) throw new Error("workspace_git_sync_tips_changed");
  signal.throwIfAborted();
  const merging = input.operation === "merge";
  try {
    const result = await git(
      ["merge", ...(merging ? ["--no-ff", "--no-commit"] : ["--ff-only"]), "--no-autostash", "--no-overwrite-ignore", "--no-stat", "--no-edit", "--", remoteTip],
      false,
      merging,
    );
    if (!merging && (await readIssueBranchCommit(store, branch)) === remoteTip) return { status: "fast_forwarded", previousTip: localTip, localTip: remoteTip, remoteTip };
    if (merging && (await readIssueMergeHead(store, root)) === remoteTip && (await readIssueBranchCommit(store, branch)) === localTip) {
      const state = await pendingResult(remoteTip);
      if (result.code === 0 || state.conflictCount > 0) return state;
    }
    throw new Error("workspace_git_unexpected_merge_state");
  } catch (cause) {
    // Git may already have written files or refs. Preserve them; never hard-reset or claim a clean rollback.
    throw new OperationError("workspace_git_sync_requires_inspection", "unknown", { cause });
  }
}
