import { Badge, Button, Tag } from "../ui";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import type { JSX } from "@solidjs/web";
import { canUseIssueWorkMode, canWriteIssueCode, issueWorkMode } from "../../../domain/contracts";
import { CheckCircle2, Code2, Download, Eye, GitBranch, Organization, MessageSquare, Paperclip, Pencil, Plus, RefreshCw } from "../ui/icons";
import { canChangeIssueScope, canModifyIssueCode, attachmentUrl, isIssueActive, relatedIssueUpdateRefusal, retryIssue, updateIssueStatus, type IssueDetail } from "../data/client";
import { IssueSessionControls } from "./IssueSessionControls";
import { IssueFiles } from "./IssueFiles";
import { IssueMarkdown } from "./IssueMarkdown";
import { useApplicationResources } from "./ApplicationResources";
import { AttachmentPreview } from "./AttachmentPreview";
import { CreateIssueDialog, type CreateIssuePreset } from "./CreateIssueDialog";
import { FollowUpDialog } from "./FollowUpDialog";
import { IssueEditDialog } from "./IssueEditDialog";
import { ScopeTransitionDialog } from "./ScopeTransitionDialog";
import { VersionSections } from "./VersionSections";

import { attachmentPreviewKind } from "./file-preview";
import { errorText } from "./error-text";
import type { IssueListResource } from "./issue-list";
import {
  attachmentDisplayName,
  environmentKind,
  environmentName,
  executionBadge,
  executionState,
  fileSize,
  localDateTime,
  priorityColor,
  relativeTime,
  servicesForWorkMode,
  typeLabel,
  versionStatus,
  workModeLabel,
} from "./model";

type IssueAttachment = IssueDetail["attachments"][number];

function IssueFileRow(props: { fileName: string; label?: string; thumbnail?: string | undefined; detail: string; href: string; icon: JSX.Element; onPreview: (() => void) | undefined }) {
  const [thumbnailFailed, setThumbnailFailed] = createSignal(false);
  return (
    <div class={`issue-attachment-row${props.thumbnail ? " has-thumbnail" : ""}`} title={props.fileName}>
      <Show when={props.thumbnail && !thumbnailFailed()} fallback={props.icon}>
        <button type="button" class="attachment-thumbnail" aria-label={`预览缩略图 ${props.fileName}`} onClick={props.onPreview}>
          <img src={props.thumbnail} alt="" loading="lazy" decoding="async" onError={() => setThumbnailFailed(true)} />
        </button>
      </Show>
      <Show
        when={props.onPreview}
        fallback={
          <span class="attachment-file-info">
            <strong>{props.label ?? props.fileName}</strong>
            <small>{props.detail} · 仅下载</small>
          </span>
        }
      >
        <button type="button" class="attachment-preview-trigger" aria-label={`预览 ${props.fileName}`} onClick={props.onPreview}>
          <span class="attachment-file-info">
            <strong>{props.label ?? props.fileName}</strong>
            <small>{props.detail}</small>
          </span>
          <Eye size={15} />
        </button>
      </Show>
      <a class="attachment-download-link" href={props.href} download={props.fileName} title={`下载 ${props.fileName}`} aria-label={`下载 ${props.fileName}`}>
        <Download size={15} />
      </a>
    </div>
  );
}

