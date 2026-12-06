import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Input, Modal, Segmented, Select, Skeleton } from "../ui";
import { Plus, Search } from "../ui/icons";
import { canManageDevelopmentConfiguration } from "../../../domain/contracts";
import { deleteRepository, loadRepositories, registerRepository, updateRepository, type ManagedRepository } from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { returnFocusToList } from "./list-focus";

const addressPrefix = (url: string) => url.slice(0, Math.max(url.lastIndexOf("/"), url.includes("://") ? -1 : url.indexOf(":")) + 1);
const repositoryName = (url: string) =>
  url
    .trim()
    .split(/[/:]/)
    .at(-1)
    ?.replace(/\.git$/, "") ?? "";
export function RepositoryManagement(props: { onSelectService?: (key: string) => void } = {}) {
  const { currentUser, refreshConfiguration, refreshCatalog } = useApplicationResources();
  const [rows, setRows] = createSignal<ManagedRepository[]>([]);
  const [group, setGroup] = createSignal("");
  // Most registered repositories are history; the page opens on the ones services use.
  const [usage, setUsage] = createSignal<"all" | "used" | "unused">("used");
  const [query, setQuery] = createSignal("");
  const groupOptions = createMemo(() => [...new Set(rows().map((row) => row.group))].sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value === "other" ? "其他" : value })));
  const sortedRows = createMemo(() => [...rows()].sort((left, right) => addressPrefix(left.url).localeCompare(addressPrefix(right.url)) || left.url.localeCompare(right.url)));
  const visibleRows = createMemo(() => {
    const selected = group(),
      needle = query().trim().toLowerCase(),
      mode = usage();
    return sortedRows().filter(
      (row) =>
        (!selected || row.group === selected) &&
        (mode === "all" || (mode === "used" ? row.services.length > 0 : row.services.length === 0)) &&
        (!needle || row.name.toLowerCase().includes(needle) || row.url.toLowerCase().includes(needle)),
    );
  });
  const filtered = () => Boolean(group() || query().trim());
  const inUseCount = createMemo(() => rows().filter((row) => row.services.length > 0).length);
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let list: HTMLDivElement | undefined;
  createEffect(
    () => `${group()}\u0000${usage()}\u0000${query()}`,
    () => {
      if (list) list.scrollTop = 0;
    },
  );
  const [loading, setLoading] = createSignal(true);
  // After the first load a reload keeps the table mounted, so row actions and focus survive a save.
  const [loaded, setLoaded] = createSignal(false);
  // A load failure hides the table; an action or shared-refresh failure keeps the loaded rows visible.
  const [loadError, setLoadError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  // The delete dialog shows its own failure; the page banner covers everything else.
  const error = () => loadError() || (remove() ? "" : actionError());
  const [saveError, setSaveError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  const [editing, setEditing] = createSignal<ManagedRepository | null>(null);
  const [name, setName] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [formGroup, setFormGroup] = createSignal<string | undefined>(undefined);
  const [newGroup, setNewGroup] = createSignal("");
  const formGroupOptions = () => [...groupOptions(), ...(groupOptions().some(({ value }) => value === "other") ? [] : [{ value: "other", label: "其他" }]), { value: "", label: "新建分组…" }];
  const [saving, setSaving] = createSignal(false);
  const [remove, setRemove] = createSignal<ManagedRepository | null>(null);
  let generation = 0;
  const loadTask = createLatestTask();
  const canEdit = () => canManageDevelopmentConfiguration(currentUser());
  const close = () => {
    setOpen(false);
    setEditing(null);
    setName("");
    setUrl("");
    setFormGroup(undefined);
    setNewGroup("");
    setSaveError("");
    setConflict(false);
  };
  const load = async () => {
    const request = loadTask.begin();
    setLoading(true);
    setLoadError("");
    try {
      const value = await loadRepositories(request.signal);
      if (request.isCurrent()) {
        setRows(value);
        setLoaded(true);
        if (group() && !value.some((row) => row.group === group())) setGroup("");
      }
    } catch (cause) {
      if (request.isCurrent()) setLoadError(errorText(cause));
    } finally {
      if (request.isCurrent()) setLoading(false);
      request.finish();
    }
  };
  createEffect(
    () => `${currentUser()?.subject ?? ""}:${currentUser()?.role ?? ""}`,
    (identity, previous) => {
      if (identity === previous) return;
      generation++;
      loadTask.cancel();
      close();
      setRemove(null);
      setSaving(false);
      setActionError("");
      setRows([]);
      setLoaded(false);
      setGroup("");
      setUsage("used");
      setQuery("");
      if (identity.split(":")[0]) void load();
      else setLoading(false);
    },
  );
  onCleanup(() => {
    generation++;
    loadTask.cancel();
  });
  const edit = (repository?: ManagedRepository) => {
    if (!canEdit()) return;
    setEditing(repository ?? null);
    setName(repository?.name ?? "");
    setUrl(repository?.url ?? "");
    setFormGroup(repository?.group);
    setNewGroup("");
    setSaveError("");
    setOpen(true);
  };
  const refresh = async (owner: number) => {
    if (owner === generation) setActionError("");
    const results = await Promise.allSettled([owner === generation ? load() : undefined, refreshConfiguration(), refreshCatalog()]);
    if (owner !== generation) return;
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") setActionError(errorText(failure.reason));
  };
  const save = async () => {
    if (saving() || !canEdit()) return;
    if (!url().trim()) {
      setSaveError("请填写仓库地址");
      return;
    }
    const selectedGroup = formGroup() === "" ? newGroup().trim() : formGroup();
    if (!selectedGroup) {
      setSaveError("请选择分组或填写新分组名称");
      return;
    }
    const owner = generation,
      target = editing();
    const input = { name: name().trim() || repositoryName(url()), url: url().trim(), group: selectedGroup };
    setSaving(true);
    setSaveError("");
    let rowKey = target?.id;
    try {
      if (target) await updateRepository(target.id, { ...input, expectedRevision: target.revision });
      else rowKey = (await registerRepository(input)).id;
      if (owner === generation) close();
      await refresh(owner);
    } catch (cause) {
      if (owner === generation) {
        if (open()) {
          setSaveError(errorText(cause));
          setConflict(cause instanceof Error && cause.message === "configuration_changed");
        } else setActionError(errorText(cause));
      }
    } finally {
      if (owner === generation) {
        setSaving(false);
        returnFocusToList(list, rowKey);
      }
    }
  };
  const confirmRemove = async () => {
    const target = remove();
    if (!target || saving() || !canEdit()) return;
    const owner = generation;
    setSaving(true);
    setActionError("");
    try {
      await deleteRepository(target.id);
      if (owner === generation) setRemove(null);
      await refresh(owner);
    } catch (cause) {
      if (owner === generation) setActionError(errorText(cause));
    } finally {
      if (owner === generation) {
        setSaving(false);
        returnFocusToList(list);
      }
    }
  };
  return (
    <section class="repository-management" aria-label="仓库管理">
      <header class="settings-page-header repository-toolbar">
        <h2>仓库</h2>
        <Segmented
          aria-label="使用状态"
          value={usage()}
          options={[
            { value: "used", label: <>在用 {inUseCount()}</> },
            { value: "unused", label: <>未使用 {rows().length - inUseCount()}</> },
            { value: "all", label: <>全部 {rows().length}</> },
          ]}
          onChange={setUsage}
        />
        <label class="repository-group-filter">
          <span>分组</span>
          <Select aria-label="仓库分组" value={group()} options={[{ value: "", label: "全部" }, ...groupOptions()]} onChange={setGroup} />
        </label>
        <div class="settings-page-actions">
          <Input class="settings-search" aria-label="搜索仓库" placeholder="名称或地址" allowClear prefix={<Search size={14} />} value={query()} onValueChange={setQuery} />
          <Show when={canEdit()}>
            <Button type="primary" icon={<Plus size={14} />} disabled={saving()} onClick={() => edit()}>
              登记仓库
            </Button>
          </Show>
        </div>
      </header>
      <Show when={error()}>
        <div class="settings-error" role="alert">
          {error()}
          <Button
            size="small"
            onClick={() => {
              void refresh(generation);
            }}
          >
            重试
          </Button>
        </div>
      </Show>
      <Show
        when={loaded() || !loading()}
        fallback={
          <div class="settings-card settings-loading">
            <Skeleton active paragraph={{ rows: 6 }} />
          </div>
        }
      >
        <Show when={!loadError()}>
          <div class="settings-card settings-list-card">
            <div ref={list} class="settings-table-scroll ip-scrollbar" role="region" aria-label="仓库列表" aria-busy={loading() ? "true" : "false"} tabindex={0}>
              <table class="settings-table">
                <colgroup>
                  <col class="repository-name-column" />
                  <col />
                  <col class="repository-group-column" />
                  <col class="repository-services-column" />
                  <col class="repository-actions-column" />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">名称</th>
                    <th scope="col">地址</th>
                    <th scope="col">分组</th>
                    <th scope="col">使用服务</th>
                    <th scope="col" aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  <For
                    each={visibleRows()}
                    fallback={
                      <tr>
                        <td colspan={5} class="settings-empty-cell">
                          {filtered()
                            ? "没有匹配的仓库"
                            : usage() === "used" && rows().length
                              ? "暂无在用仓库，切换到「全部」查看已登记的仓库"
                              : usage() === "unused" && rows().length
                                ? "所有仓库都在使用"
                                : "暂无仓库"}
                        </td>
                      </tr>
                    }
                  >
                    {(row) => (
                      <tr data-row-key={row.id}>
                        <td>
                          <strong title={row.name}>{row.name}</strong>
                        </td>
                        <td>
                          <code title={row.url}>{row.url}</code>
                        </td>
                        <td>{row.group === "other" ? "其他" : row.group}</td>
                        <td>
                          <For each={row.services} fallback="—">
                            {(service) => (
                              <button class="settings-service-link" type="button" title={service.name} onClick={() => props.onSelectService?.(service.key)}>
                                {service.name}
                              </button>
                            )}
                          </For>
                        </td>
                        <td>
                          <Show when={canEdit()}>
                            <div class="settings-row-actions">
                              <Button type="text" size="small" disabled={saving()} onClick={() => edit(row)}>
                                编辑
                              </Button>
                              <Show when={!row.services.length}>
                                <Button type="text" danger size="small" disabled={saving()} onClick={() => setRemove(row)}>
                                  删除
                                </Button>
                              </Show>
                            </div>
                          </Show>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </div>
        </Show>
      </Show>
      <Modal
        width={540}
        open={open()}
        title={editing() ? "编辑仓库" : "登记仓库"}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving()}
        onCancel={close}
        onOk={() => {
          void save();
        }}
      >
        <div class="settings-form">
          <Show when={saveError()}>
            <div class="settings-error" role="alert">
              {saveError()}
              <Show when={conflict()}>
                <Button
                  size="small"
                  onClick={() => {
                    close();
                    void load();
                  }}
                >
                  重新加载
                </Button>
              </Show>
            </div>
          </Show>
          <label>
            <span>仓库地址</span>
            <Input aria-label="仓库地址" value={url()} onValueChange={setUrl} />
          </label>
          <label>
            <span>显示名称</span>
            <Input aria-label="仓库显示名称" value={name()} placeholder="默认使用仓库名" onValueChange={setName} />
          </label>
          <div class="settings-form-field">
            <span>分组</span>
            <Select aria-label="仓库分组" value={formGroup()} options={formGroupOptions()} placeholder="请选择分组" showSearch onChange={setFormGroup} />
          </div>
          <Show when={formGroup() === ""}>
            <label>
              <span>新分组名称</span>
              <Input aria-label="新分组名称" value={newGroup()} onValueChange={setNewGroup} />
            </label>
          </Show>
          <Show when={editing()?.services.length}>
            <p class="muted">
              使用服务：
              {editing()
                ?.services.map((service) => service.name)
                .join("、")}
            </p>
          </Show>
        </div>
      </Modal>
      <Modal
        open={remove() !== null}
        title="删除仓库"
        okText="删除"
        cancelText="取消"
        confirmLoading={saving()}
        okButtonProps={{ danger: true }}
        onCancel={() => {
          setRemove(null);
          setActionError("");
        }}
        onOk={() => {
          void confirmRemove();
        }}
      >
        <p>删除“{remove()?.name}”？</p>
        <Show when={actionError()}>
          <div class="settings-error" role="alert">
            {actionError()}
          </div>
        </Show>
      </Modal>
    </section>
  );
}
