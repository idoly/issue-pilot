import { Badge, Button, Input, Select, Skeleton, Tag } from "../ui";
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack } from "solid-js";

import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu";
import { ChevronDown, ChevronRight, Download, Pin, Plus, Search } from "../ui/icons";
import { DingtalkImport } from "./DingtalkImportDialog";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { listIssuePins, setIssuePinned, type IssueExecutionItem } from "../data/client";
import { CreateIssueDialog, type CreateIssuePreset } from "./CreateIssueDialog";
import { createLatestTask } from "../data/latest";
import { errorText } from "./error-text";
import { useApplicationResources } from "./ApplicationResources";
import { selectedChoice } from "./IssueForm";
import { dependencyHint, environmentName, executionBadge, executionState, localDateTime, priorityColor, relativeTime, statusLabel, versionChildState } from "./model";

import {
  createVersionMerges,
  inQueueScope,
  inQueueStatus,
  mergedChildCount,
  pendingApprovalCount,
  QUEUE_SCOPES,
  QUEUE_STATUSES,
  queueScopeContaining,
  versionServices,
  versionTree,
  type IssueListResource,
  type QueueMembership,
  type QueueScope,
  type QueueStatusFilter,
} from "./issue-list";
import type { VersionMergeState } from "../data/client";

const queueScopeLabels: Record<QueueScope, string> = { assigned: "分配给我", reported: "我报告的", cc: "抄送我的", all: "全部" };
/** How an empty scope names what it holds; 全部 never offers itself. */
const emptyScopeLabels: Record<QueueScope, string> = { assigned: "分配给你的", reported: "你报告的", cc: "抄送你的", all: "" };

const queueStatusLabels: Record<QueueStatusFilter, string> = {
  active: "未解决",
  pending: statusLabel.pending,
  running: "正在执行",
  failed: "执行失败",
  unassigned: "未分配",
  resolved: statusLabel.resolved,
  all: "全部工单",
};
/** A version's main Issue and its children belong to the 版本 tree only; the flat 工单 list leaves them out. */
const listedInQueue = (issue: IssueExecutionItem) => !issue.versionName && !issue.parentId;

/** A row the queue shows: an Issue in the flat list, or a version folder (depth 0) and its children (depth 1) in the tree. */
interface QueueRow {
  issue: IssueExecutionItem;
  depth: 0 | 1;
  /** Version folders: the version's children in dependency order. */
  children?: IssueExecutionItem[];
  /** Version children: the last child ends the tree guide line. */
  last?: boolean;
}

