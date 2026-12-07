import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import {
  ENVIRONMENT_KINDS,
  ISSUE_PRIORITIES,
  ISSUE_WORK_MODES,
  issueScopeForWorkMode,
  type AgentModelSelection,
  type EnvironmentKind,
  type IssueExecutionItem,
  type IssuePriority,
  type IssueStatus,
  type IssueType,
  type IssueWorkMode,
  type UserRole,
  type VersionMergeState,
} from "../data/client";

/** Thinking levels in the status line and the model settings. */
const thinkingLevelLabels: Record<AgentModelSelection["thinkingLevel"], string> = { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };
/** The Agent stream sends the level as text; a level this page does not know shows as sent. */
export function thinkingLevelLabel(level: string): string {
  return Object.hasOwn(thinkingLevelLabels, level) ? thinkingLevelLabels[level as AgentModelSelection["thinkingLevel"]] : level;
}

export const priorityColor: Record<IssuePriority, string> = { p0: "red", p1: "volcano", p2: "blue", p3: "default" };
const priorityLabel: Record<IssuePriority, string> = { p0: "P0 · 紧急", p1: "P1 · 高", p2: "P2 · 中", p3: "P3 · 低" };
export const priorityOptions = ISSUE_PRIORITIES.map((value) => ({ value, label: priorityLabel[value] }));
export const statusLabel: Record<IssueStatus, string> = {
  open: "待处理",
  in_progress: "处理中",
  pending: "待确认",
  resolved: "已解决",
};
export const statusBadge: Record<IssueStatus, "default" | "processing" | "warning" | "success"> = {
  open: "default",
  in_progress: "processing",
  pending: "warning",
  resolved: "success",
};

type ExecutionState = "running" | "preparing" | "failed" | IssueStatus;
export const executionBadge: Record<ExecutionState, "default" | "processing" | "warning" | "success" | "error"> = {
  ...statusBadge,
  running: "processing",
  preparing: "processing",
  failed: "error",
};

/** Agent/Workspace execution state takes precedence over business status until the Issue is resolved. */
export function executionState(issue: Pick<IssueExecutionItem, "status" | "workspaceStatus" | "agentRunning">): { key: ExecutionState; label: string } {
  if (issue.status !== "resolved") {
    if (issue.agentRunning || issue.workspaceStatus === "running") return { key: "running", label: "执行中" };
    if (issue.workspaceStatus === "preparing") return { key: "preparing", label: "环境准备中" };
    if (issue.workspaceStatus === "failed") return { key: "failed", label: "执行失败" };
  }
  return { key: issue.status, label: statusLabel[issue.status] };
}

/** A version's main Issue is in progress until it is completed; Agent execution state still leads while it runs. */
export function versionStatus(issue: Pick<IssueExecutionItem, "status" | "workspaceStatus" | "agentRunning">): { key: ExecutionState; label: string } {
  if (issue.status === "resolved") return { key: "resolved", label: "已完成" };
  const state = executionState(issue);
  return state.key === "running" || state.key === "preparing" || state.key === "failed" ? state : { key: "in_progress", label: "进行中" };
}

/**
 * A child's merge state as its version lists it. "unchanged" (no commits to merge) is joining the server contract; until
 * then the server reports such a child as unmerged.
 */
export type VersionChildMerge = VersionMergeState | "unchanged";

/**
 * A version child's one state label: resolved, then its merge into the version branch, then its approval. Running
 * state stays the execution badge. Before its merge state is known only the approval shows.
 */
export function versionChildState(issue: Pick<IssueExecutionItem, "status" | "approval">, merge: VersionChildMerge | undefined): { label: string; tone: "done" | "wait" | "run" } {
  if (issue.status === "resolved") return { label: statusLabel.resolved, tone: "done" };
  if (merge === "merged") return { label: "已合入", tone: "done" };
  if (merge === "outdated") return { label: "有新提交", tone: "wait" };
  return issue.approval?.state === "approved" ? { label: "已批准", tone: "run" } : { label: "待批准", tone: "wait" };
}

/** What merging shows for each repository of a child. */
export const versionMergeLabel: Record<VersionMergeState | "unchanged", string> = { merged: "已合入", outdated: "有新提交", unmerged: "未合入", unchanged: "无改动" };

/**
 * The dependency hint of a version child: upstream children not fully merged into the version branch. A hint only;
 * nothing waits on it. Without known merge states it only names the dependencies.
 */
