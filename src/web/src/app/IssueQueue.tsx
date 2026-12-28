import { Badge, Button, Input, Select, Skeleton, Tag } from "../ui";
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack } from "solid-js";

import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu";
import { ChevronDown, ChevronRight, Download, Pin, Plus, Search } from "../ui/icons";
import { IssueImport } from "./IssueImportDialog";
import { type ImportProvider, listIssuePins, setIssuePinned } from "../data/client";
import { CreateIssueDialog } from "./CreateIssueDialog";
import { createLatestTask } from "../data/latest";
import { errorText } from "./error-text";
import { useApplicationResources } from "./ApplicationResources";
import { selectedChoice } from "./IssueForm";
import { environmentName, executionBadge, executionState, localDateTime, priorityColor, relativeTime, statusLabel } from "./model";

import { inQueueScope, inQueueStatus, QUEUE_SCOPES, QUEUE_STATUSES, queueScopeContaining, type IssueListResource, type QueueMembership, type QueueScope, type QueueStatusFilter } from "./issue-list";

const queueScopeLabels: Record<QueueScope, string> = { assigned: "分配给我", reported: "我报告的", cc: "抄送我的", all: "全部" };
/** How an empty scope names what it holds; 全部 never offers itself. */
const emptyScopeLabels: Record<QueueScope, string> = { assigned: "分配给你的", reported: "你报告的", cc: "抄送你的", all: "" };

const queueStatusLabels: Record<QueueStatusFilter, string> = {
  active: "未解决",
  pending: statusLabel.pending,
  running: "执行中",
  failed: "执行失败",
  unassigned: "未分配",
  resolved: statusLabel.resolved,
  all: "全部工单",
};
export function IssueQueue(props: {
  selectedId: string;
  userSubject: string;
  issueList: IssueListResource;
  /** Application-owned so the scope survives remounting the Issue view. */
  scope: QueueScope;
  onScopeChange: (scope: QueueScope) => void;
  hidden?: boolean;
  keepExternalSelection?: boolean;
  reveal?: { key: string; subject: string; issue: QueueMembership };
  /** The status filter the queue opens with, such as a home page count's; it is then the person's to change. */
  initialStatus?: QueueStatusFilter | undefined;
  /** `automatic` marks the queue's own choice after its filters or rows changed, not the person's. */
  onSelect: (id: string, automatic?: boolean) => void;
  /** Opens an Issue created elsewhere, such as by a DingTalk import; false when navigation was refused. */
  onOpenIssue: (key: string) => boolean;
}) {
  const { catalog, catalogError, peopleError, refreshCatalog } = useApplicationResources();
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
  // A reveal published before identity loaded (empty subject) applies once the identity is known.
  let appliedReveal: typeof props.reveal;
  createEffect(
    () => {
      const reveal = props.reveal,
        subject = props.userSubject;
      return reveal && subject && (!reveal.subject || reveal.subject === subject) ? { reveal, subject } : undefined;
    },
    (pending) => {
      if (!pending || pending.reveal === appliedReveal) return;
      const { reveal, subject } = pending;
      appliedReveal = reveal;
      // Opening an Issue from elsewhere widens the queue scope instead of switching identity.
      props.onScopeChange(queueScopeContaining(reveal.issue, subject, untrack(scope)));
      setQuery("");
      setStatus((current) => (inQueueStatus(reveal.issue, current) ? current : "all"));
      setEnvironmentFilter("all");
      setServiceFilter("all");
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
  // What 全部 would show with the other filters kept, offered when the chosen scope shows nothing.
  const allScopeCount = createMemo(() => {
    if (filtered().length || scope() === "all") return 0;
    return passing("all").length;
  });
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
      if (filtered().some((row) => row.id === reveal.key)) return reveal;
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
      visible: filtered(),
      items: issues(),
      filter: JSON.stringify([props.userSubject, scope(), query().trim().toLowerCase(), status(), environmentFilter(), serviceFilter()]),
      keepExternalSelection: props.keepExternalSelection,
    }),
    ({ loading, selectedId, visible, items, filter, keepExternalSelection }) => {
      if (loading) return;
      const filterChanged = filter !== appliedFilter;
      appliedFilter = filter;
      // Background changes update rows, not navigation. Explicit filters and actual removal may select another Issue.
      if (!keepExternalSelection && !visible.some((row) => row.id === selectedId) && (filterChanged || !items.some((issue) => issue.id === selectedId))) {
        const next = visible[0]?.id ?? "";
        if (next !== selectedId) props.onSelect(next, true);
      }
    },
  );
  onCleanup(() => {
    disposed = true;
    pinsTask.cancel();
  });
  let openCreate: (() => void) | undefined;
  const openCreateIssue = () => openCreate?.();
  const [importProvider, setImportProvider] = createSignal<ImportProvider | null>(null);
  const emptyQueue = () => (
    <Show when={allScopeCount()} fallback={<div class="queue-empty">没有匹配的工单</div>}>
      {(count) => (
        <div class="queue-empty queue-scope-empty">
          <p>{emptyScopeLabels[scope()]} 0 张</p>
          <div class="queue-scope-empty-actions">
            <Button onClick={() => props.onScopeChange("all")}>查看全部（{count()}）</Button>
            <Button icon={<Plus size={15} />} onClick={openCreateIssue}>
              新建工单
            </Button>
          </div>
        </div>
      )}
    </Show>
  );
  return (
    <aside class="issue-queue" aria-label="工单队列" hidden={props.hidden}>
      <div class="queue-toolbar">
        <Input aria-label="搜索工单" placeholder="搜索工单" allowClear prefix={<Search size={15} />} value={query()} onValueChange={setQuery} />
        <div class="queue-create" role="group" aria-label="新建">
          <Button type="primary" icon={<Plus size={15} />} aria-label="新建工单" disabled={!props.userSubject} onClick={openCreateIssue}>
            新建
          </Button>
          <Menu>
            <MenuTrigger class="queue-create-more" aria-label="更多新建方式" disabled={!props.userSubject}>
              <ChevronDown size={14} />
            </MenuTrigger>
            <MenuContent class="app-menu" side="bottom" align="end" sideOffset={6}>
              <MenuItem value="create" onSelect={openCreateIssue}>
                <Plus size={14} aria-hidden="true" />
                新建工单
              </MenuItem>
              <MenuItem value="dingtalk" onSelect={() => setImportProvider("dingtalk")}>
                <Download size={14} aria-hidden="true" />
                从钉钉导入
              </MenuItem>
              <MenuItem value="ticketops" onSelect={() => setImportProvider("ticketops")}>
                <Download size={14} aria-hidden="true" />
                从 TicketOps 导入
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </div>
      <div class="queue-filter">
        <div class="queue-filter-controls">
          <Select
            aria-label="按范围筛选"
            value={scope()}
            onChange={(value) => {
              const selected = selectedChoice(value, QUEUE_SCOPES);
              if (selected) props.onScopeChange(selected);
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
            <Show when={filtered().length} fallback={emptyQueue()}>
              <div role="list" aria-label="工单">
                <For each={filtered()} keyed={(row) => row.id}>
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
      <IssueImport provider={importProvider()} onClose={() => setImportProvider(null)} onOpenIssue={props.onOpenIssue} />
    </aside>
  );
}
