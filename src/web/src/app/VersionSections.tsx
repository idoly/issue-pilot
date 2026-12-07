import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import type { JSX } from "@solidjs/web";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu";
import { Badge, Button, Modal } from "../ui";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { approveIssue, canApproveVersionChild, type IssueDetail, type IssueExecutionItem, type VersionMergeState } from "../data/client";
import { CheckCircle2, DotsThree, GitBranch, Plus } from "../ui/icons";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { orderVersionChildren, type IssueListResource } from "./issue-list";
import { dependencyHint, executionBadge, executionState, localDateTime, typeLabel, versionChildState, versionMergeLabel } from "./model";
import { VersionPushDialog, type VersionPushTarget } from "./VersionPushDialog";

/** Opens another Issue in place for an unmodified primary click and leaves other clicks to the browser. */
function IssueLink(props: { issueKey: string; label: string; title: string; class: string; onOpenIssue: ((issueKey: string) => void) | undefined; children: JSX.Element }) {
  return (
    <a
      class={props.class}
      href={`/?issue=${encodeURIComponent(props.issueKey)}`}
      aria-label={props.label}
      title={props.title}
      onClick={(event) => {
        if (props.onOpenIssue && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          props.onOpenIssue(props.issueKey);
        }
      }}
    >
      {props.children}
    </a>
  );
}

/**
 * Version facts in an Issue's details. A main Issue shows its branch per repository and its children, each with the
 * one action its state allows; a child shows its version, approval, dependencies and what merging it pushes. Merge
 * states come from the detail, the children and dependencies from the shared Issue list.
 */
