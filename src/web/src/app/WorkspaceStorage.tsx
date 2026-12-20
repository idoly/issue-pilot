import { Button, Modal, Skeleton } from "../ui";
import { Meter, MeterTrack, MeterIndicator, MeterValue } from "@ui-sdk/solid/meter";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";

import {
  cleanWorkspaceArtifacts,
  previewWorkspaceArtifacts,
  type WorkspaceArtifact,
  loadWorkspaceUsage,
  type WorkspaceUsage,
  loadWorkspaceStats,
  type IssueListItem,
  type WorkspaceStats,
} from "../data/client";
import { createLatestTask } from "../data/latest";
import type { ApplicationStream } from "./application-stream";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { environmentName, fileSize, localDate, localDateTime, statusLabel } from "./model";

const usageLabels = { code: "代码", git: "私有 Git 历史", attachments: "附件", sessions: "会话", packages: "依赖与缓存", files: "工作文件及其他" } satisfies Record<keyof WorkspaceUsage, string>;

function WorkspaceUsageDialog(props: { issueKey: string; onClose: () => void }) {
  const [usage, setUsage] = createSignal<WorkspaceUsage>();
  const [error, setError] = createSignal("");
  onSettled(() => {
    const controller = new AbortController();
    void loadWorkspaceUsage(props.issueKey, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setUsage(result);
      },
      (reason) => {
        if (!controller.signal.aborted) setError(errorText(reason));
      },
    );
    return () => controller.abort();
  });
  return (
    <Modal open title={`占用明细 · ${props.issueKey}`} width={420} onOk={props.onClose} onCancel={props.onClose} footer={<Button onClick={props.onClose}>关闭</Button>}>
      <Show when={!error()} fallback={<p role="alert">{error()}</p>}>
        <Show when={usage()} fallback={<p role="status">正在统计…</p>}>
          {(totals) => (
            <div class="workspace-tiles workspace-usage">
              <For each={(Object.keys(usageLabels) as (keyof WorkspaceUsage)[]).sort((a, b) => totals()[b] - totals()[a])}>
                {(key) => (
                  <Show when={totals()[key] > 0}>
                    <div>
                      <span>{usageLabels[key]}</span>
                      <strong>{fileSize(totals()[key])}</strong>
                    </div>
                  </Show>
                )}
              </For>
            </div>
          )}
        </Show>
      </Show>
    </Modal>
  );
}

