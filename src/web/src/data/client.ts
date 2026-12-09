import { readCreationReceipt } from "../../../issues/creation-receipt";
import { parseIssueKey } from "../../../domain/contracts";
import type { MutationOutcome } from "../../../operation-error";
import type { IssueSearchHit } from "../../../search/contracts";
export type { IssueSearchHit } from "../../../search/contracts";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import type { DingtalkSourceResponse, DingtalkImportInput, DingtalkImportResponse } from "../../../mcp/dingtalk-contracts";
export type { DingtalkSourceResponse, DingtalkImportResponse } from "../../../mcp/dingtalk-contracts";

import { SOURCE_COMMIT_FILE_STATUSES, SOURCE_WORKSPACE_FILE_VERSIONS } from "../../../workspace/source-contracts";
import type {
  SourceBlame,
  SourceChanges,
  SourceCommitFile,
  SourceCommitFileComparison,
  SourceFile,
  SourceHistoryCursor,
  SourceHistoryPage,
  SourceIssueChanges,
  SourceIssueFileComparison,
  SourceRepository,
  SourceRevisionFile,
  SourceSearchMatch,
  SourceTree,
  SourceWorkspaceFile,
  SourceWorkspaceFileComparison,
} from "../../../workspace/source-contracts";
export type {
  SourceBlame,
  SourceCommit,
  SourceCommitFile,
  SourceCommitFileComparison,
  SourceFile,
  SourceHistoryCursor,
  SourceIssueChange,
  SourceIssueChanges,
  SourceRepository,
  SourceSearchMatch,
  SourceTree,
  SourceTreeEntry,
  SourceWorkspaceFileComparison,
} from "../../../workspace/source-contracts";
import {
  AGENT_RUN_STATES,
  AGENT_CODEMODE_MODES,
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  ISSUE_WORK_MODES,
  ENVIRONMENT_KINDS,
  canApproveVersionChild,
  canChangeIssueScope,
  canModifyIssueCode,
  canResetIssueSession,
  errorMessage,
  isIssueActive,
  isWorkspaceBusy,
  issueScopeForWorkMode,
  issueWorkMode,
  parseVersionName,
  relatedIssueEntryName,
  relatedIssueUpdateRefusal,
  versionBranchName,
  type AgentConfiguration,
  type AgentModelSelection,
  type AgentCostSource,
  type AgentFooterStats,
  type IssuePriority,
  type IssueStatus,
  type IssueType,
  type IssueWorkMode,
} from "../../../domain/contracts";
import type {
  AgentModelOption,
  ApplicationParameterEditorState,
  ApplicationParameterUpdate,
  Configuration,
  ConfigurationCatalog,
  ServiceConfiguration,
  ServiceConfigurationInput,
} from "../../../configuration/contracts";
export type { RunEvent } from "../../../agent/events";

export {
  AGENT_RUN_STATES,
  AGENT_CODEMODE_MODES,
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  ISSUE_WORK_MODES,
  ENVIRONMENT_KINDS,
  canApproveVersionChild,
  canChangeIssueScope,
  canModifyIssueCode,
  canResetIssueSession,
  errorMessage,
  isIssueActive,
  isWorkspaceBusy,
  issueScopeForWorkMode,
  issueWorkMode,
  parseVersionName,
  relatedIssueEntryName,
  relatedIssueUpdateRefusal,
  versionBranchName,
};
export type { AgentConfiguration, AgentModelSelection, AgentRunState, CapabilityName, EnvironmentKind } from "../../../domain/contracts";
export type { AgentCostSource, AgentFooterStats, AgentModelOption, IssuePriority, IssueStatus, IssueType, IssueWorkMode };
export type { ApplicationParameters, ApplicationParameterKey, ApplicationParameterEditorState } from "../../../configuration/contracts";
export type Config = Configuration;
export type ConfigCatalog = ConfigurationCatalog;
export type Service = ServiceConfiguration;
export type ServiceInput = ServiceConfigurationInput;

