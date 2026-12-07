import type { IssuePriority, IssueStatus, IssueType, UserRole, WorkspaceStatus } from "../domain/contracts.ts";
import type { ScopeTransitionHistoryItem, ScopeTransitionPlan } from "../workspace/scope-contracts.ts";

/**
 * Response projections shared with the Web client. The Web imports these as types only, so a server field
 * change breaks the Web typecheck instead of silently drifting from a hand-written copy.
 */

export interface Person {
  subject: string;
  name: string;
  email: string;
  role: UserRole;
  isAdmin?: boolean;
}

export interface CurrentUser extends Person {
  identityLocked: boolean;
}

export interface ManagedUser extends Person {
  revision: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedRepository {
  revision: number;
  id: string;
  name: string;
  url: string;
  group: string;
  createdAt: string;
  updatedAt: string;
  services: Array<{ key: string; name: string }>;
}

export interface IssueListItem {
  id: string;
  title: string;
  priority: IssuePriority;
  type: IssueType;
  status: IssueStatus;
  assignee: string | null;
  assigneeSubject: string | null;
  reporterSubject: string;
  /** Sorted CC recipient subjects; the detail additionally carries their profiles in ccRecipients. */
  ccSubjects: string[];
  service: { key: string; name: string };
  environmentKey: string;
  /** Opaque server change token covering Issue, Workspace and Agent state. */
  revision: string;
  createdAt: string;
  updatedAt: string;
  /** Set on a version's main Issue; its branch is dev-<versionName>. */
  versionName: string | null;
  /** The main Issue's key, on a version's child Issue. */
  parentId: string | null;
  /** Sorted keys of the sibling children this child depends on. */
  dependsOn: string[];
  /** Advances with title, description and attachment changes; approving names the revision the approver saw. */
  contentRevision: number;
  /** Null unless this is a version's child Issue. */
  approval: IssueApproval | null;
}

export interface IssueApproval {
  /** stale: approved, then the content changed. */
  state: "pending" | "approved" | "stale";
  /** The approver's display name, or their subject when they have none. */
  by: string | null;
  at: string | null;
}

export interface IssueExecutionItem extends IssueListItem {
  workspaceStatus: WorkspaceStatus;
  agentRunning: boolean;
  resolvedAt: string | null;
}

export interface IssueDetail extends IssueExecutionItem {
  editVersion: string;
  /** Present for a bound conversation, independent of metadata and transcript appends. */
  resetVersion?: string;
  description: string;
  repositories: Array<{ name: string; url: string; baseBranch: string; workingBranch: string | null }>;
  workspace: { status: WorkspaceStatus; sourceAvailable: boolean; runtimeReady: boolean; lastError: string | null; retryable: boolean };
  workingDirectory: string;
  attachments: Array<{ id: string; fileName: string; storedFileName: string; mediaType: string; size: number; sha256: string; createdAt: string }>;
  collaboratingServices: Array<{ key: string; name: string }>;
  relatedIssues: IssueExecutionItem[];
  scopeTransitions: ScopeTransitionHistoryItem[];
  ccRecipients: Person[];
  reporter?: Person | undefined;
  /** A version's main or child Issue: merge state read from the local copy of the version branch. */
  version?: IssueVersion;
}

/**
 * A child's merge into dev-<version>: merged when every repository it changed holds its current tip, outdated when
 * some of its work is merged but newer commits or repositories are not, unchanged while no repository has a commit of
 * its own (nothing to merge yet, so not merged either), unmerged otherwise. A repository's state uses the same words.
 */
export type VersionMergeState = "unmerged" | "merged" | "outdated" | "unchanged";

export interface IssueVersion {
  /** dev-<versionName>. */
  branch: string;
  /** Every child of the version by key. */
  children: Record<string, VersionMergeState>;
  /** The version branch in each repository the children work in: whether it exists yet and how many merges it holds. */
  branches: Array<{ repository: string; created: boolean; merges: number }>;
  /** Only on a child: what merging it pushes. */
  merge?: {
    /** Subject of the next squash commit. */
    subject: string;
    /** The credential owner whose personal SSH key and Git identity push it. */
    pushAs: string;
    repositories: Array<{
      repository: string;
      baseBranch: string;
      baseCommit: string | null;
      /** Commits since the baseline; null when the private branch could not be read. */
      commits: number | null;
      state: VersionMergeState;
      /** The first merge into this repository creates the version branch. */
      createsBranch: boolean;
    }>;
  };
}

export type VersionPushResult = "merged" | "already_merged" | "reverted" | "unchanged" | "failed";

/** POST .../version-merge and .../version-revert: one result per repository of the child. */
export interface VersionPushOutcome {
  repositories: Array<{ repository: string; result: VersionPushResult; error?: string }>;
}

export interface IssueScopeTransitionPlan extends ScopeTransitionPlan {}

export interface WorkspaceStats {
  sampledAt: string;
  totalBytes: number;
  sharedGitBytes: number;
  policy: { retentionHours: number | null; highWaterBytes: number; targetBytes: number; maintenanceIntervalMinutes: number };
  workspaces: Array<{ issueKey: string; issueStatus: IssueStatus; workspaceStatus: WorkspaceStatus; resolvedAt: string | null; bytes: number; releasable: boolean; blockedReason: string | null }>;
}

export interface WorkspaceStatsState {
  snapshot: WorkspaceStats | null;
  sampling: boolean;
  error: string | null;
}