export function VersionSections(props: {
  issue: IssueDetail;
  issueList: IssueListResource;
  onOpenIssue?: (issueKey: string) => void;
  onCreateChild: () => void;
  /** Refreshes the Issue detail and the shared list after an approval, merge or revert. */
  onUpdated: () => Promise<void>;
}) {
  const { currentUser } = useApplicationResources();
  const [approving, setApproving] = createSignal(false);
  const [approvalOpen, setApprovalOpen] = createSignal(false);
  const [approveError, setApproveError] = createSignal("");
  const [pushTarget, setPushTarget] = createSignal<VersionPushTarget>();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const isDeveloper = () => canUseIssueWorkMode(currentUser()?.role ?? "product", "development_feature");
  const merges = (): Readonly<Record<string, VersionMergeState>> | undefined => props.issue.version?.children;
  const branch = () => props.issue.version?.branch ?? "";
  // An approval names the content revision the user saw; a newer edit makes the server refuse it.
  const approve = async () => {
    const issue = props.issue;
    if (approving() || !canApproveVersionChild(currentUser()?.role)) return;
    setApproving(true);
    setApproveError("");
    try {
      await approveIssue(issue.id, issue.contentRevision);
      if (disposed) return;
      setApprovalOpen(false);
      try {
        await props.onUpdated();
      } catch {
        if (!disposed) setApproveError("已批准，但刷新工单失败；请刷新页面查看最新状态。");
      }
    } catch (error) {
      if (!disposed) setApproveError(errorText(error));
    } finally {
      if (!disposed) setApproving(false);
    }
  };
  const openPush = (issue: Pick<IssueExecutionItem, "id" | "title" | "contentRevision">, operation: VersionPushTarget["operation"]) =>
    setPushTarget({ key: issue.id, title: issue.title, operation, contentRevision: issue.contentRevision, ...(issue.id === props.issue.id ? { detail: props.issue } : {}) });
  const children = createMemo(() => orderVersionChildren(props.issueList.items().filter((item) => item.parentId === props.issue.id)));
  const siblings = createMemo(() => (props.issue.parentId ? props.issueList.items().filter((item) => item.parentId === props.issue.parentId) : []));
  const upstream = createMemo(() => props.issue.dependsOn.map((key) => ({ key, issue: props.issueList.summary(key) })));
  const downstream = createMemo(() => orderVersionChildren(siblings().filter((item) => item.dependsOn.includes(props.issue.id))));
  const parent = createMemo(() => (props.issue.parentId ? props.issueList.summary(props.issue.parentId) : undefined));
  const mayCreateChild = () => props.issue.status !== "resolved" && isDeveloper();
  const ownMerge = () => props.issue.version?.merge;
  const hasCommits = () => (ownMerge()?.repositories ?? []).some(({ state }) => state !== "unchanged");
  const merged = () => merges()?.[props.issue.id] === "merged";
  const approved = () => props.issue.approval?.state === "approved";
  return (
    <>
      <Show when={props.issue.versionName}>
        <section class="repository-band version-band" aria-labelledby="version-branches-title">
          <div class="band-title">
            <GitBranch size={16} />
            <h2 id="version-branches-title">版本分支</h2>
            <code class="version-branch-name">{branch()}</code>
          </div>
          <div class="version-branch-list">
            <For each={props.issue.version?.branches ?? []} fallback={<div class="empty-band">各仓库在首个子工单合入时创建</div>}>
              {(row) => (
                <div class="version-branch-row">
                  <span>{row.repository}</span>
                  <small class={row.created ? "created" : undefined}>{row.created ? `已创建 · ${row.merges} 次合入` : "首次合入时创建"}</small>
                </div>
              )}
            </For>
          </div>
        </section>
        <section class="repository-band version-band" aria-labelledby="version-children-title">
          <div class="band-title">
            <h2 id="version-children-title">子工单</h2>
            <span>{children().length}</span>
            <Show when={mayCreateChild()}>
              <Button class="version-band-action" size="small" type="text" icon={<Plus size={14} />} onClick={() => props.onCreateChild()}>
                新建子工单
              </Button>
            </Show>
          </div>
          <div class="version-issue-list">
            <For each={children()} fallback={<div class="empty-band">暂无子工单</div>}>
              {(child) => {
                const merge = () => merges()?.[child.id];
                const state = () => versionChildState(child, merge());
                const hint = createMemo(() => dependencyHint(child, props.issueList.summary, merges()));
                // One action per child, as on the child's own page: merge approved commits that are not fully merged,
                // revert a merged child, otherwise view it.
                const action = () => {
                  const state = merge();
                  if (!isDeveloper() || child.approval?.state !== "approved" || !state || state === "unchanged") return "view";
                  return state === "merged" ? "revert" : "merge";
                };
                return (
                  <div class="version-issue-row version-child-row">
                    <Badge status={executionBadge[executionState(child).key]} />
                    <span class="version-issue-name">
                      <IssueLink class="version-issue-link" issueKey={child.id} label={`打开子工单 ${child.id}`} title={child.title} onOpenIssue={props.onOpenIssue}>
                        {child.title}
                      </IssueLink>
                      <small class="version-issue-meta">
                        <span class="version-chip">{child.service.name}</span>
                        <span>{typeLabel[child.type]}</span>
                        <span>{child.assignee || "未分配"}</span>
                        <Show when={hint()}>{(value) => <span class={["version-dependency", { waiting: value().waiting }]}>{value().text}</span>}</Show>
                      </small>
                    </span>
                    <small class={`version-state ${state().tone}`}>{state().label}</small>
                    <span class="version-row-action">
                      <Show when={action() === "merge"}>
                        <Button size="small" aria-label={`合入 ${child.id}`} onClick={() => openPush(child, "merge")}>
                          合入
                        </Button>
                      </Show>
                      <Show when={action() === "revert"}>
                        <Menu>
                          <MenuTrigger class="ui-button ui-button-small version-more" aria-label={`更多操作 ${child.id}`}>
                            <DotsThree size={16} aria-hidden="true" />
                          </MenuTrigger>
                          <MenuContent class="app-menu" side="bottom" align="end" sideOffset={4}>
                            <MenuItem value="revert" onSelect={() => openPush(child, "revert")}>
                              撤回合入
                            </MenuItem>
                          </MenuContent>
                        </Menu>
                      </Show>
                      <Show when={action() === "view"}>
                        <Button size="small" type="text" aria-label={`查看 ${child.id}`} onClick={() => props.onOpenIssue?.(child.id)}>
                          查看
                        </Button>
                      </Show>
                    </span>
                  </div>
                );
              }}
            </For>
          </div>
        </section>
      </Show>
      <Show when={props.issue.parentId}>
        {(parentId) => (
          <section class="repository-band version-band" aria-labelledby="version-child-title">
            <div class="band-title">
              <GitBranch size={16} />
              <h2 id="version-child-title">版本</h2>
              <IssueLink class="version-parent-link" issueKey={parentId()} label={`打开所属版本 ${parentId()}`} title={parent()?.title ?? parentId()} onOpenIssue={props.onOpenIssue}>
                {parent()?.versionName ?? parentId()}
              </IssueLink>
            </div>
            <dl class="version-facts">
              <dt>批准</dt>
              <dd class={`version-approval ${props.issue.approval?.state ?? "pending"}`}>
                <Show
                  when={approved()}
                  fallback={<span>{props.issue.approval?.state === "stale" ? `${props.issue.approval.by ?? "未知用户"} 批准后内容有修改` : "尚未批准；批准前 Agent 只分析和提出方案"}</span>}
                >
                  <span>
                    <CheckCircle2 size={14} aria-hidden="true" /> {props.issue.approval?.by ?? "未知用户"}
                    <Show when={props.issue.approval?.at}>{(at) => <time datetime={at()}> {localDateTime(at())}</time>}</Show>
                  </span>
                </Show>
                <Show when={props.issue.status !== "resolved" && !approved() && canApproveVersionChild(currentUser()?.role)}>
                  <Button size="small" onClick={() => setApprovalOpen(true)}>
                    {props.issue.approval?.state === "stale" ? "重新批准" : "批准"}
                  </Button>
                </Show>
              </dd>
              <dt>依赖</dt>
              <dd class="version-dependency-list">
                <For each={upstream()} fallback={<span class="muted">无，可在「编辑工单」中添加</span>}>
                  {(row) => <DependencyRow issueKey={row.key} issue={row.issue} merge={merges()?.[row.key]} onOpenIssue={props.onOpenIssue} />}
                </For>
              </dd>
              <dt>被依赖</dt>
              <dd class="version-dependency-list">
                <For each={downstream()} fallback={<span class="muted">无</span>}>
                  {(issue) => <DependencyRow issueKey={issue.id} issue={issue} merge={merges()?.[issue.id]} onOpenIssue={props.onOpenIssue} />}
                </For>
              </dd>
              <dt>合入</dt>
              <dd class="version-merge-list">
                <For each={ownMerge()?.repositories ?? []} fallback={<span class="muted">代码准备后显示</span>}>
                  {(repository) => (
                    <div class="version-merge-row">
                      <span class="version-merge-repository">{repository.repository}</span>
                      <code title={repository.baseCommit ?? undefined}>
                        {repository.baseBranch}
                        {repository.baseCommit ? `@${repository.baseCommit.slice(0, 7)}` : ""}
                      </code>
                      <small>{repository.commits === null ? "提交数未知" : `${repository.commits} 个提交`}</small>
                      <small class={`version-state ${repository.state === "merged" ? "done" : repository.state === "unchanged" ? "" : "wait"}`}>{versionMergeLabel[repository.state]}</small>
                    </div>
                  )}
                </For>
              </dd>
            </dl>
            {/* With nothing committed the 合入 facts above already say so; no disabled button repeats it. */}
            <Show when={isDeveloper() && branch() && (merged() || hasCommits())}>
              <div class="version-actions">
                <Show
                  when={merged()}
                  fallback={
                    <>
                      <Button type="primary" disabled={!approved()} onClick={() => openPush(props.issue, "merge")}>
                        合入 {branch()}
                      </Button>
                      <Show when={!approved()}>
                        <small class="muted">批准当前内容后才能合入</small>
                      </Show>
                    </>
                  }
                >
                  <Button onClick={() => openPush(props.issue, "revert")}>撤回</Button>
                </Show>
              </div>
            </Show>
            <Show when={approveError() && !approvalOpen()}>
              <div class="workspace-error" role="alert">
                {approveError()}
              </div>
            </Show>
          </section>
        )}
      </Show>
      <Modal
        open={approvalOpen()}
        title={props.issue.approval?.state === "stale" ? "重新批准子工单" : "批准子工单"}
        okText="批准"
        confirmLoading={approving()}
        onOk={() => void approve()}
        onCancel={() => setApprovalOpen(false)}
      >
        <p class="version-push-note">批准当前的标题、描述和附件。批准后 Agent 按内容修改代码，开发人员可以合入版本分支；之后修改这些内容需要重新批准。</p>
        <Show when={approveError()}>
          <div class="workspace-error" role="alert">
            {approveError()}
          </div>
        </Show>
      </Modal>
      <VersionPushDialog target={pushTarget()} branch={branch()} onClose={() => setPushTarget(undefined)} onPushed={props.onUpdated} />
    </>
  );
}

function DependencyRow(props: { issueKey: string; issue: IssueExecutionItem | undefined; merge: VersionMergeState | undefined; onOpenIssue: ((issueKey: string) => void) | undefined }) {
  const state = () => (props.issue ? versionChildState(props.issue, props.merge) : { label: "未知", tone: "wait" as const });
  return (
    <div class="version-dependency-row">
      <IssueLink class="version-issue-link" issueKey={props.issueKey} label={`打开工单 ${props.issueKey}`} title={props.issue?.title ?? props.issueKey} onOpenIssue={props.onOpenIssue}>
        {props.issue?.title ?? props.issueKey}
      </IssueLink>
      <small class={`version-state ${state().tone}`}>{state().label}</small>
    </div>
  );
}