export type { UserRole } from "../../../domain/contracts";
import type {
  CurrentUser,
  IssueDetail,
  IssueExecutionItem,
  IssueListItem,
  IssueScopeTransitionPlan,
  IssueVersion,
  ManagedRepository,
  ManagedUser,
  Person,
  VersionMergeState,
  VersionPushOutcome,
  WorkspaceStats,
  WorkspaceStatsState,
} from "../../../http/contracts";
export type {
  CurrentUser,
  IssueDetail,
  IssueExecutionItem,
  IssueListItem,
  IssueScopeTransitionPlan,
  IssueVersion,
  ManagedRepository,
  ManagedUser,
  Person,
  VersionMergeState,
  VersionPushOutcome,
  WorkspaceStats,
  WorkspaceStatsState,
};
import type { UserRole } from "../../../domain/contracts";
interface DmsScopeResolution {
  instanceId: string;
  instanceHost: string;
  instancePort: string;
  databaseId: string;
}
interface ManagedUserInput {
  subject: string;
  name: string;
  email: string;
  role: UserRole;
  isAdmin?: boolean;
}
interface ManagedUserUpdate {
  name?: string;
  email?: string;
  active?: boolean;
  role?: UserRole;
  isAdmin?: boolean;
  expectedRevision: number;
}
export interface PersonalCredentialUpdate {
  expectedRevision: number;
  model?: ({ mode: "replace"; apiKey?: string } & AgentModelSelection) | { mode: "clear" };
  git?: { mode: "replace"; type: "ssh"; privateKey: string } | { mode: "clear" };
  production?: { dms?: { mode: "replace"; url: string; authorization: string } | { mode: "clear" }; sls?: { mode: "replace"; accessKeyId: string; accessKeySecret: string } | { mode: "clear" } };
}
export interface SharedDmsCredentialStatus {
  configured: boolean;
  revision: number;
  url: string;
  authorization: string;
}
type SharedDmsCredentialUpdate = { expectedRevision: number } & ({ mode: "replace"; url: string; authorization: string } | { mode: "clear" });
export const loadSharedDmsCredentials = () => request<SharedDmsCredentialStatus>("/api/config/shared-dms-credentials");
export const updateSharedDmsCredentials = (input: SharedDmsCredentialUpdate) => jsonRequest<SharedDmsCredentialStatus>("/api/config/shared-dms-credentials", "PUT", input);
export interface SharedSlsCredentialStatus {
  configured: boolean;
  revision: number;
  accessKeyId: string;
  accessKeySecret: string;
}
type SharedSlsCredentialUpdate = { expectedRevision: number } & ({ mode: "replace"; accessKeyId: string; accessKeySecret: string } | { mode: "clear" });
export const loadSharedSlsCredentials = () => request<SharedSlsCredentialStatus>("/api/config/shared-sls-credentials");
export const updateSharedSlsCredentials = (input: SharedSlsCredentialUpdate) => jsonRequest<SharedSlsCredentialStatus>("/api/config/shared-sls-credentials", "PUT", input);
export interface PersonalCredentialStatus {
  revision: number;
  model: (AgentModelSelection & { apiKey: string }) | null;
  gitSshConfigured: boolean;
  gitPrivateKey: string;
  productionDmsConfigured: boolean;
  productionDmsUrl: string;
  productionDmsAuthorization: string;
  productionSlsConfigured: boolean;
  productionSlsAccessKeyId: string;
  productionSlsAccessKeySecret: string;
}
export const loadPersonalCredentials = () => request<PersonalCredentialStatus>("/api/me/credentials");
export const updatePersonalCredentials = (input: PersonalCredentialUpdate) => jsonRequest<PersonalCredentialStatus>("/api/me/credentials", "PUT", input);
/** An MCP connection as the server projects it, including the stored Authorization and full URL. */
export interface McpConnection {
  id: string;
  name: string;
  url: string;
  transport: "streamable_http" | "sse" | "stdio";
  enabled: boolean;
  credentialConfigured: boolean;
  authorization: string | null;
  /** Present for stdio rows; null for remote connections. */
  stdio?: Record<string, unknown> | null;
  deploymentId: string | null;
  service: { serviceKey: string; serviceName: string; environmentKey: string } | null;
}
/** `preserve` keeps the stored credential (the target must not change), `replace` sets a new one, `clear` removes it. */
export interface McpConnectionInput {
  name: string;
  url: string;
  transport: "streamable_http" | "sse";
  enabled: boolean;
  credentialUpdate: { mode: "preserve" } | { mode: "clear" } | { mode: "replace"; values: { authorization: string } };
  /** Binds a new application-level row to this service deployment (developers); ignored on updates. */
  serviceKey?: string;
  environmentKey?: string;
}
export interface McpTestResult {
  tools: Array<{ name: string; readOnly: boolean }>;
}
const mcpPath = (personal: boolean, id = "") => `${personal ? "/api/me/mcp-services" : "/api/mcp-services"}${id ? `/${encodeURIComponent(id)}` : ""}`;
export const loadPersonalMcpConnections = (signal?: AbortSignal) => request<McpConnection[]>(mcpPath(true), signal ? { signal } : undefined);
export const loadServiceMcpConnections = (signal?: AbortSignal) => request<McpConnection[]>(mcpPath(false), signal ? { signal } : undefined);
export const createMcpConnection = (personal: boolean, input: McpConnectionInput) => jsonRequest<McpConnection>(mcpPath(personal), "POST", input);
export const updateMcpConnection = (personal: boolean, id: string, input: McpConnectionInput) => jsonRequest<McpConnection>(mcpPath(personal, id), "PATCH", input);
export const deleteMcpConnection = (personal: boolean, id: string) => request<void>(mcpPath(personal, id), { method: "DELETE" });
export const testMcpConnection = (personal: boolean, id: string) => jsonRequest<McpTestResult>(`${mcpPath(personal, id)}/test`, "POST", {});
type AgentConfigurationUpdate = AgentConfiguration & { expectedRevision: number; apiKey?: { mode: "replace"; value: string } | { mode: "clear" } };
export const updateAgentConfiguration = (input: AgentConfigurationUpdate) => jsonRequest<{ ok: true; revision: number }>("/api/config/agent", "PUT", input);
export const loadManagedUsers = (signal?: AbortSignal) => request<ManagedUser[]>("/api/users/manage", signal ? { signal } : undefined);
export const createUser = (input: ManagedUserInput) => jsonRequest<ManagedUser>("/api/users", "POST", input);
export const updateUser = (subject: string, input: ManagedUserUpdate) => jsonRequest<ManagedUser>(`/api/users/${encodeURIComponent(subject)}`, "PATCH", input);