export function IssueWorkspace(props: {
  issue: IssueDetail;
  /** The shared Issue list supplies related-Issue candidates. */
  issueList: IssueListResource;
  elementRef?: (element: HTMLElement) => void;
  hidden?: boolean;
  sourcePanel?: boolean;
  sourcePanelOpen?: boolean;
  /** Opens the code browser, at one repository when given. */
  onOpenSource: (repository?: string) => void;
  onUpdated: () => Promise<void>;
  onOpenIssue?: (issueKey: string) => void;
  /** Opens an Issue created from this one, a production follow-up or a version child. */
  onCreatedFollowUp: (issueKey: string) => void;
  onEditDirtyChange?: (dirty: boolean) => void;
}) {
  const { catalog, currentUser } = useApplicationResources();
  const [editOpen, setEditOpen] = createSignal(false);
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");
  const [statusSaving, setStatusSaving] = createSignal(false);
  const [statusCommittedAt, setStatusCommittedAt] = createSignal<string>();
  const [statusError, setStatusError] = createSignal("");
  const [scopeOpen, setScopeOpen] = createSignal(false);
  const [followUpOpen, setFollowUpOpen] = createSignal(false);
  let openFollowUp: (() => void) | undefined, openScope: (() => void) | undefined, openEdit: ((issue: IssueDetail) => void) | undefined, openCreate: ((preset?: CreateIssuePreset) => void) | undefined;
  const [previewAttachment, setPreviewAttachment] = createSignal<IssueAttachment | null>(null);
  const [descriptionExpanded, setDescriptionExpanded] = createSignal(false);
  const descriptionNeedsCollapse = () => props.issue.description.length > 180 || props.issue.description.split("\n").length > 4;
  const issueKind = () => environmentKind(props.issue.environmentKey);
  // Active work conflicts with edits and related-Issue changes even when the server's rules pass.
  const issueActive = () => isIssueActive({ agentRunning: props.issue.agentRunning, workspaceStatus: props.issue.workspace.status });
  let issueGeneration = 0;
  onCleanup(() => {
    issueGeneration++;
  });
  // A detail refresh preserves dialogs; a new Issue, subject or role disposes the old drafts and request handlers.
  const dialogContext = createMemo(() => JSON.stringify([props.issue.id, currentUser()?.subject, currentUser()?.role]));
  createEffect(dialogContext, (_context, previous) => {
    if (!previous) return;
    issueGeneration += 1;
    setEditOpen(false);
    setRetrying(false);
    setRetryError("");
    setStatusSaving(false);
    setStatusCommittedAt(undefined);
    setStatusError("");
    setScopeOpen(false);
    setFollowUpOpen(false);
    setPreviewAttachment(null);
    setDescriptionExpanded(false);
  });
  const mayRunAgent = () => canWriteIssueCode(currentUser(), environmentKind(props.issue.environmentKey));
  const retry = async () => {
    if (!mayRunAgent()) return;
    const issueId = props.issue.id;
    const generation = issueGeneration;
    setRetrying(true);
    setRetryError("");
    try {
      await retryIssue(issueId);
      if (issueGeneration === generation) await props.onUpdated();
    } catch (error) {
      if (issueGeneration === generation) setRetryError(errorText(error));
    } finally {
      if (issueGeneration === generation) setRetrying(false);
    }
  };
  const changeStatus = async (status: "open" | "resolved") => {
    const issueId = props.issue.id;
    const generation = issueGeneration;
    const revision = props.issue.revision;
    if (statusSaving() || revision === statusCommittedAt()) return;
    setStatusSaving(true);
    setStatusError("");
    try {
      await updateIssueStatus(issueId, status);
      if (issueGeneration !== generation) return;
      setStatusCommittedAt(revision);
      try {
        await props.onUpdated();
      } catch {
        if (issueGeneration === generation) setStatusError("状态已更新，但刷新工单失败；请刷新页面查看最新状态。");
      }
    } catch (error) {
      if (issueGeneration !== generation) return;
      if (!(error instanceof Error && error.message === "invalid_issue_status_transition")) {
        setStatusError(errorText(error));
        return;
      }
      try {
        await props.onUpdated();
        if (issueGeneration === generation && props.issue.status !== status) setStatusError("工单状态已变化，请按最新状态操作。");
      } catch {
        if (issueGeneration === generation) setStatusError("工单状态已变化，请刷新页面查看最新状态。");
      }
    } finally {
      if (issueGeneration === generation) setStatusSaving(false);
    }
  };
  const productionServices = createMemo(() => servicesForWorkMode(catalog().services, "production_analysis"));
  // A UI rule without a server counterpart: follow-ups read the development Issue's committed snapshot.
  const canCreateFollowUp = () =>
    canModifyIssueCode(issueKind() ?? "prod") &&
    !props.issue.agentRunning &&
    ["ready", "stopped"].includes(props.issue.workspace.status) &&
    props.issue.workspace.sourceAvailable &&
    productionServices().length > 0;
  const relatedRefusal = (onlyRemoves = false) => relatedIssueUpdateRefusal(props.issue, { onlyRemoves });
  // Resolved Issues hide the editor; a missing runtime view still permits detaching existing relations.
  const canEditRelatedIssues = () => relatedRefusal() !== "related_issue_update_not_allowed";
  const canChangeScope = () => {
    const kind = issueKind();
    if (kind === undefined) return false;
    // Code-changing Issues can only stay in their own work mode, which the preflight rejects for roles
    // that cannot use it; do not offer an action that can only fail.
    const mode = issueWorkMode(kind, props.issue.type);
    if (mode !== undefined && !canUseIssueWorkMode(currentUser()?.role ?? "product", mode)) return false;
    return canChangeIssueScope({
      environmentKind: kind,
      status: props.issue.status,
      workspaceStatus: props.issue.workspace.status,
      agentRunning: props.issue.agentRunning,
      inVersion: Boolean(props.issue.versionName || props.issue.parentId),
    });
  };
  const branchName = () => props.issue.repositories[0]?.workingBranch ?? props.issue.repositories[0]?.baseBranch ?? "-";
  // A version's main Issue plans and completes the version; it has no code band and its children carry the branches.
  const isVersion = () => Boolean(props.issue.versionName);
  const headerState = () => (isVersion() ? versionStatus(props.issue) : executionState(props.issue));
  const unresolvedChildren = createMemo(() => props.issueList.items().filter((item) => item.parentId === props.issue.id && item.status !== "resolved").length);
  // A version that never ran a round starts from the conversation, not from a retry.
  const offersRetry = () => mayRunAgent() && props.issue.workspace.retryable && !(isVersion() && props.issue.workspace.status === "not_created");
  return (
    <section ref={props.elementRef} class={`issue-workspace ip-scrollbar${props.sourcePanel ? ` source-detail-panel${props.sourcePanelOpen ? " details-open" : ""}` : ""}`} hidden={props.hidden}>
      <header class="issue-header">
        <div class="issue-heading">
          <div class="issue-heading-meta">
            <span>{props.issue.id}</span>
            <Tag color={priorityColor[props.issue.priority]}>{props.issue.priority.toUpperCase()}</Tag>
            <Tag>{isVersion() ? "版本" : typeLabel[props.issue.type]}</Tag>
            <Badge status={executionBadge[headerState().key]} text={headerState().label} />
          </div>
          <h1>{props.issue.title}</h1>
          <Show when={props.issue.description.trim()}>
            <div class={`issue-description${descriptionNeedsCollapse() ? " collapsible" : ""}${descriptionExpanded() ? " expanded" : ""}`}>
              <div class="issue-description-content">
                <IssueMarkdown issue={props.issue} source={props.issue.description} />
              </div>
              <Show when={descriptionNeedsCollapse()}>
                <button type="button" class="issue-description-toggle" aria-expanded={descriptionExpanded() ? "true" : "false"} onClick={() => setDescriptionExpanded((expanded) => !expanded)}>
                  {descriptionExpanded() ? "收起描述" : "展开完整描述"}
                </button>
              </Show>
            </div>
          </Show>
          <dl class="issue-facts">
            <dt>范围</dt>
            <dd>
              {props.issue.service.name} · {environmentName(catalog().environments, props.issue.environmentKey)}
            </dd>
            <dt>处理人</dt>
            <dd>{props.issue.assignee || "未分配"}</dd>
            <dt>报告人</dt>
            <dd title={localDateTime(props.issue.createdAt)}>
              {props.issue.reporter?.name || props.issue.reporterSubject} · {relativeTime(props.issue.createdAt, Date.now())}
            </dd>
          </dl>
        </div>
        <div class="issue-actions">
          <Show when={props.issue.status === "pending" && !isVersion()}>
            <Button
              class="issue-status-action"
              type="primary"
              icon={<CheckCircle2 size={15} />}
              loading={statusSaving()}
              disabled={props.issue.revision === statusCommittedAt()}
              onClick={() => {
                void changeStatus("resolved");
              }}
            >
              确认解决
            </Button>
          </Show>
          <Show when={isVersion() && props.issue.status !== "resolved"}>
            <Button
              class="issue-status-action"
              type="primary"
              icon={<CheckCircle2 size={15} />}
              loading={statusSaving()}
              disabled={props.issue.revision === statusCommittedAt() || unresolvedChildren() > 0}
              aria-describedby={unresolvedChildren() > 0 ? "version-completion-reason" : undefined}
              onClick={() => {
                void changeStatus("resolved");
              }}
            >
              完成版本
            </Button>
            <Show when={unresolvedChildren() > 0}>
              <small id="version-completion-reason" class="issue-action-reason">
                {unresolvedChildren()} 个子工单未解决
              </small>
            </Show>
          </Show>
          <Show when={props.issue.status === "resolved"}>
            <Button
              class="issue-status-action"
              icon={<RefreshCw size={15} />}
              loading={statusSaving()}
              disabled={props.issue.revision === statusCommittedAt()}
              onClick={() => {
                void changeStatus("open");
              }}
            >
              重新打开
            </Button>
          </Show>
          <Show when={offersRetry() && props.issue.status !== "resolved" && props.issue.status !== "pending"}>
            <Button
              class="issue-status-action"
              icon={<RefreshCw size={15} />}
              loading={retrying()}
              onClick={() => {
                void retry();
              }}
            >
              {props.issue.workspace.status === "ready" ? "继续处理" : "重试处理"}
            </Button>
          </Show>
          <div class="issue-secondary-actions">
            <Show when={canCreateFollowUp()}>
              <Button
                icon={<Plus size={15} />}
                onClick={() => {
                  openFollowUp?.();
                  setFollowUpOpen(true);
                }}
              >
                创建正式跟进
              </Button>
            </Show>
            <Show when={canChangeScope()}>
              <Button
                icon={<GitBranch size={15} />}
                onClick={() => {
                  openScope?.();
                  setScopeOpen(true);
                }}
              >
                变更处理范围
              </Button>
            </Show>
            <Show when={offersRetry() && props.issue.status === "pending"}>
              <Button
                icon={<RefreshCw size={15} />}
                loading={retrying()}
                onClick={() => {
                  void retry();
                }}
              >
                {props.issue.workspace.status === "ready" ? "继续处理" : "重试处理"}
              </Button>
            </Show>
            <Show when={props.issue.status !== "resolved"}>
              <Button
                icon={<Pencil size={15} />}
                disabled={issueActive()}
                onClick={() => {
                  openEdit?.(props.issue);
                  setEditOpen(true);
                }}
              >
                编辑工单
              </Button>
            </Show>
            <IssueSessionControls issue={props.issue} />
          </div>
        </div>
      </header>

      <Show when={retryError()}>
        <div class="workspace-error" role="alert">
          {retryError()}
        </div>
      </Show>
      <Show when={statusError()}>
        <div class="workspace-error" role="alert">
          {statusError()}
        </div>
      </Show>
      <Show when={props.issue.workspace.lastError}>
        <div class="workspace-error" role="alert">
          {errorText(props.issue.workspace.lastError)}
        </div>
      </Show>
      <section class="attachment-band issue-attachments" aria-labelledby="attachments-title">
        <div class="band-title">
          <Paperclip size={16} />
          <h2 id="attachments-title">附件</h2>
          <span>{props.issue.attachments.length}</span>
        </div>
        <div class="issue-attachment-list">
          <For each={props.issue.attachments} fallback={<div class="empty-band">暂无附件</div>}>
            {(attachment, index) => {
              const kind = attachmentPreviewKind(attachment);
              return (
                <IssueFileRow
                  fileName={attachment.fileName}
                  label={attachmentDisplayName(attachment.fileName, kind === "image", index() + 1)}
                  thumbnail={kind === "image" ? attachmentUrl(props.issue.id, attachment.id) : undefined}
                  detail={`${kind === "image" ? attachment.mediaType.slice(6).toUpperCase() : attachment.mediaType} · ${fileSize(attachment.size)}`}
                  href={attachmentUrl(props.issue.id, attachment.id)}
                  icon={<Paperclip size={15} />}
                  onPreview={kind === "unsupported" ? undefined : () => setPreviewAttachment(attachment)}
                />
              );
            }}
          </For>
        </div>
      </section>
      <Show keyed when={dialogContext()}>
        <VersionSections
          issue={props.issue}
          issueList={props.issueList}
          onOpenIssue={props.onOpenIssue}
          onUpdated={props.onUpdated}
          onCreateChild={() => openCreate?.({ kind: "child", parent: props.issue })}
        />
      </Show>
      <Show when={canEditRelatedIssues() || props.issue.relatedIssues.length}>
        <section class="repository-band" aria-labelledby="related-issues-title">
          <div class="band-title">
            <MessageSquare size={16} />
            <h2 id="related-issues-title">关联工单</h2>
            <span>{props.issue.relatedIssues.length}</span>
          </div>
          <div class="related-issue-list">
            <For each={props.issue.relatedIssues} fallback={<div class="empty-band">暂无关联工单，可在「编辑工单」中添加</div>}>
              {(relatedIssue) => {
                const assignee = relatedIssue.assignee || relatedIssue.assigneeSubject || "未分配";
                const environment = () => environmentName(catalog().environments, relatedIssue.environmentKey);
                return (
                  <a
                    class="related-issue-row"
                    href={`/?issue=${encodeURIComponent(relatedIssue.id)}`}
                    aria-label={`打开关联工单 ${relatedIssue.id}`}
                    title={relatedIssue.title}
                    onClick={(event) => {
                      if (props.onOpenIssue && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                        event.preventDefault();
                        props.onOpenIssue(relatedIssue.id);
                      }
                    }}
                  >
                    <strong>{relatedIssue.id}</strong>
                    <small class="related-issue-assignee">{assignee}</small>
                    <Badge status={executionBadge[executionState(relatedIssue).key]} text={executionState(relatedIssue).label} />
                    <small class="related-issue-service">{relatedIssue.service.name}</small>
                    <small class="related-issue-environment">{environment()}</small>
                  </a>
                );
              }}
            </For>
          </div>
        </section>
      </Show>
      <Show when={props.issue.collaboratingServices.length && !isVersion()}>
        <section class="repository-band" aria-label="协作服务">
          <div class="band-title">
            <Organization size={16} />
            <h2>协作服务</h2>
          </div>
          <div class="capability-labels">
            <For each={props.issue.collaboratingServices}>{(service) => <code>{service.name}</code>}</For>
          </div>
        </section>
      </Show>
      <Show when={props.issue.scopeTransitions.length}>
        <section class="repository-band" aria-labelledby="scope-history-title">
          <div class="band-title">
            <h2 id="scope-history-title">处理历史</h2>
            <span>{props.issue.scopeTransitions.length}</span>
          </div>
          <div class="issue-attachment-list">
            <For each={props.issue.scopeTransitions}>
              {(transition) => (
                <div class="issue-attachment-row scope-history-row">
                  <span>
                    <strong>
                      {transition.from.service.name} · {workModeLabel[transition.from.workMode]} → {transition.to.service.name} · {workModeLabel[transition.to.workMode]}
                    </strong>
                    <small class="scope-history-meta">
                      <span>{transition.actor.name}</span>
                      <time datetime={transition.createdAt}>{localDateTime(transition.createdAt)}</time>
                      <span>
                        保留 {transition.repositories.retained.length} / 新增 {transition.repositories.added.length} / 移除 {transition.repositories.removed.length}
                      </span>
                    </small>
                  </span>
                </div>
              )}
            </For>
          </div>
        </section>
      </Show>
      {/* Repositories are recorded when the code is prepared; until then there is no branch to show. */}
      <Show when={!isVersion() && props.issue.repositories.length}>
        <section class="repository-band" aria-labelledby="repositories-title">
          <div class="band-title">
            <GitBranch size={16} />
            <h2 id="repositories-title">代码分支</h2>
          </div>
          <div class="issue-branch-row">
            <Show when={props.issue.parentId} fallback={<code title={branchName()}>{branchName()}</code>}>
              {/* A version child records its baseline per repository: the version branch where origin had it, production elsewhere. */}
              <span class="issue-branch-list">
                <For each={props.issue.repositories}>
                  {(repository) => (
                    <span class="issue-branch-entry">
                      <span>{repository.name}</span>
                      <code title={`${repository.baseBranch} → ${repository.workingBranch ?? repository.baseBranch}`}>
                        {repository.baseBranch} → {repository.workingBranch ?? repository.baseBranch}
                      </code>
                    </span>
                  )}
                </For>
              </span>
            </Show>
            <Show when={props.issue.workspace.sourceAvailable && !props.sourcePanel}>
              <Button class="icon-button" type="text" shape="circle" icon={<Code2 size={15} />} title="浏览工单代码" aria-label="浏览工单代码" onClick={() => props.onOpenSource()} />
            </Show>
          </div>
        </section>
      </Show>

      <Show when={props.issue.workingDirectory}>
        <IssueFiles issue={props.issue} hidden={props.hidden} onOpenRepository={props.issue.workspace.sourceAvailable ? (name) => props.onOpenSource(name) : undefined} />
      </Show>
      <AttachmentPreview issueKey={props.issue.id} attachment={previewAttachment()} onClose={() => setPreviewAttachment(null)} />
      <Show keyed when={dialogContext()}>
        <FollowUpDialog issue={props.issue} open={followUpOpen()} register={(open) => (openFollowUp = open)} onClose={() => setFollowUpOpen(false)} onCreated={props.onCreatedFollowUp} />
        <ScopeTransitionDialog issue={props.issue} open={scopeOpen()} register={(open) => (openScope = open)} onClose={() => setScopeOpen(false)} onApplied={props.onUpdated} />
        <CreateIssueDialog
          userSubject={currentUser()?.subject ?? ""}
          issueList={props.issueList}
          register={(open) => (openCreate = open)}
          onCreated={(created) => {
            props.issueList.created(created);
            props.onCreatedFollowUp(created.id);
          }}
        />
        <IssueEditDialog
          issue={props.issue}
          issueList={props.issueList}
          open={editOpen()}
          register={(open) => (openEdit = open)}
          onClose={() => setEditOpen(false)}
          onSaved={props.onUpdated}
          onDirtyChange={props.onEditDirtyChange}
        />
      </Show>
    </section>
  );
}