export function dependencyHint(
  issue: Pick<IssueExecutionItem, "dependsOn">,
  lookup: (key: string) => Pick<IssueExecutionItem, "title"> | undefined,
  merges: Readonly<Record<string, VersionChildMerge>> | undefined,
): { text: string; waiting: boolean } | undefined {
  if (!issue.dependsOn.length) return undefined;
  const names = (keys: readonly string[]) => keys.map((key) => lookup(key)?.title ?? key).join("、");
  const waiting = merges ? issue.dependsOn.filter((key) => merges[key] !== "merged") : [];
  return waiting.length ? { text: `上游未合入：${names(waiting)}`, waiting: true } : { text: `依赖 ${names(issue.dependsOn)}`, waiting: false };
}

/** The one vocabulary for Issue kinds, wherever a kind is shown or chosen. */
export const typeLabel: Record<IssueType, string> = {
  smart_analysis: "分析",
  defect_fix: "缺陷修复",
  feature_development: "功能开发",
};

/** A work mode is an environment and a kind; each part keeps its own label, such as 正式 · 分析. */
export const workModeLabel = Object.fromEntries(
  ISSUE_WORK_MODES.map((mode) => {
    const scope = issueScopeForWorkMode(mode);
    return [mode, `${sharedConfig.defaults.environments[scope.environmentKind]} · ${typeLabel[scope.issueType]}`];
  }),
) as Record<IssueWorkMode, string>;

const workModeOptions = ISSUE_WORK_MODES.map((value) => ({ value, label: workModeLabel[value] }));

/** Issue and deployment environment keys name the environment kind; an unknown key has no kind-based rules. */
export function environmentKind(environmentKey: string): EnvironmentKind | undefined {
  return ENVIRONMENT_KINDS.find((kind) => kind === environmentKey);
}

type DeployedService = { deployments: ReadonlyArray<{ environmentKey: string }> };

/** Services with a deployment in the work mode's environment; Issue scope must match such a deployment. */
export function servicesForWorkMode<T extends DeployedService>(services: readonly T[], workMode: IssueWorkMode): T[] {
  const kind = issueScopeForWorkMode(workMode).environmentKind;
  return services.filter((service) => service.deployments.some((deployment) => deployment.environmentKey === kind));
}

/** Work modes the role may use and that at least one service is deployed for. */
export function availableWorkModes(role: UserRole | undefined, services: readonly DeployedService[]) {
  return workModeOptions.filter(({ value }) => canUseIssueWorkMode(role ?? "product", value) && servicesForWorkMode(services, value).length > 0);
}

/** People pickers show the name with the email when one is on record. */
export function personLabel(person: { name: string; email?: string | null | undefined }): string {
  return person.email ? `${person.name} · ${person.email}` : person.name;
}

const dateFormat = new Intl.DateTimeFormat(sharedConfig.regional.locale, {
  timeZone: sharedConfig.regional.timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const dateTimeFormat = new Intl.DateTimeFormat(sharedConfig.regional.locale, {
  timeZone: sharedConfig.regional.timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
/** Environments are addressed by key; the display name falls back to that key. */
export function environmentName(environments: ReadonlyArray<{ key: string; name: string }>, key: string): string {
  return environments.find((environment) => environment.key === key)?.name ?? key;
}

/** Dates and times display in the configured regional locale and time zone, not the browser's. */
export const localDate = (value: string | number | Date) => dateFormat.format(new Date(value));
export const localDateTime = (value: string | number | Date) => dateTimeFormat.format(new Date(value));

/** Callers that render long-lived rows pass a minute tick so the text does not freeze between samples. */
export function relativeTime(value: string, now = Date.now()): string {
  const elapsed = now - new Date(value).getTime();
  if (!Number.isFinite(elapsed)) return value;
  const minutes = Math.max(0, Math.floor(elapsed / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return dateFormat.format(new Date(value));
}

/**
 * Attachment names are stored verbatim from their external source (browser upload, DingTalk record cell
 * filename or application MCP caller); the application never renames them. Such sources can supply opaque
 * content-hash names for images, which say nothing to a reader, so those are labelled by position instead.
 * The stored name stays unchanged for download and preview.
 */
export function attachmentDisplayName(fileName: string, isImage: boolean, position: number): string {
  return isImage && /^[a-f0-9]{24,}\.[a-z0-9]+$/i.test(fileName) ? `图片附件 ${position}` : fileName;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