interface IssueMetadataInput {
  title: string;
  description: string;
  priority: IssuePriority;
  assigneeSubject: string | null;
  ccSubjects: string[];
}

interface IssueCreateInput extends IssueMetadataInput {
  workMode: IssueWorkMode;
  serviceKey: string;
  relatedIssueKeys?: string[];
  /** A version's main Issue; the work mode must be feature development. */
  versionName?: string;
  /** A version's child Issue names its main Issue. */
  parentIssueKey?: string;
  /** Sibling children of the same version this child depends on. */
  dependencyIssueKeys?: string[];
}

const currentUserStorageKey = "issue-pilot.current-user";
let selectedSubject: string | null | undefined;
let identityLocked = false;

/**
 * Behind a trusted gateway (/api/me identityLocked) the gateway supplies identity: requests carry no
 * page-selected subject and the remembered choice is forgotten. The in-memory subject remains only as
 * a generation guard for late responses.
 */
export function setIdentityLocked(locked: boolean): void {
  identityLocked = locked;
  if (locked && typeof localStorage !== "undefined") localStorage.removeItem(currentUserStorageKey);
}

export function currentUserSubject(): string | null {
  if (selectedSubject === undefined) selectedSubject = typeof localStorage === "undefined" ? null : localStorage.getItem(currentUserStorageKey);
  return selectedSubject;
}

export function setCurrentUserSubject(subject: string | null, remember = true): void {
  if (remember && typeof localStorage !== "undefined") {
    if (subject) localStorage.setItem(currentUserStorageKey, subject);
    else localStorage.removeItem(currentUserStorageKey);
  }
  selectedSubject = subject;
}

export class RequestError extends Error {
  readonly outcome?: MutationOutcome;
  readonly status?: number;
  /** Repositories a refusal names, such as those in conflict with a version branch. */
  readonly repositories?: string[];
  constructor(code: string, outcome?: MutationOutcome, status?: number, repositories?: string[]) {
    super(code);
    this.outcome = outcome;
    this.status = status;
    if (repositories) this.repositories = repositories;
  }
}

async function requestError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => undefined)) as { error?: string; outcome?: unknown; repositories?: unknown } | undefined;
  const receipt = readCreationReceipt(body);
  if (receipt) return receipt;
  const outcome = body?.outcome;
  const repositories = Array.isArray(body?.repositories) && body.repositories.every((name) => typeof name === "string") ? (body.repositories as string[]) : undefined;
  return new RequestError(
    body?.error ?? `request_failed:${response.status}`,
    outcome === "committed" || outcome === "not_committed" || outcome === "unknown" ? outcome : undefined,
    response.status,
    repositories,
  );
}

function requestHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  const subject = identityLocked ? null : currentUserSubject();
  if (subject) headers.set("X-Issue-Pilot-Subject", subject);
  return headers;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = requestHeaders(init?.headers);
  if (init?.body !== undefined && !(init.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers });
  if (!response.ok) throw await requestError(response);
  if (response.status === 204 || response.status === 205) return undefined as T;
  const body = await response.text();
  return body ? (JSON.parse(body) as T) : (undefined as T);
}

/** Preview reads are bounded independently of stale file-list metadata; ordinary downloads stay unrestricted. */
async function previewBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const response = await fetch(path, { headers: requestHeaders(), ...(signal ? { signal } : {}) });
  if (!response.ok) throw await requestError(response);
  const maximum = sharedConfig.web.filePreviewBytes;
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("file_preview_too_large");
  }
  const type = response.headers.get("content-type") ?? "";
  if (!response.body) return new Blob([], { type });
  const reader = response.body.getReader(),
    chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0,
    completed = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        completed = true;
        break;
      }
      size += value.byteLength;
      if (size > maximum) throw new Error("file_preview_too_large");
      chunks.push(new Uint8Array(value));
    }
    return new Blob(chunks, { type });
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const issuePath = (key: string, suffix = "") => `/api/issues/${encodeURIComponent(key)}${suffix}`;
const servicePath = (key: string) => `/api/services/${encodeURIComponent(key)}`;

export const loadUsers = (signal?: AbortSignal) => request<Person[]>("/api/users", { signal });
export const loadCurrentUser = (signal?: AbortSignal) => request<CurrentUser>("/api/me", { signal });
export const loadCatalog = (signal?: AbortSignal) => request<ConfigCatalog>("/api/catalog", { signal });
export const loadConfig = (signal?: AbortSignal) => request<Config>("/api/config", { signal });
export const loadApplicationParameters = (signal?: AbortSignal) => request<ApplicationParameterEditorState>("/api/config/parameters?include=issueSearch", { signal });
export const updateApplicationParameters = (input: ApplicationParameterUpdate) => jsonRequest<ApplicationParameterEditorState>("/api/config/parameters", "PUT", input);
export const loadDingtalkSource = (signal?: AbortSignal) => request<DingtalkSourceResponse>("/api/dingtalk/source", { signal });
export const importDingtalkRecords = (input: DingtalkImportInput, signal?: AbortSignal) =>
  request<DingtalkImportResponse>("/api/dingtalk/import", { method: "POST", body: JSON.stringify(input), signal });

export const listIssuePins = (signal?: AbortSignal) => request<string[]>("/api/issue-pins", signal ? { signal } : undefined);
export const setIssuePinned = (key: string, pinned: boolean) => request<void>(issuePath(key, "/pin"), { method: pinned ? "PUT" : "DELETE" });
export const getIssue = (key: string, signal?: AbortSignal) => request<IssueDetail>(issuePath(key), signal ? { signal } : undefined);
export interface IssueWorkFile {
  name: string;
  path: string;
  kind: "file" | "directory" | "link" | "special";
  managed?: boolean;
  size: number;
  updatedAt: string;
}
export const listIssueWorkFiles = async (key: string, path = "", signal?: AbortSignal): Promise<IssueWorkFile[]> => {
  const rows = await request<unknown>(issuePath(key, `/files${path ? `?path=${encodeURIComponent(path)}` : ""}`), signal ? { signal } : undefined);
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        !row ||
        typeof row !== "object" ||
        typeof row.name !== "string" ||
        typeof row.path !== "string" ||
        !["file", "directory", "link", "special"].includes(row.kind) ||
        typeof row.size !== "number" ||
        typeof row.updatedAt !== "string" ||
        ("managed" in row && row.managed !== undefined && typeof row.managed !== "boolean"),
    )
  )
    throw new Error("invalid_issue_files_response");
  return rows as IssueWorkFile[];
};
export const issueWorkFileUrl = (key: string, path: string) => issuePath(key, `/files/download?path=${encodeURIComponent(path)}`);

export async function fetchIssueWorkFile(key: string, path: string, signal?: AbortSignal): Promise<Blob> {
  return previewBlob(issueWorkFileUrl(key, path), signal);
}
export const loadWorkspaceStats = (signal?: AbortSignal, refresh = false) =>
  request<WorkspaceStatsState>(refresh ? "/api/workspaces/stats/refresh" : "/api/workspaces/stats", { ...(refresh ? { method: "POST" } : {}), ...(signal ? { signal } : {}) });

type SourceHeader = "Path" | "Query" | "Revision" | "Line" | "Sha256" | "Case-Sensitive" | "Word-Match" | "Recursive" | "Destination" | "Overwrite" | "Offset" | "Staged";

