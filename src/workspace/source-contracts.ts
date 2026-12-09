export const SOURCE_COMMIT_FILE_STATUSES = ["added", "modified", "deleted", "renamed", "copied"] as const;
export const SOURCE_WORKSPACE_FILE_VERSIONS = ["head", "index", "working-tree"] as const;

export interface SourceRepository {
  name: string;
  url: string;
  branch: string;
  /** Recorded preparation commit: the snapshot of a prod/test Issue, the base of a development Issue. */
  baseCommit: string | null;
  access: "read" | "write";
}

export interface SourceTreeEntry {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink" | "other";
  size: number | null;
}

export interface SourceTree {
  path: string;
  entries: SourceTreeEntry[];
  truncated: boolean;
}

export interface SourceFile {
  path: string;
  content: string;
  size: number;
  sha256: string;
}

export interface SourceSearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface SourceCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
}

export interface SourceHistoryCursor {
  revision: string;
  offset: number;
}
export interface SourceHistoryPage {
  commits: SourceCommit[];
  truncated: boolean;
  nextCursor: SourceHistoryCursor | null;
}

export interface SourceCommitFile {
  status: (typeof SOURCE_COMMIT_FILE_STATUSES)[number];
  path: string;
  previousPath: string | null;
}

export interface SourceChanges {
  files: SourceCommitFile[];
  truncated: boolean;
}

export interface SourceBlame {
  path: string;
  line: number;
  commit: string | null;
  shortCommit: string | null;
  author: string;
  date: string | null;
  subject: string;
}

export interface SourceRevisionFile {
  path: string;
  revision: string;
  content: string;
}

export interface SourceWorkspaceFile {
  path: string;
  version: (typeof SOURCE_WORKSPACE_FILE_VERSIONS)[number];
  content: string;
}

export interface SourceCommitFileComparison {
  file: SourceCommitFile;
  before: SourceRevisionFile | null;
  after: SourceRevisionFile | null;
}

export interface SourceWorkspaceFileComparison {
  file: SourceCommitFile;
  before: SourceWorkspaceFile | null;
  after: SourceWorkspaceFile | null;
}

/** One file of an Issue's cumulative change. Line counts are null for binary files or once the read budget is spent. */
export interface SourceIssueChange extends SourceCommitFile {
  additions: number | null;
  deletions: number | null;
}

/** An Issue's cumulative change in one repository: its recorded base commit against the current code. */
export interface SourceIssueChanges {
  base: string;
  /** The version branch whose merge base is `base`, once a version child has updated from it; null for the recorded baseline. */
  versionBranch: string | null;
  files: SourceIssueChange[];
  truncated: boolean;
}

export interface SourceIssueFileComparison {
  file: SourceCommitFile;
  base: string;
  versionBranch: string | null;
  /** Content at the base commit; null for a file the Issue added. */
  before: string | null;
  /** Current content; null for a file the Issue deleted. */
  after: string | null;
}