export function IssueQueue(props: {
  selectedId: string;
  userSubject: string;
  issueList: IssueListResource;
  /** Application-owned so the scope survives remounting the Issue view. */
  scope: QueueScope;
  /** The 工单 list and the 版本 tree keep separate scopes; `tree` names the one that changed. */
  onScopeChange: (scope: QueueScope, tree: boolean) => void;
  hidden?: boolean;
  /** Shows versions as folders of their child Issues instead of the flat Issue list. */
  tree?: boolean;
  keepExternalSelection?: boolean;
  reveal?: { key: string; subject: string; issue: QueueMembership };
  /** The status filter the queue opens with, such as a home page count's; it is then the person's to change. */
  initialStatus?: QueueStatusFilter | undefined;
  /** `automatic` marks the queue's own choice after its filters or rows changed, not the person's. */
  onSelect: (id: string, automatic?: boolean) => void;
  /** Opens an Issue created elsewhere, such as by a DingTalk import; false when navigation was refused. */
  onOpenIssue: (key: string) => boolean;
  /** Shows the 版本 tree with the same filters, for version Issues the flat list leaves out. */
  onShowVersions?: () => void;
}) {
  const { catalog, currentUser, catalogError, peopleError, refreshCatalog } = useApplicationResources();
  // Unchanged rows keep their summary objects across list changes; a minute tick keeps "N 分钟前" truthful.
  const [minute, setMinute] = createSignal(Date.now());
  const minuteTimer = window.setInterval(() => setMinute(Date.now()), 60_000);
  onCleanup(() => window.clearInterval(minuteTimer));
  const { items: issues, loading } = props.issueList;
  const openHintId = createUniqueId();
  const [pinError, setPinError] = createSignal("");
  const [pinsLoading, setPinsLoading] = createSignal(false);
  const [pinnedIssueKeys, setPinnedIssueKeys] = createSignal<string[]>([]);
  const [pinningIssueKeys, setPinningIssueKeys] = createSignal<string[]>([]);
  const [query, setQuery] = createSignal("");
  const scope = () => props.scope;
  const [status, setStatus] = createSignal<QueueStatusFilter>(() => props.initialStatus ?? "active");
  const [environmentFilter, setEnvironmentFilter] = createSignal("all");
  const [serviceFilter, setServiceFilter] = createSignal("all");
  const [collapsedVersions, setCollapsedVersions] = createSignal<string[]>([]);
  // A reveal published before identity loaded (empty subject) applies once the identity is known.
  let appliedReveal: typeof props.reveal;
  createEffect(
    () => {
      const reveal = props.reveal,
        subject = props.userSubject;
      // A revealed version child also opens its folder in the tree.
      return reveal && subject && (!reveal.subject || reveal.subject === subject) ? { reveal, subject, tree: Boolean(props.tree), parentId: props.issueList.summary(reveal.key)?.parentId } : undefined;
    },
    (pending) => {
      if (!pending || pending.reveal === appliedReveal) return;
      const { reveal, subject, tree, parentId } = pending;
      appliedReveal = reveal;
      // Opening an Issue from elsewhere widens the queue scope instead of switching identity.
      props.onScopeChange(queueScopeContaining(reveal.issue, subject, untrack(scope)), tree);
      setQuery("");
      setStatus((current) => (inQueueStatus(reveal.issue, current) ? current : "all"));
      setEnvironmentFilter("all");
      setServiceFilter("all");
      if (parentId) setCollapsedVersions((ids) => ids.filter((id) => id !== parentId));
    },
  );
  /** Issues passing every filter, with the given scope. */
  const passing = (scopeValue: QueueScope) => {
    const subject = props.userSubject;
    if (!subject) return [];
    const term = query().trim().toLowerCase();
    return issues().filter((issue) => {
      const scopeMatch = inQueueScope(issue, scopeValue, subject);
      const environmentMatch = environmentFilter() === "all" || issue.environmentKey === environmentFilter();
      const serviceMatch = serviceFilter() === "all" || issue.service.key === serviceFilter();
      const searchMatch = !term || `${issue.id} ${issue.title} ${issue.service.key} ${issue.service.name} ${issue.environmentKey}`.toLowerCase().includes(term);
      return scopeMatch && inQueueStatus(issue, status()) && environmentMatch && serviceMatch && searchMatch;
    });
  };
  const filtered = createMemo(() => {
    const matching = passing(scope());
    const pinned = new Set(pinnedIssueKeys());
    // Only two ranks exist: retain server order inside each group without comparison sorting.
    const pinnedItems: typeof matching = [],
      ordinaryItems: typeof matching = [];
    for (const issue of matching) (pinned.has(issue.id) ? pinnedItems : ordinaryItems).push(issue);
    return pinnedItems.concat(ordinaryItems);
  });
  const listedIssues = createMemo(() => filtered().filter(listedInQueue));
  // Opened for a home page count, the list names the counted version Issues that only the tree lists, so the count is
  // never silently short. Ordinary visits keep the list free of this note.
  const unlistedVersionIssues = createMemo(() => (props.tree || props.initialStatus === undefined ? 0 : filtered().length - listedIssues().length));
  // The tree filters whole versions: one shows when its main Issue or any child passes the filters, with all its children.
  const versionsWith = (rows: readonly IssueExecutionItem[]) => {
    const ids = new Set(rows.map(({ id }) => id));
    return versionTree(issues()).filter(({ main, children }) => ids.has(main.id) || children.some(({ id }) => ids.has(id)));
  };
  const visibleRows = createMemo((): QueueRow[] => {
    if (!props.tree) return listedIssues().map((issue) => ({ issue, depth: 0 }));
    const collapsed = collapsedVersions();
    return versionsWith(filtered()).flatMap(({ main, children }): QueueRow[] => [
      { issue: main, depth: 0, children },
      ...(collapsed.includes(main.id) ? [] : children.map((issue, index): QueueRow => ({ issue, depth: 1, last: index === children.length - 1 }))),
    ]);
  });
  // What 全部 would show with the other filters kept, offered when the chosen scope shows nothing.
  const allScopeCount = createMemo(() => {
    if (visibleRows().length || scope() === "all") return 0;
    const rows = passing("all");
    return props.tree ? versionsWith(rows).length : rows.filter(listedInQueue).length;
  });
  const toggleVersion = (mainId: string) => setCollapsedVersions((ids) => (ids.includes(mainId) ? ids.filter((id) => id !== mainId) : [...ids, mainId]));
  const togglePinned = async (issueKey: string) => {
    if (pinsLoading() || pinningIssueKeys().includes(issueKey)) return;
    // Pin writes for different Issues run in parallel; each belongs to the identity that started it.
    const pinned = pinnedIssueKeys().includes(issueKey),
      subject = props.userSubject,
      current = () => !disposed && props.userSubject === subject;
    setPinningIssueKeys((keys) => [...keys, issueKey]);
    setPinError("");
    try {
      await setIssuePinned(issueKey, !pinned);
      if (!current()) return;
      setPinnedIssueKeys((keys) => (pinned ? keys.filter((key) => key !== issueKey) : [...keys, issueKey]));
    } catch (error) {
      if (current()) setPinError(errorText(error));
    } finally {
      if (current()) setPinningIssueKeys((keys) => keys.filter((key) => key !== issueKey));
    }
  };
  let disposed = false;
  const pinsTask = createLatestTask();
  let loadedSubject: string | undefined;
  createEffect(
    () => props.userSubject,
    (subject) => {
      // Resource refreshes pass the same subject again; only a real identity change reloads pins.
      if (subject === loadedSubject) return;
      loadedSubject = subject;
      pinsTask.cancel();
      setPinError("");
      setPinnedIssueKeys([]);
      setPinningIssueKeys([]);
      // A delayed initial snapshot must settle before a write can update these preferences.
      setPinsLoading(Boolean(subject));
      if (!subject) return;
      const request = pinsTask.begin();
      void listIssuePins(request.signal)
        .then((pinned) => {
          if (request.isCurrent()) setPinnedIssueKeys(pinned);
        })
        .catch((error) => {
          if (!request.isCurrent()) return;
          setPinnedIssueKeys([]);
          setPinError(errorText(error));
        })
        .finally(() => {
          if (request.isCurrent()) setPinsLoading(false);
          request.finish();
        });
    },
  );
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let list: HTMLDivElement | undefined;
  let revealed: typeof props.reveal;
  createEffect(
    () => {
      const reveal = props.reveal;
      if (!reveal || reveal === revealed || props.hidden || pinsLoading() || reveal.key !== props.selectedId || (reveal.subject && reveal.subject !== props.userSubject)) return;
      if (visibleRows().some((row) => row.issue.id === reveal.key)) return reveal;
    },
    (reveal) => {
      if (!reveal) return;
      // Wait for the row and its pinned position to render. Only the queue should scroll.
      const frame = window.requestAnimationFrame(() => {
        const row = list?.querySelector('.queue-item[aria-current="true"]');
        if (!list || !row) return;
        list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop;
        revealed = reveal;
      });
      return () => window.cancelAnimationFrame(frame);
    },
  );
  let appliedFilter: string | undefined;
  createEffect(
    () => ({
      loading: loading(),
      selectedId: props.selectedId,
      visible: visibleRows(),
      items: issues(),
      filter: JSON.stringify([props.userSubject, Boolean(props.tree), scope(), query().trim().toLowerCase(), status(), environmentFilter(), serviceFilter()]),
      keepExternalSelection: props.keepExternalSelection,
    }),
    ({ loading, selectedId, visible, items, filter, keepExternalSelection }) => {
      if (loading) return;
      const filterChanged = filter !== appliedFilter;
      appliedFilter = filter;
      // Background changes update rows, not navigation. Explicit filters and actual removal may select another Issue.
      if (!keepExternalSelection && !visible.some((row) => row.issue.id === selectedId) && (filterChanged || !items.some((issue) => issue.id === selectedId))) {
        const next = visible[0]?.issue.id ?? "";
        if (next !== selectedId) props.onSelect(next, true);
      }
    },
  );
  onCleanup(() => {
    disposed = true;
    pinsTask.cancel();
  });
  let openCreate: ((preset?: CreateIssuePreset) => void) | undefined;
  const openCreateIssue = () => openCreate?.();
  const openCreateVersion = () => openCreate?.({ kind: "version" });
  // Versions and their children are development work: only roles that may develop features create them.
  const mayCreateVersion = () => canUseIssueWorkMode(currentUser()?.role ?? "product", "development_feature");
  // The tree's merge states are read only while it shows.
  const versionMerges = createVersionMerges(issues, () => Boolean(props.tree) && !props.hidden);
  const [dingtalkOpen, setDingtalkOpen] = createSignal(false);
  const emptyQueue = (noun: "工单" | "版本") => (
    <Show when={allScopeCount()} fallback={<div class="queue-empty">没有匹配的{noun}</div>}>
      {(count) => (
        <div class="queue-empty queue-scope-empty">
          <p>{noun === "版本" ? `${emptyScopeLabels[scope()]}版本 0 个` : `${emptyScopeLabels[scope()]} 0 张`}</p>
          <div class="queue-scope-empty-actions">
            <Button onClick={() => props.onScopeChange("all", Boolean(props.tree))}>查看全部（{count()}）</Button>
            <Show when={noun === "工单" || mayCreateVersion()}>
              <Button icon={<Plus size={15} />} onClick={noun === "版本" ? openCreateVersion : openCreateIssue}>
                新建{noun}
              </Button>
            </Show>
          </div>
        </div>
      )}
    </Show>
  );
  return (
    <aside class="issue-queue" aria-label="工单队列" hidden={props.hidden}>
      <div class="queue-toolbar">
        <Input aria-label="搜索工单" placeholder="搜索工单" allowClear prefix={<Search size={15} />} value={query()} onValueChange={setQuery} />
        {/* The version tree creates versions, so only roles that may create them see a create control there. */}
        <Show when={!props.tree || mayCreateVersion()}>
          <div class="queue-create" role="group" aria-label="新建">
            <Show
              when={props.tree}
              fallback={
                <Button type="primary" icon={<Plus size={15} />} aria-label="新建工单" disabled={!props.userSubject} onClick={openCreateIssue}>
                  新建
                </Button>
              }
            >
              <Button type="primary" icon={<Plus size={15} />} disabled={!props.userSubject} onClick={openCreateVersion}>
                新建版本
              </Button>
            </Show>
            <Menu>
              <MenuTrigger class="queue-create-more" aria-label="更多新建方式" disabled={!props.userSubject}>
                <ChevronDown size={14} />
              </MenuTrigger>
              <MenuContent class="app-menu" side="bottom" align="end" sideOffset={6}>
                <MenuItem value="create" onSelect={openCreateIssue}>
                  <Plus size={14} aria-hidden="true" />
                  新建工单
                </MenuItem>
                <MenuItem value="dingtalk" onSelect={() => setDingtalkOpen(true)}>
                  <Download size={14} aria-hidden="true" />
                  从钉钉导入
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </Show>
      </div>
      <div class="queue-filter">
        <div class="queue-filter-controls">
          <Select
            aria-label="按范围筛选"
            value={scope()}
            onChange={(value) => {
              const selected = selectedChoice(value, QUEUE_SCOPES);
              if (selected) props.onScopeChange(selected, Boolean(props.tree));
            }}
            options={QUEUE_SCOPES.map((value) => ({ value, label: queueScopeLabels[value] }))}
          />
          <Select
            aria-label="按状态筛选"
            value={status()}
            onChange={(value) => {
              const selected = selectedChoice(value, QUEUE_STATUSES);
              if (selected) setStatus(selected);
            }}
            options={QUEUE_STATUSES.map((value) => ({ value, label: queueStatusLabels[value] }))}
          />
          <Select
            aria-label="按服务筛选"
            value={serviceFilter()}
            onChange={(value) => {
              const selected = selectedChoice(value, ["all", ...catalog().services.map((item) => item.key)]);
              if (selected) setServiceFilter(selected);
            }}
            options={[{ value: "all", label: "全部服务" }, ...catalog().services.map((item) => ({ value: item.key, label: item.name }))]}
          />
          <Select
            aria-label="按环境筛选"
            value={environmentFilter()}
            onChange={(value) => {
              const selected = selectedChoice(value, ["all", ...catalog().environments.map((item) => item.key)]);
              if (selected) setEnvironmentFilter(selected);
            }}
            options={[{ value: "all", label: "全部环境" }, ...catalog().environments.map((item) => ({ value: item.key, label: item.name }))]}
          />
        </div>
      </div>
      {/* Rows keep the list role so the pin stays a separate control; the description announces activation.
          Loading, error and empty states sit beside the list, never inside it. */}
      <span id={openHintId} class="visually-hidden">
        按 Enter 或空格打开工单
      </span>
      <div class="queue-list" ref={list}>
        <Show
          when={!loading() || issues().length > 0}
          fallback={
            <div class="queue-loading">
              <Skeleton active paragraph={{ rows: 5 }} />
              <p class="queue-loading-status" role="status">
                {props.issueList.retrying() ? "推送连接失败，正在自动重连…" : "正在连接…"}
              </p>
            </div>
          }
        >
          <Show when={catalogError()}>
            <div class="queue-error" role="alert">
              {catalogError()}
              <Button size="small" onClick={() => void refreshCatalog().catch(() => undefined)}>
                重试
              </Button>
            </div>
          </Show>
          <Show when={issues().length > 0 || !catalogError()}>
            <Show when={pinError()}>
              <div class="queue-action-error" role="alert">
                {pinError()}
              </div>
            </Show>
            <Show when={peopleError()}>
              <div class="queue-action-error" role="alert">
                用户加载失败：{peopleError()}
              </div>
            </Show>
            <Show when={!props.tree}>
              <Show when={unlistedVersionIssues()}>
                <div class="queue-version-hint">
                  <span>另有 {unlistedVersionIssues()} 张版本工单符合筛选</span>
                  <Button type="text" onClick={() => props.onShowVersions?.()}>
                    在版本中查看
                  </Button>
                </div>
              </Show>
              <Show when={listedIssues().length} fallback={emptyQueue("工单")}>
                <div role="list" aria-label="工单">
                  <For each={listedIssues()} keyed={(row) => row.id}>
                    {(issue) => {
                      const pinned = () => pinnedIssueKeys().includes(issue().id);
                      const state = () => executionState(issue());
                      return (
                        <div
                          role="listitem"
                          tabindex={0}
                          aria-describedby={openHintId}
                          class={`queue-item${issue().id === props.selectedId ? " selected" : ""}${pinned() ? " pinned" : ""}`}
                          aria-current={issue().id === props.selectedId ? "true" : undefined}
                          onClick={() => props.onSelect(issue().id)}
                          onKeyDown={(event) => {
                            if (event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
                              event.preventDefault();
                              props.onSelect(issue().id);
                            }
                          }}
                        >
                          <span class="queue-item-topline">
                            <span class="issue-key">{issue().id}</span>
                            <Tag color={priorityColor[issue().priority]}>{issue().priority.toUpperCase()}</Tag>
                            <span class="queue-time" title={localDateTime(issue().createdAt)}>
                              {relativeTime(issue().updatedAt, minute())}
                            </span>
                          </span>
                          <span class="queue-title" title={issue().title}>
                            {issue().title}
                          </span>
                          <span class="queue-item-meta">
                            <span class="queue-status">
                              <Badge status={executionBadge[state().key]} text={state().label} />
                            </span>
                            <span class="queue-scope" title={`${issue().service.name} / ${environmentName(catalog().environments, issue().environmentKey)}`}>
                              <strong>{issue().service.name}</strong>
                              <span aria-hidden="true">/</span>
                              <span>{environmentName(catalog().environments, issue().environmentKey)}</span>
                            </span>
                          </span>
                          <Show when={issue().assigneeSubject === props.userSubject}>
                            <button
                              type="button"
                              class={`queue-pin${pinned() ? " pinned" : ""}`}
                              aria-label={`${pinned() ? "取消固定" : "固定"} ${issue().id}`}
                              title={pinned() ? "取消固定" : "固定到顶部"}
                              disabled={pinsLoading() || pinningIssueKeys().includes(issue().id)}
                              onClick={(event) => {
                                event.stopPropagation();
                                void togglePinned(issue().id);
                              }}
                            >
                              <Pin size={14} aria-hidden="true" />
                            </button>
                          </Show>
                          <ChevronRight class="queue-chevron" size={16} aria-hidden="true" />
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Show>
            <Show when={props.tree}>
              <Show when={versionMerges.error()}>
                <div class="queue-action-error" role="alert">
                  合入状态读取失败：{versionMerges.error()}
                </div>
              </Show>
              <Show when={visibleRows().length} fallback={emptyQueue("版本")}>
                <div role="list" aria-label="版本" class="version-tree">
                  <For each={visibleRows()} keyed={(row) => row.issue.id}>
                    {(row) => (
                      <Show
                        when={row().depth === 0}
                        fallback={
                          <VersionChildRow
                            issue={row().issue}
                            last={Boolean(row().last)}
                            selected={row().issue.id === props.selectedId}
                            describedBy={openHintId}
                            lookup={props.issueList.summary}
                            merges={versionMerges.merges()}
                            onSelect={() => props.onSelect(row().issue.id)}
                          />
                        }
                      >
                        <VersionFolderRow
                          issue={row().issue}
                          children={row().children ?? []}
                          selected={row().issue.id === props.selectedId}
                          collapsed={collapsedVersions().includes(row().issue.id)}
                          describedBy={openHintId}
                          merges={versionMerges.merges()}
                          onCreateChild={mayCreateVersion() && row().issue.status !== "resolved" ? () => openCreate?.({ kind: "child", parent: row().issue }) : undefined}
                          onSelect={() => props.onSelect(row().issue.id)}
                          onToggle={() => toggleVersion(row().issue.id)}
                        />
                      </Show>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
      <CreateIssueDialog
        userSubject={props.userSubject}
        issueList={props.issueList}
        register={(open) => (openCreate = open)}
        onCreated={(issue) => {
          props.issueList.created(issue);
          props.onSelect(issue.id);
        }}
      />
      <DingtalkImport open={dingtalkOpen()} onClose={() => setDingtalkOpen(false)} onOpenIssue={props.onOpenIssue} />
    </aside>
  );
}

/** Enter or Space on the row itself opens the Issue; the row's own buttons keep their keys. */
function openWithKeyboard(event: KeyboardEvent, open: () => void) {
  if (event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
    event.preventDefault();
    open();
  }
}

/** A version: its main Issue opens from the row, the chevron collapses its children and the plus creates one. */
function VersionFolderRow(props: {
  issue: IssueExecutionItem;
  children: IssueExecutionItem[];
  selected: boolean;
  collapsed: boolean;
  describedBy: string;
  merges: Readonly<Record<string, VersionMergeState>> | undefined;
  onCreateChild: (() => void) | undefined;
  onSelect: () => void;
  onToggle: () => void;
}) {
  const services = createMemo(() => versionServices(props.issue, props.children));
  const pending = createMemo(() => pendingApprovalCount(props.children));
  const merged = () => (props.merges ? mergedChildCount(props.children, props.merges) : undefined);
  return (
    <div
      role="listitem"
      tabindex={0}
      aria-describedby={props.describedBy}
      class={["queue-item", "version-folder", { selected: props.selected }]}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      onKeyDown={(event) => openWithKeyboard(event, props.onSelect)}
    >
      <button
        type="button"
        class="version-toggle"
        aria-expanded={props.collapsed ? "false" : "true"}
        aria-label={`${props.collapsed ? "展开" : "收起"}版本 ${props.issue.versionName ?? props.issue.id}`}
        onClick={(event) => {
          event.stopPropagation();
          props.onToggle();
        }}
      >
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      <span class="version-folder-name">
        <strong title={props.issue.title}>{props.issue.versionName}</strong>
        <span class="version-folder-meta">
          <For each={services()}>{(service) => <span class="version-chip">{service.name}</span>}</For>
          <Show when={props.issue.status !== "resolved"} fallback={<span>已完成</span>}>
            <span class="version-merged">{merged() === undefined ? `${props.children.length} 个子工单` : `${merged()}/${props.children.length} 已合入`}</span>
          </Show>
        </span>
      </span>
      <span class="version-folder-actions">
        <Show when={pending()}>
          <span class="version-pending">待批准 {pending()}</span>
        </Show>
        <Show when={props.onCreateChild}>
          {(create) => (
            <button
              type="button"
              class="version-add-child"
              aria-label={`新建子工单 ${props.issue.versionName ?? props.issue.id}`}
              title="新建子工单"
              onClick={(event) => {
                event.stopPropagation();
                create()();
              }}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          )}
        </Show>
      </span>
    </div>
  );
}

/** A version's child Issue with its dependency hint and one state label; execution state stays the badge. */
function VersionChildRow(props: {
  issue: IssueExecutionItem;
  last: boolean;
  selected: boolean;
  describedBy: string;
  lookup: (key: string) => IssueExecutionItem | undefined;
  merges: Readonly<Record<string, VersionMergeState>> | undefined;
  onSelect: () => void;
}) {
  const state = () => versionChildState(props.issue, props.merges?.[props.issue.id]);
  const hint = createMemo(() => dependencyHint(props.issue, props.lookup, props.merges));
  return (
    <div
      role="listitem"
      tabindex={0}
      aria-describedby={props.describedBy}
      class={["queue-item", "version-child", { selected: props.selected, last: props.last }]}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      onKeyDown={(event) => openWithKeyboard(event, props.onSelect)}
    >
      <Badge status={executionBadge[executionState(props.issue).key]} />
      <span class="version-child-name">
        <span class="queue-title" title={props.issue.title}>
          {props.issue.title}
        </span>
        <span class="version-child-meta">
          <span class="issue-key">{props.issue.id}</span>
          <Show when={hint()}>{(value) => <span class={["version-dependency", { waiting: value().waiting }]}>· {value().text}</span>}</Show>
        </span>
      </span>
      <span class={`version-state ${state().tone}`}>{state().label}</span>
    </div>
  );
}