function sourceResponseRecord(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(code);
  return value as Record<string, unknown>;
}

function sourceCommitFile(value: unknown, code: string): SourceCommitFile {
  const file = sourceResponseRecord(value, code);
  if (
    !SOURCE_COMMIT_FILE_STATUSES.includes(file.status as SourceCommitFile["status"]) ||
    typeof file.path !== "string" ||
    !file.path ||
    (file.previousPath !== null && typeof file.previousPath !== "string")
  )
    throw new Error(code);
  return { status: file.status as SourceCommitFile["status"], path: file.path, previousPath: file.previousPath as string | null };
}

function sourceRevisionFile(value: unknown, code: string): SourceRevisionFile | null {
  if (value === null) return null;
  const file = sourceResponseRecord(value, code);
  if (typeof file.path !== "string" || !file.path || typeof file.revision !== "string" || !/^[0-9a-f]{40}$/i.test(file.revision) || typeof file.content !== "string") throw new Error(code);
  return { path: file.path, revision: file.revision, content: file.content };
}

function sourceWorkspaceFile(value: unknown, code: string): SourceWorkspaceFile | null {
  if (value === null) return null;
  const file = sourceResponseRecord(value, code);
  if (typeof file.path !== "string" || !file.path || !SOURCE_WORKSPACE_FILE_VERSIONS.includes(file.version as SourceWorkspaceFile["version"]) || typeof file.content !== "string")
    throw new Error(code);
  return { path: file.path, version: file.version as SourceWorkspaceFile["version"], content: file.content };
}

function sourceRequest(key: string, resource: string, repository: string, values: Partial<Record<SourceHeader, string>> = {}, signal?: AbortSignal, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Issue-Pilot-Repository", encodeURIComponent(repository));
  for (const [name, value] of Object.entries(values)) if (value) headers.set(`X-Issue-Pilot-${name}`, encodeURIComponent(value));
  return request(issuePath(key, `/source/${resource}`), { ...init, headers, ...(signal ? { signal } : {}) });
}

export const loadSourceRepositories = (key: string, signal?: AbortSignal) => request<SourceRepository[]>(issuePath(key, "/source/repositories"), signal ? { signal } : undefined);
export const loadSourceTree = (key: string, repository: string, path = "", signal?: AbortSignal) => sourceRequest(key, "tree", repository, { Path: path }, signal) as Promise<SourceTree>;
export const loadSourceFile = (key: string, repository: string, path: string, signal?: AbortSignal) => sourceRequest(key, "file", repository, { Path: path }, signal) as Promise<SourceFile>;
export const saveSourceFile = (key: string, repository: string, path: string, content: string, sha256: string) =>
  sourceRequest(key, "file", repository, { Path: path, Sha256: sha256 }, undefined, {
    method: "PUT",
    body: content,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  }) as Promise<SourceFile>;
export const createSourceFile = (key: string, repository: string, path: string, content: string) =>
  sourceRequest(key, "file", repository, { Path: path }, undefined, { method: "POST", body: content, headers: { "Content-Type": "text/plain; charset=utf-8" } }) as Promise<SourceFile>;
export const createSourceDirectory = (key: string, repository: string, path: string) => sourceRequest(key, "directory", repository, { Path: path }, undefined, { method: "POST" });
export const deleteSourcePath = (key: string, repository: string, path: string, recursive: boolean) =>
  sourceRequest(key, "path", repository, { Path: path, Recursive: String(recursive) }, undefined, { method: "DELETE" });
export const renameSourcePath = (key: string, repository: string, path: string, destination: string, overwrite: boolean) =>
  sourceRequest(key, "rename", repository, { Path: path, Destination: destination, Overwrite: String(overwrite) }, undefined, { method: "POST" });
const mutateSourceGit = (key: string, repository: string, action: "stage" | "unstage" | "discard", paths: string[]) =>
  sourceRequest(key, action, repository, {}, undefined, { method: "POST", body: JSON.stringify({ paths }), headers: { "Content-Type": "application/json" } });
export const stageSourcePaths = (key: string, repository: string, paths: string[]) => mutateSourceGit(key, repository, "stage", paths);
export const unstageSourcePaths = (key: string, repository: string, paths: string[]) => mutateSourceGit(key, repository, "unstage", paths);
export const discardSourcePaths = (key: string, repository: string, paths: string[]) => mutateSourceGit(key, repository, "discard", paths);
/** Commits every change in the repository's working tree. */
export const commitSourceChanges = (key: string, repository: string, message: string) =>
  sourceRequest(key, "commit", repository, {}, undefined, { method: "POST", body: JSON.stringify({ message }), headers: { "Content-Type": "application/json" } });
