import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import type { JSX } from "@solidjs/web";
import { Badge, Button } from "../ui";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { approveIssue, canApproveVersionChild, versionBranchName, type IssueDetail, type IssueExecutionItem } from "../data/client";
import { CheckCircle2, GitBranch, Plus } from "../ui/icons";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { orderVersionChildren, type IssueListResource } from "./issue-list";
import { dependencyHint, executionBadge, executionState, localDate, versionChildState } from "./model";

type ApprovalTarget = Pick<IssueExecutionItem, "id" | "status" | "contentRevision" | "approval">;

const needsApproval = (issue: ApprovalTarget) => issue.status !== "resolved" && (issue.approval?.state === "pending" || issue.approval?.state === "stale");
const approverText = (approval: NonNullable<IssueExecutionItem["approval"]>) => `${approval.by ?? approval.bySubject ?? "未知用户"}${approval.at ? ` ${localDate(approval.at)}` : ""}`;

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
 * Version facts in an Issue's details: a main Issue lists its branches and children, a child shows its version,
 * approval and dependencies. Children and dependencies come from the shared Issue list.
 */
export function VersionSections(props: {
  issue: IssueDetail;
  issueList: IssueListResource;
  onOpenIssue?: (issueKey: string) => void;
  onCreateChild: () => void;
  /** Refreshes the Issue detail and the shared list after an approval. */
  onUpdated: () => Promise<void>;
}) {
  const { currentUser } = useApplicationResources();
  const [approving, setApproving] = createSignal<string[]>([]);
  const [approveError, setApproveError] = createSignal("");
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const mayApprove = () => canApproveVersionChild(currentUser()?.role);
  // An approval names the content revision the user saw; a newer edit makes the server refuse it.
  const approve = async (issue: ApprovalTarget) => {
    if (approving().includes(issue.id) || !mayApprove()) return;
    setApproving((keys) => [...keys, issue.id]);
    setApproveError("");
    try {
      await approveIssue(issue.id, issue.contentRevision);
      if (disposed) return;
      try {
        await props.onUpdated();
      } catch {
        if (!disposed) setApproveError("已批准，但刷新工单失败；请刷新页面查看最新状态。");
      }
    } catch (error) {
      if (!disposed) setApproveError(errorText(error));
    } finally {
      if (!disposed) setApproving((keys) => keys.filter((key) => key !== issue.id));
    }
  };
  const children = createMemo(() => orderVersionChildren(props.issueList.items().filter((item) => item.parentId === props.issue.id)));
  const siblings = createMemo(() => (props.issue.parentId ? props.issueList.items().filter((item) => item.parentId === props.issue.parentId) : []));
  const upstream = createMemo(() => props.issue.dependsOn.map((key) => ({ key, issue: props.issueList.summary(key) })));
  const downstream = createMemo(() => orderVersionChildren(siblings().filter((item) => item.dependsOn.includes(props.issue.id))));
  const parent = createMemo(() => (props.issue.parentId ? props.issueList.summary(props.issue.parentId) : undefined));
  const versionServices = () => [props.issue.service, ...props.issue.collaboratingServices];
  const releaseBranch = () => versionBranchName(props.issue.versionName ?? "");
  // Children are development Issues on the version's release branch, which exists once the main Issue is prepared.
  const mayCreateChild = () => props.issue.status !== "resolved" && canUseIssueWorkMode(currentUser()?.role ?? "product", "development_feature");
  const errorBanner = () => (
    <Show when={approveError()}>
      <div class="workspace-error" role="alert">
        {approveError()}
      </div>
    </Show>
  );
  return (
    <>
      <Show when={props.issue.versionName}>
        {(versionName) => (
          <>
            <section class="repository-band version-band" aria-labelledby="version-title">
              <div class="band-title">
                <GitBranch size={16} />
                <h2 id="version-title">版本</h2>
              </div>
              <dl class="version-facts">
                <dt>版本号</dt>
                <dd>
                  <strong>{versionName()}</strong>
                </dd>
                <dt>服务</dt>
                <dd>
                  {versionServices()
                    .map((service) => service.name)
                    .join(" + ")}
                </dd>
                <dt>分支</dt>
                <dd class="version-branches">
                  <For
                    each={props.issue.repositories}
                    fallback={
                      <span class="version-branch">
                        <code>{releaseBranch()}</code>
                        <small>未准备</small>
                      </span>
                    }
                  >
                    {(repository) => (
                      <span class="version-branch" title={repository.url}>
                        <span>{repository.name}</span>
                        <code>{repository.workingBranch ?? releaseBranch()}</code>
                        <Show when={!repository.workingBranch}>
                          <small>未准备</small>
                        </Show>
                      </span>
                    )}
                  </For>
                </dd>
              </dl>
            </section>
            <section class="repository-band version-band" aria-labelledby="version-children-title">
              <div class="band-title">
                <h2 id="version-children-title">子工单</h2>
                <span>{children().length}</span>
                <Show when={mayCreateChild()}>
                  <Button
                    class="version-band-action"
                    size="small"
                    type="text"
                    icon={<Plus size={14} />}
                    disabled={!props.issue.repositories.length}
                    title={props.issue.repositories.length ? undefined : "主工单准备版本分支后才能新建子工单"}
                    onClick={() => props.onCreateChild()}
                  >
                    新建子工单
                  </Button>
                </Show>
              </div>
              <div class="version-issue-list">
                <For each={children()} fallback={<div class="empty-band">{props.issue.repositories.length ? "暂无子工单" : "暂无子工单；主工单准备并推送版本分支后才能新建。"}</div>}>
                  {(child) => {
                    const hint = createMemo(() => dependencyHint(child, props.issueList.summary));
                    return (
                      <div class="version-issue-row">
                        <Badge status={executionBadge[executionState(child).key]} />
                        <span class="version-issue-name">
                          <IssueLink class="version-issue-link" issueKey={child.id} label={`打开子工单 ${child.id}`} title={child.title} onOpenIssue={props.onOpenIssue}>
                            {child.title}
                          </IssueLink>
                          <small class="version-issue-meta">
                            <span class="version-chip">{child.service.name}</span>
                            <Show when={hint()}>{(value) => <span class={["version-dependency", { waiting: value().waiting }]}>{value().text}</span>}</Show>
                          </small>
                        </span>
                        <Show
                          when={needsApproval(child) && mayApprove()}
                          fallback={
                            <small class={`version-state ${versionChildState(child).tone}`}>
                              {child.approval?.state === "approved" && child.status !== "resolved" ? `${approverText(child.approval)} 批准` : versionChildState(child).label}
                            </small>
                          }
                        >
                          <Button
                            size="small"
                            loading={approving().includes(child.id)}
                            aria-label={`${child.approval?.state === "stale" ? "重新批准" : "批准"} ${child.id}`}
                            onClick={() => void approve(child)}
                          >
                            {child.approval?.state === "stale" ? "重新批准" : "批准"}
                          </Button>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
              {errorBanner()}
            </section>
          </>
        )}
      </Show>
      <Show when={props.issue.parentId}>
        {(parentId) => (
          <>
            <section class="repository-band version-band" aria-labelledby="version-parent-title">
              <div class="band-title">
                <GitBranch size={16} />
                <h2 id="version-parent-title">所属版本</h2>
              </div>
              <IssueLink class="related-issue-row version-parent-link" issueKey={parentId()} label={`打开所属版本 ${parentId()}`} title={parent()?.title ?? parentId()} onOpenIssue={props.onOpenIssue}>
                <span class="version-parent-name">{parent()?.versionName ?? "版本"}</span>
                <strong>{parentId()}</strong>
                <Show when={parent()?.versionName}>{(name) => <small>基线 {versionBranchName(name())}</small>}</Show>
              </IssueLink>
            </section>
            <section class="repository-band version-band" aria-labelledby="version-approval-title">
              <div class="band-title">
                <CheckCircle2 size={16} />
                <h2 id="version-approval-title">批准</h2>
              </div>
              <div class={`version-approval ${props.issue.approval?.state ?? "pending"}`}>
                <span>
                  {props.issue.approval?.state === "approved"
                    ? `${approverText(props.issue.approval)} 批准了当前内容。`
                    : props.issue.approval?.state === "stale"
                      ? `${approverText(props.issue.approval)} 批准过，之后内容又修改过，需要重新批准。`
                      : "尚未批准；批准前 Agent 只分析和提出方案，不改代码。"}
                </span>
                <Show when={needsApproval(props.issue) && mayApprove()}>
                  <Button size="small" type="primary" loading={approving().includes(props.issue.id)} onClick={() => void approve(props.issue)}>
                    批准当前内容
                  </Button>
                </Show>
              </div>
              {errorBanner()}
            </section>
            <section class="repository-band version-band" aria-labelledby="version-dependencies-title">
              <div class="band-title">
                <h2 id="version-dependencies-title">依赖于</h2>
                <span>{upstream().length}</span>
              </div>
              <div class="version-issue-list">
                <For each={upstream()} fallback={<div class="empty-band">没有依赖，可在「编辑工单」中添加</div>}>
                  {(row) => <DependencyRow issueKey={row.key} issue={row.issue} onOpenIssue={props.onOpenIssue} />}
                </For>
              </div>
              <div class="band-title version-subtitle">
                <h2>被依赖</h2>
                <span>{downstream().length}</span>
              </div>
              <div class="version-issue-list">
                <For each={downstream()} fallback={<div class="empty-band">没有子工单依赖它</div>}>
                  {(issue) => <DependencyRow issueKey={issue.id} issue={issue} onOpenIssue={props.onOpenIssue} />}
                </For>
              </div>
            </section>
          </>
        )}
      </Show>
    </>
  );
}

function DependencyRow(props: { issueKey: string; issue: IssueExecutionItem | undefined; onOpenIssue: ((issueKey: string) => void) | undefined }) {
  return (
    <div class="version-issue-row">
      <Show when={props.issue} fallback={<Badge status="default" />}>
        {(issue) => <Badge status={executionBadge[executionState(issue()).key]} />}
      </Show>
      <span class="version-issue-name">
        <IssueLink class="version-issue-link" issueKey={props.issueKey} label={`打开工单 ${props.issueKey}`} title={props.issue?.title ?? props.issueKey} onOpenIssue={props.onOpenIssue}>
          {props.issue?.title ?? props.issueKey}
        </IssueLink>
        <small class="version-issue-meta issue-key">{props.issueKey}</small>
      </span>
      <small class={`version-state ${props.issue ? versionChildState(props.issue).tone : "wait"}`}>{props.issue ? versionChildState(props.issue).label : "未知"}</small>
    </div>
  );
}
