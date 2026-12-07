import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import { Modal, Tag } from "../ui";
import { getIssue, mergeVersionChild, RequestError, revertVersionChild, type IssueDetail, type IssueVersion, type VersionPushOutcome } from "../data/client";
import { createLatestTask } from "../data/latest";
import { errorText } from "./error-text";
import { versionMergeLabel } from "./model";

/** A merge or revert the user asked for: the child and, for a merge, the content revision they saw approved. */
export interface VersionPushTarget {
  key: string;
  title: string;
  operation: "merge" | "revert";
  contentRevision: number;
  /** The child's detail when the caller already has it; otherwise the dialog reads it. */
  detail?: IssueDetail;
}

const pushErrors = { issue_content_changed: "子工单内容已更新，请查看并重新批准后再合入。" } as const;

/**
 * Confirms merging a version child into its version branch, or reverting its merges, and reports what landed. A
 * partial failure keeps the dialog open: retrying sends the same request, and the server skips what already landed.
 * The host disposes it with the Issue, user or role, so a late response never reports into another context.
 */
export function VersionPushDialog(props: { target: VersionPushTarget | undefined; branch: string; onClose: () => void; onPushed: () => Promise<void> }) {
  const [facts, setFacts] = createSignal<IssueVersion["merge"]>();
  const [loadError, setLoadError] = createSignal("");
  const [pushing, setPushing] = createSignal(false);
  const [outcome, setOutcome] = createSignal<VersionPushOutcome>();
  const [error, setError] = createSignal("");
  const factsTask = createLatestTask();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    factsTask.cancel();
  });
  createEffect(
    () => props.target,
    (target) => {
      factsTask.cancel();
      setOutcome(undefined);
      setError("");
      setLoadError("");
      setFacts(target?.detail?.version?.merge);
      if (!target || target.detail) return;
      const request = factsTask.begin();
      void getIssue(target.key, request.signal)
        .then((detail) => {
          if (request.isCurrent()) setFacts(detail.version?.merge);
        })
        .catch((failure: unknown) => {
          if (request.isCurrent()) setLoadError(errorText(failure));
        })
        .finally(() => request.finish());
    },
  );
  const merging = () => props.target?.operation === "merge";
  // A merge lists the repositories with commits; a revert those holding a merge of this child.
  const repositories = createMemo(() => (facts()?.repositories ?? []).filter(({ state }) => (merging() ? state !== "unchanged" : state === "merged" || state === "outdated")));
  const failed = () => outcome()?.repositories.filter(({ result }) => result === "failed") ?? [];
  const partial = () => {
    const results = outcome()?.repositories.filter(({ result }) => result !== "unchanged") ?? [];
    const landed = results.filter(({ result }) => result !== "failed").length;
    return `已推送 ${landed}/${results.length}，${failed()
      .map(({ repository, error: code }) => `${repository} 失败：${errorText(code ?? "version_push_failed")}`)
      .join("；")}`;
  };
  const submit = async () => {
    const target = props.target;
    if (!target || pushing()) return;
    const current = () => !disposed && props.target === target;
    setPushing(true);
    setError("");
    try {
      const result = target.operation === "merge" ? await mergeVersionChild(target.key, target.contentRevision) : await revertVersionChild(target.key);
      if (!current()) return;
      setOutcome(result);
      try {
        await props.onPushed();
      } catch {
        if (current()) setError("已推送，但刷新工单失败；请刷新页面查看最新状态。");
        return;
      }
      if (current() && !result.repositories.some(({ result: state }) => state === "failed")) props.onClose();
    } catch (failure) {
      if (!current()) return;
      setError(
        failure instanceof RequestError && failure.message === "version_merge_conflict"
          ? (failure.repositories ?? []).map((repository) => `${repository} 与 ${props.branch} 冲突：请在子工单让 Agent「从版本分支更新」，提交后再合入`).join("\n")
          : errorText(failure, pushErrors),
      );
    } finally {
      if (current()) setPushing(false);
    }
  };
  return (
    <Modal
      open={Boolean(props.target)}
      title={merging() ? "合入版本分支" : "撤回合入"}
      okText={failed().length ? "重试" : merging() ? "合入" : "撤回"}
      okButtonProps={{ disabled: !facts() || !repositories().length, danger: !merging() }}
      confirmLoading={pushing()}
      onOk={() => void submit()}
      onCancel={() => props.onClose()}
    >
      <div class="version-push">
        <p class="version-push-target">
          <strong>{props.target?.title}</strong>
          <span aria-hidden="true">→</span>
          <code>{props.branch}</code>
        </p>
        <Show
          when={facts()}
          fallback={
            <p class={loadError() ? "create-field-error" : "muted"} role={loadError() ? "alert" : undefined}>
              {loadError() || "正在读取合入信息…"}
            </p>
          }
        >
          {(merge) => (
            <>
              <ul class="version-push-repositories" aria-label="仓库">
                <For each={repositories()} fallback={<li class="muted">{merging() ? "没有已提交的改动" : "没有可撤回的合入"}</li>}>
                  {(repository) => (
                    <li>
                      <span class="version-push-repository">{repository.repository}</span>
                      <span>{merging() ? (repository.state === "merged" ? versionMergeLabel.merged : `${repository.commits ?? "?"} 个提交 → ${props.branch}`) : "提交反向改动"}</span>
                      <Show when={merging() && repository.createsBranch}>
                        <Tag color="blue">新建分支</Tag>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={merging()}>
                <p class="version-push-subject">
                  <span>提交说明</span>
                  <code>{merge().subject}</code>
                </p>
              </Show>
              <p class="version-push-note">
                使用 {merge().pushAs} 的 SSH 推送。{merging() ? "仅合入已提交改动。" : "每个仓库提交一个反向提交，其他子工单的合入保留。"}
              </p>
            </>
          )}
        </Show>
        <Show when={failed().length}>
          <div class="workspace-error" role="alert">
            {partial()}
          </div>
        </Show>
        <Show when={error()}>
          <div class="workspace-error version-push-error" role="alert">
            {error()}
          </div>
        </Show>
      </div>
    </Modal>
  );
}