export const searchSource = (key: string, repository: string, query: string, options: { caseSensitive?: boolean; wordMatch?: boolean } = {}, signal?: AbortSignal) =>
  sourceRequest(
    key,
    "search",
    repository,
    {
      Query: query,
      "Case-Sensitive": String(options.caseSensitive ?? true),
      "Word-Match": String(options.wordMatch ?? false),
    },
    signal,
  ) as Promise<{ matches: SourceSearchMatch[]; truncated: boolean }>;
export const loadSourceBlame = (key: string, repository: string, path: string, line: number, signal?: AbortSignal) =>
  sourceRequest(key, "blame", repository, { Path: path, Line: String(line) }, signal) as Promise<SourceBlame>;
export const loadSourceHistory = (key: string, repository: string, path = "", signal?: AbortSignal, cursor?: SourceHistoryCursor) =>
  sourceRequest(key, "history", repository, { Path: path, ...(cursor ? { Revision: cursor.revision, Offset: String(cursor.offset) } : {}) }, signal) as Promise<SourceHistoryPage>;
export async function loadSourceCommit(key: string, repository: string, revision: string, path = "", signal?: AbortSignal): Promise<SourceChanges> {
  const code = "source_commit_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "commit", repository, { Revision: revision, Path: path }, signal), code);
  if (!Array.isArray(response.files) || typeof response.truncated !== "boolean") throw new Error(code);
  return { files: response.files.map((file) => sourceCommitFile(file, code)), truncated: response.truncated };
}
export async function loadSourceCommitFile(key: string, repository: string, revision: string, path: string, signal?: AbortSignal): Promise<SourceCommitFileComparison> {
  const code = "source_commit_file_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "commit-file", repository, { Revision: revision, Path: path }, signal), code);
  const before = sourceRevisionFile(response.before, code);
  const after = sourceRevisionFile(response.after, code);
  if (!before && !after) throw new Error(code);
  return { file: sourceCommitFile(response.file, code), before, after };
}
/** Uncommitted changes: HEAD compared with the working tree, plus untracked files. */
export async function loadSourceDiff(key: string, repository: string, path = "", signal?: AbortSignal, staged = false): Promise<SourceChanges> {
  const code = "source_diff_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "diff", repository, { Path: path, Staged: String(staged) }, signal), code);
  if (!Array.isArray(response.files) || typeof response.truncated !== "boolean") throw new Error(code);
  return { files: response.files.map((file) => sourceCommitFile(file, code)), truncated: response.truncated };
}
export async function loadSourceDiffFile(key: string, repository: string, path: string, signal?: AbortSignal, staged = false): Promise<SourceWorkspaceFileComparison> {
  const code = "source_diff_file_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "diff-file", repository, { Path: path, Staged: String(staged) }, signal), code);
  const before = sourceWorkspaceFile(response.before, code);
  const after = sourceWorkspaceFile(response.after, code);
  if (!before && !after) throw new Error(code);
  return { file: sourceCommitFile(response.file, code), before, after };
}
const lineCount = (value: unknown) => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
/** The Issue's cumulative change in one repository: its base commit (recorded, or a version child's version-branch merge base) against the current code. */
export async function loadSourceIssueDiff(key: string, repository: string, signal?: AbortSignal): Promise<SourceIssueChanges> {
  const code = "source_issue_diff_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "issue-diff", repository, {}, signal), code);
  if (
    typeof response.base !== "string" ||
    !(response.versionBranch === null || typeof response.versionBranch === "string") ||
    !Array.isArray(response.files) ||
    typeof response.truncated !== "boolean"
  )
    throw new Error(code);
  const files = response.files.map((value: unknown) => {
    const row = sourceResponseRecord(value, code);
    if (!lineCount(row.additions) || !lineCount(row.deletions)) throw new Error(code);
    return { ...sourceCommitFile(row, code), additions: row.additions as number | null, deletions: row.deletions as number | null };
  });
  return { base: response.base, versionBranch: response.versionBranch, files, truncated: response.truncated };
}
export async function loadSourceIssueDiffFile(key: string, repository: string, path: string, signal?: AbortSignal): Promise<SourceIssueFileComparison> {
  const code = "source_issue_diff_file_response_invalid";
  const response = sourceResponseRecord(await sourceRequest(key, "issue-diff-file", repository, { Path: path }, signal), code);
  const text = (value: unknown) => value === null || typeof value === "string";
  if (typeof response.base !== "string" || !text(response.versionBranch) || !text(response.before) || !text(response.after)) throw new Error(code);
  return {
    file: sourceCommitFile(response.file, code),
    base: response.base,
    versionBranch: response.versionBranch as string | null,
    before: response.before as string | null,
    after: response.after as string | null,
  };
}