/** Workspace disk use and what automatic reclamation will do with each Issue's files. */
export function WorkspaceStorage(props: { issues: IssueListItem[]; stream?: ApplicationStream | undefined }) {
  const { catalog } = useApplicationResources();
  const [workspaceStats, setWorkspaceStats] = createSignal<WorkspaceStats | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal("");
  const [sampling, setSampling] = createSignal(false);
  const [sampleError, setSampleError] = createSignal("");
  const latest = createLatestTask();
  const cleanupTask = createLatestTask();
  const [usageKey, setUsageKey] = createSignal("");
  const [cleanupOpen, setCleanupOpen] = createSignal(false);
  const [skipped, setSkipped] = createSignal<{ issueKey: string; reason: string }[]>([]);
  const [candidates, setCandidates] = createSignal<WorkspaceArtifact[]>([]);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [scanning, setScanning] = createSignal(false);
  const [cleaning, setCleaning] = createSignal(false);
  const [cleanupError, setCleanupError] = createSignal("");
  const [receipt, setReceipt] = createSignal("");
  const chosen = createMemo(() => candidates().filter((item) => selected().includes(item.token)));
  const selectedBytes = createMemo(() => chosen().reduce((sum, item) => sum + item.bytes, 0));
  const allSelected = createMemo(() => candidates().length > 0 && selected().length === candidates().length);
  const preview = async () => {
    const request = cleanupTask.begin();
    setCleanupOpen(true);
    setSkipped([]);
    setReceipt("");
    setScanning(true);
    setCleanupError("");
    setCandidates([]);
    setSelected([]);
    try {
      const result = await previewWorkspaceArtifacts(request.signal);
      if (request.isCurrent()) {
        setCandidates(result.artifacts);
        setSkipped(result.skipped);
      }
    } catch (error) {
      if (request.isCurrent()) setCleanupError(errorText(error));
    } finally {
      if (request.isCurrent()) setScanning(false);
      request.finish();
    }
  };
  const clean = async () => {
    if (cleaning() || !selected().length) return;
    const request = cleanupTask.begin();
    setCleaning(true);
    try {
      const result = await cleanWorkspaceArtifacts(
        chosen().map(({ issueKey, token }) => ({ issueKey, token })),
        request.signal,
      );
      if (!request.isCurrent()) return;
      setReceipt(`已清理 ${result.removed} 个文件，约 ${fileSize(result.releasedBytes)}`);
      setCleanupOpen(false);
      refresh();
    } catch (error) {
      if (!request.isCurrent()) return;
      setSelected([]);
      setCandidates([]);
      setCleanupError(errorText(error));
    } finally {
      if (request.isCurrent()) setCleaning(false);
      request.finish();
    }
  };
  const refresh = (force = false) => {
    const request = latest.begin();
    setLoading(true);
    setLoadError("");
    void loadWorkspaceStats(request.signal, force)
      .then((value) => {
        if (!request.isCurrent()) return;
        if (value.snapshot) setWorkspaceStats(value.snapshot);
        setSampling(value.sampling);
        setSampleError(value.error ? `统计更新失败（${errorText(value.error)}）${value.snapshot ? "，已保留上次结果" : "，可重新采样"}` : "");
      })
      .catch((reason) => {
        if (request.isCurrent() && !request.signal.aborted) setLoadError(reason instanceof Error ? errorText(reason) : "Workspace 统计加载失败");
      })
      .finally(() => {
        if (request.isCurrent()) setLoading(false);
        request.finish();
      });
  };
  onSettled(() => {
    refresh();
    // Sampling and maintenance announce themselves on the application stream; a reconnect re-reads.
    const unsubscribe = props.stream?.subscribe({
      liveChange: (live) => {
        if (live) refresh();
      },
      workspaceStats: () => refresh(),
    });
    return () => {
      unsubscribe?.();
      latest.cancel();
      cleanupTask.cancel();
    };
  });

  const storedWorkspaces = createMemo(() =>
    [...(workspaceStats()?.workspaces ?? [])].filter((workspace) => workspace.bytes > 0).sort((left, right) => right.bytes - left.bytes || left.issueKey.localeCompare(right.issueKey)),
  );
  const automaticRelease = createMemo(() => storedWorkspaces().filter((workspace) => workspace.issueStatus === "resolved" && workspace.releasable));
  const candidateWorkspaceBytes = createMemo(() => automaticRelease().reduce((total, workspace) => total + workspace.bytes, 0));
  const capacityPercent = createMemo(() => {
    const stats = workspaceStats();
    if (!stats?.policy.highWaterBytes) return 0;
    return Math.min(100, (stats.totalBytes / stats.policy.highWaterBytes) * 100);
  });
  const targetPercent = createMemo(() => {
    const policy = workspaceStats()?.policy;
    return policy?.highWaterBytes ? Math.min(100, (policy.targetBytes / policy.highWaterBytes) * 100) : 0;
  });
  const issuesByKey = createMemo(() => new Map(props.issues.map((issue) => [issue.id, issue])));
  const scope = (workspace: WorkspaceStats["workspaces"][number]) => {
    const issue = issuesByKey().get(workspace.issueKey);
    return issue ? `${issue.service.name} · ${environmentName(catalog().environments, issue.environmentKey)}` : statusLabel[workspace.issueStatus];
  };
  const retention = () => {
    const hours = workspaceStats()?.policy.retentionHours;
    if (hours === null || hours === undefined) return "关闭";
    return hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
  };
  const retentionLabel = () => (retention() === "关闭" ? "保留期回收关闭" : `已解决保留 ${retention()}`);
  const releaseState = (workspace: WorkspaceStats["workspaces"][number]) => {
    if (workspace.blockedReason === "workspace_not_development") return "只读工单，保留工作文件";
    if (workspace.blockedReason === "workspace_released") return "代码已释放，保留历史与文件";
    if (workspace.issueStatus !== "resolved") return "解决后纳入";
    if (workspace.releasable) {
      const hours = workspaceStats()?.policy.retentionHours;
      if (hours !== null && hours !== undefined && workspace.resolvedAt) {
        const due = new Date(workspace.resolvedAt).getTime() + hours * 3_600_000;
        if (due > Date.now()) return `保留至 ${localDate(due)}`;
        return "等待定期维护";
      }
      return "按容量策略回收";
    }
    const labels: Record<string, string> = {
      issue_already_running: "Agent 运行中",
      workspace_busy: "Agent 运行中",
      workspace_has_changes: "含合并中、索引隐藏标记或嵌套仓库",
      workspace_has_untracked_files: "存在未知文件",
      workspace_repository_missing: "仓库目录缺失",
      development_repository_state_invalid: "仓库记录不完整或混合",
      workspace_path_does_not_match_repository: "仓库路径不一致",
      workspace_missing: "工单目录缺失",
      workspace_path_already_exists: "仓库路径与释放记录不一致",
      workspace_git_binding_invalid: "Git 元数据链接失效",
      workspace_git_unavailable: "Git 命令不可用",
      workspace_git_inspection_failed: "Git 状态读取失败",
      workspace_inspection_failed: "无法读取工作区状态",
      workspace_branch_does_not_match_issue_policy: "当前分支与工单记录不一致",
      workspace_runtime_inspection_failed: "运行视图检查失败",
      invalid_issue_runtime_manifest: "运行视图记录格式错误",
      issue_runtime_entry_missing: "运行视图引用缺失",
      issue_runtime_entry_changed: "运行视图引用已变化",
      repository_workspace_name_conflict: "仓库目录名冲突",
      workspace_path_outside_issue_root: "路径异常",
      workspace_path_outside_workspaces_root: "仓库路径不在工作区目录",
    };
    const reason = workspace.blockedReason;
    if (!reason) return "回收状态未知";
    return labels[reason] ?? (/^[a-z][a-z0-9_]*$/.test(reason) ? `检查失败（${reason}）` : "状态检查失败，请查看服务日志");
  };
  const scheduled = (workspace: WorkspaceStats["workspaces"][number]) => workspace.issueStatus === "resolved" && workspace.releasable;

  return (
    <section class="overview-card workspace-storage" aria-labelledby="workspace-capacity-title" aria-busy={loading() ? "true" : "false"}>
      <header class="overview-card-header">
        <h2 id="workspace-capacity-title">工作区存储</h2>
        <div class="workspace-storage-actions">
          <Show when={workspaceStats()}>{(stats) => <span title="释放时重新检查">采样于 {localDateTime(stats().sampledAt)}</span>}</Show>
          <Button size="small" disabled={loading() || sampling()} onClick={() => refresh(true)}>
            重新采样
          </Button>
          <Button size="small" disabled={scanning() || cleaning()} onClick={() => void preview()}>
            清理空间
          </Button>
        </div>
      </header>
      <Show when={receipt()}>
        <p class="workspace-status" role="status">
          {receipt()}
        </p>
      </Show>
      <Show when={usageKey()} keyed>
        {(key) => <WorkspaceUsageDialog issueKey={key} onClose={() => setUsageKey("")} />}
      </Show>
      <Modal
        open={cleanupOpen()}
        title="清理空间"
        okText={selected().length ? `清理约 ${fileSize(selectedBytes())}` : "清理所选"}
        confirmLoading={cleaning()}
        okButtonProps={{ danger: true, disabled: !selected().length || scanning() }}
        onCancel={() => {
          if (cleaning()) return;
          cleanupTask.cancel();
          setScanning(false);
          setCleanupOpen(false);
        }}
        onOk={() => void clean()}
      >
        <Show when={scanning()}>
          <p role="status">正在检查全部工单的构建目录和缓存…</p>
        </Show>
        <Show when={cleanupError()}>
          <p role="alert">{cleanupError()}</p>
          <Button size="small" onClick={() => void preview()}>
            重新预览
          </Button>
        </Show>
        <Show when={!scanning() && !cleanupError()}>
          <Show when={skipped().length}>
            <details class="workspace-skipped">
              <summary>已跳过 {skipped().length} 张工单</summary>
              <For each={skipped()}>
                {(item) => (
                  <p>
                    {item.issueKey} · {errorText(item.reason, { workspace_busy: "工单正在处理" })}
                  </p>
                )}
              </For>
            </details>
          </Show>
          <Show when={candidates().length} fallback={<p>已检查的工单中未发现可清理的构建产物或下载缓存。</p>}>
            <p>可清理约 {fileSize(candidates().reduce((sum, item) => sum + item.bytes, 0))}。只清理构建产物和下载缓存，保留工作文件和已安装的依赖。清理后无法撤销。</p>
            <div class="workspace-selection">
              <Button size="small" disabled={cleaning()} onClick={() => setSelected(allSelected() ? [] : candidates().map((item) => item.token))}>
                {allSelected() ? "取消全选" : "全选"}
              </Button>
              <span>
                已选 {selected().length} / {candidates().length} 项 · {fileSize(selectedBytes())}
              </span>
            </div>
            <div class="workspace-artifacts ip-scrollbar">
              <For each={candidates()}>
                {(item) => (
                  <label class="workspace-artifact">
                    <input
                      type="checkbox"
                      checked={selected().includes(item.token)}
                      disabled={cleaning()}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setSelected((current) => (checked ? [...current, item.token] : current.filter((token) => token !== item.token)));
                      }}
                    />
                    <div>
                      <strong>{item.issueKey}</strong>
                      <code>{item.path}</code>
                    </div>
                    <span>
                      {item.fileCount} 个文件 · {fileSize(item.bytes)}
                    </span>
                  </label>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </Modal>
      <Show when={sampling()}>
        <p class="workspace-status" role="status">
          后台采样中，完成后自动更新
        </p>
      </Show>
      <Show when={loadError() || sampleError()}>
        <div class="dashboard-error" role="alert">
          {loadError() || sampleError()}
        </div>
      </Show>
      <Show
        when={!loading() || workspaceStats() !== null}
        fallback={
          <div class="dashboard-loading" aria-busy="true">
            <Skeleton active paragraph={{ rows: 4 }} />
          </div>
        }
      >
        <Show
          when={workspaceStats()}
          fallback={
            <Show when={!loadError() && !sampleError()}>
              <p class="dashboard-empty">首次采样尚未完成</p>
            </Show>
          }
        >
          {(stats) => (
            <div class="workspace-storage-body">
              <div class="workspace-overview">
                <Show when={stats().policy.highWaterBytes > 0}>
                  <Meter class="workspace-capacity-meter" value={capacityPercent()} aria-label="工单目录占用相对于回收触发线">
                    <MeterTrack>
                      <MeterIndicator render={(attrs) => <i {...attrs} />} />
                      <Show when={stats().policy.targetBytes > 0}>
                        <b class="workspace-target-marker" style={{ left: `${targetPercent()}%` }} title={`回收目标 ${fileSize(stats().policy.targetBytes)}`} />
                      </Show>
                    </MeterTrack>
                    <MeterValue class="visually-hidden">{Math.round(capacityPercent())}%</MeterValue>
                  </Meter>
                </Show>
                <div class="workspace-current-usage">
                  <strong>{fileSize(stats().totalBytes)}</strong>
                  <span>工单目录占用</span>
                </div>
                <p class="workspace-thresholds">
                  <Show when={stats().policy.targetBytes > 0}>
                    回收目标 <strong>{fileSize(stats().policy.targetBytes)}</strong> ·{" "}
                  </Show>
                  <span>回收触发线</span> <strong>{stats().policy.highWaterBytes > 0 ? fileSize(stats().policy.highWaterBytes) : "未启用"}</strong>
                </p>
                <div class="workspace-tiles">
                  <div>
                    <span title="单独保留，不计入工单目录回收阈值">共享 Git 占用</span>
                    <strong>{fileSize(stats().sharedGitBytes)}</strong>
                  </div>
                  <div>
                    <span title="包含保留的附件、对话、工作文件和私有 Git 历史，实际释放量取决于代码目录">回收候选占用</span>
                    <strong>{fileSize(candidateWorkspaceBytes())}</strong>
                  </div>
                  <div>
                    <span>保留期</span>
                    <strong>{retention()}</strong>
                  </div>
                </div>
                <p class="workspace-policy" title="占用包含代码、私有 Git 历史、附件、会话及工作文件；释放代码不会删除整张工单。保留期从解决时间起算，超出容量阈值可提前回收符合条件的代码。">
                  {stats().policy.maintenanceIntervalMinutes > 0 ? `每 ${stats().policy.maintenanceIntervalMinutes} 分钟自动检查` : "自动检查已关闭"} · {retentionLabel()}
                </p>
              </div>
              <div class="workspace-table ip-scrollbar" role="region" aria-label="工作区占用" tabindex={0}>
                <table class="overview-table">
                  <thead>
                    <tr>
                      <th scope="col">工单</th>
                      <th scope="col">范围</th>
                      <th scope="col">占用</th>
                      <th scope="col">自动回收</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For
                      each={storedWorkspaces()}
                      fallback={
                        <tr>
                          <td colspan={4} class="dashboard-empty">
                            当前没有占用空间的工单
                          </td>
                        </tr>
                      }
                    >
                      {(workspace) => (
                        <tr>
                          <th scope="row">
                            <code>{workspace.issueKey}</code>
                          </th>
                          <td>{scope(workspace)}</td>
                          <td>
                            <button
                              type="button"
                              class="workspace-size"
                              aria-label={`查看 ${workspace.issueKey} 的占用明细，${fileSize(workspace.bytes)}`}
                              onClick={() => setUsageKey(workspace.issueKey)}
                            >
                              {fileSize(workspace.bytes)}
                            </button>
                          </td>
                          <td>
                            <small
                              class={scheduled(workspace) ? "workspace-release scheduled" : "workspace-release"}
                              title={workspace.blockedReason && /^[a-z][a-z0-9_]*$/.test(workspace.blockedReason) ? `${releaseState(workspace)} [${workspace.blockedReason}]` : releaseState(workspace)}
                            >
                              {releaseState(workspace)}
                            </small>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Show>
      </Show>
    </section>
  );
}