const jsonRequest = <T>(path: string, method: "POST" | "PATCH" | "DELETE" | "PUT", body: unknown, signal?: AbortSignal) =>
  request<T>(path, { method, body: JSON.stringify(body), ...(signal ? { signal } : {}) });

export const searchIssues = (query: string, signal: AbortSignal) => request<IssueSearchHit[]>("/api/issue-search", { method: "POST", body: JSON.stringify({ query }), signal });

function appendFiles(form: FormData, files: File[]): void {
  for (const file of files) form.append("files", file, file.name);
}

export const resolveDmsScope = (input: { instanceAlias: string; schemaName: string }, signal?: AbortSignal) => jsonRequest<DmsScopeResolution>("/api/dms/scope/resolve", "POST", input, signal);

export interface ApplicationEndpoint {
  name: string;
  path: string;
  transport: string;
  readOnly: boolean;
  tools: Array<{
    name: string;
    description: string;
    annotations: { readOnlyHint: boolean };
    inputSchema: { properties?: Record<string, { type?: string; description?: string; enum?: unknown[]; anyOf?: unknown[] }>; required?: string[] };
  }>;
}
export const loadApplicationEndpoints = (signal?: AbortSignal) => request<{ endpoints: ApplicationEndpoint[] }>("/api/endpoints", signal ? { signal } : undefined);

type RepositoryInput = Pick<ManagedRepository, "name" | "url" | "group">;
export const registerRepository = (input: RepositoryInput) => jsonRequest<{ id: string }>("/api/repositories", "POST", input);
export const updateRepository = (id: string, input: RepositoryInput & { expectedRevision: number }) => jsonRequest<{ ok: boolean }>(`/api/repositories/${encodeURIComponent(id)}`, "PATCH", input);
export const deleteRepository = (id: string) => request<void>(`/api/repositories/${encodeURIComponent(id)}`, { method: "DELETE" });
export const loadRepositories = (signal?: AbortSignal) => request<ManagedRepository[]>("/api/repositories", signal ? { signal } : undefined);

export const loadServiceConfigurationDescription = (key: string, signal?: AbortSignal) =>
  request<{ context: string }>(`${servicePath(key)}/configuration-description`, signal ? { signal } : undefined);
export const createService = (input: ServiceInput) => jsonRequest<{ key: string; name: string }>("/api/services", "POST", input);
export const updateService = (key: string, input: ServiceInput & { expectedRevision: number }) => request<void>(servicePath(key), { method: "PATCH", body: JSON.stringify(input) });
export const deleteService = (key: string) => request<void>(servicePath(key), { method: "DELETE" });

export function attachmentUrl(key: string, attachmentId: string): string {
  return issuePath(key, `/attachments/${encodeURIComponent(attachmentId)}`);
}

export async function fetchAttachment(key: string, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
  return previewBlob(attachmentUrl(key, attachmentId), signal);
}

export async function createIssue(input: IssueCreateInput, files: File[] = []): Promise<IssueExecutionItem> {
  const form = files.length ? new FormData() : undefined;
  if (form) {
    form.append("issue", JSON.stringify(input));
    appendFiles(form, files);
  }
  const issue = await request<IssueExecutionItem>("/api/issues", { method: "POST", body: form ?? JSON.stringify(input) });
  if (typeof issue?.id !== "string" || !parseIssueKey(issue.id)) throw new RequestError("issue_creation_unconfirmed", "unknown");
  return issue;
}
export async function updateIssue(
  key: string,
  input: IssueMetadataInput & { expectedEditVersion: string; relatedIssueKeys: string[]; dependencyIssueKeys?: string[] },
  removedAttachmentIds: string[] = [],
  files: File[] = [],
  expectedResetVersion?: string,
): Promise<IssueExecutionItem> {
  const body = expectedResetVersion !== undefined ? { ...input, resetSession: true, expectedResetVersion } : input;
  const form = removedAttachmentIds.length || files.length ? new FormData() : undefined;
  if (form) {
    form.append("issue", JSON.stringify({ ...body, removedAttachmentIds }));
    appendFiles(form, files);
  }
  let summary: IssueExecutionItem;
  try {
    summary = await request(issuePath(key), { method: "PATCH", body: form ?? JSON.stringify(body) });
  } catch (cause) {
    // A proxy error page or lost response is not an application receipt.
    if (cause instanceof RequestError && (cause.outcome || cause.message !== `request_failed:${cause.status}`)) throw cause;
    throw new RequestError("issue_edit_unconfirmed", "unknown");
  }
  if (summary?.id !== key) throw new RequestError("issue_edit_unconfirmed", "unknown");
  return summary;
}
export const updateIssueStatus = (key: string, status: "open" | "resolved") => jsonRequest<IssueExecutionItem>(issuePath(key, "/status"), "PATCH", { status });
/** Approves a version's child Issue at the content revision the approver saw. */
export const approveIssue = (key: string, contentRevision: number) => jsonRequest<IssueExecutionItem>(issuePath(key, "/approval"), "POST", { contentRevision });
/** Merges an approved version child (at the content revision the user saw) into its version branch; repeating it finishes a partial push. */
export const mergeVersionChild = (key: string, contentRevision: number) => jsonRequest<VersionPushOutcome>(issuePath(key, "/version-merge"), "POST", { contentRevision });
/** Reverts every merge of a version child from its version branch. */
export const revertVersionChild = (key: string) => jsonRequest<VersionPushOutcome>(issuePath(key, "/version-revert"), "POST", {});
/** Merge state of every child of an unresolved version, by key. */
export const loadVersionMerges = (signal?: AbortSignal) => request<Record<string, VersionMergeState>>("/api/version-merges", signal ? { signal } : undefined);
export const planIssueScopeTransition = (key: string, target: { serviceKey: string; workMode: IssueWorkMode }, signal?: AbortSignal) =>
  jsonRequest<IssueScopeTransitionPlan>(issuePath(key, "/scope-transition/plan"), "POST", target, signal);
export const applyIssueScopeTransition = (key: string, target: { serviceKey: string; workMode: IssueWorkMode }, plan: Pick<IssueScopeTransitionPlan, "expectedIssueUpdatedAt" | "planHash">) =>
  jsonRequest<{ issueKey: string }>(issuePath(key, "/scope-transition/apply"), "POST", { ...target, expectedIssueUpdatedAt: plan.expectedIssueUpdatedAt, expectedPlanHash: plan.planHash });
export interface IssueSessionSummary {
  sessionId: string;
  createdAt: string;
  current: boolean;
  /** The file is known to be unreadable because its final record was cut off; history can still list it. */
  incomplete?: boolean;
}
export const listIssueSessions = (key: string, signal?: AbortSignal) => request<IssueSessionSummary[]>(issuePath(key, "/sessions"), signal ? { signal } : {});
export const readIssueSession = (key: string, sessionId: string, offset = 0, signal?: AbortSignal) =>
  request<{ events: import("../../../agent/events").RunEvent[]; nextOffset: number | null }>(issuePath(key, `/sessions/${encodeURIComponent(sessionId)}?offset=${offset}`), signal ? { signal } : {});
export async function readIssueQueryResult(key: string, reference: import("../../../agent/query-results").QueryResultReference, signal: AbortSignal): Promise<string> {
  const response = await fetch(issuePath(key, `/sessions/${encodeURIComponent(reference.sessionId)}/query-results/${encodeURIComponent(reference.entryId)}`), { headers: requestHeaders(), signal });
  if (!response.ok) throw await requestError(response);
  return response.text();
}
export const abortAgent = (key: string) => request<void>(issuePath(key, "/abort"), { method: "POST" });
export const retryIssue = (key: string) => request<void>(issuePath(key, "/retry"), { method: "POST" });
export function createAgentMessageId(): string {
  // getRandomValues is also available when the host serves the Web UI over plain HTTP.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function sendAgentMessage(key: string, message: string, images: File[] = [], id = createAgentMessageId()): Promise<void> {
  const headers = { "X-Issue-Pilot-Message-Id": id };
  if (!images.length) return request<void>(issuePath(key, "/agent-messages"), { method: "POST", headers, body: JSON.stringify({ message }) });
  const form = new FormData();
  form.append("message", message);
  for (const image of images) form.append("images", image, image.name);
  return request<void>(issuePath(key, "/agent-messages"), { method: "POST", headers, body: form });
}
export const agentStreamUrl = (key: string) => issuePath(key, "/agent-stream");
