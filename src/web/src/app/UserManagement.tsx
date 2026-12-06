import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Input, Modal, Segmented, Select, Skeleton, Tag } from "../ui";
import { Plus, Search } from "../ui/icons";
import { canEditManagedUser, canManageDevelopmentConfiguration, hasAdministratorAccess, USER_ROLES } from "../../../domain/contracts";
import { createUser, loadManagedUsers, updateUser, type ManagedUser, type UserRole } from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { returnFocusToList } from "./list-focus";

const roleNames: Record<UserRole, string> = { product: "产品", test: "测试", developer: "开发" };
export function UserManagement() {
  const { currentUser, refreshPeople } = useApplicationResources();
  const [rows, setRows] = createSignal<ManagedUser[]>([]);
  const [loading, setLoading] = createSignal(false);
  // After the first load a reload keeps the table mounted, so row actions and focus survive a save.
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [status, setStatus] = createSignal<"active" | "inactive">("active");
  const [open, setOpen] = createSignal(false);
  const [editing, setEditing] = createSignal<ManagedUser | null>(null);
  const [name, setName] = createSignal("");
  const [email, setEmail] = createSignal("");
  const [role, setRole] = createSignal<UserRole>("product");
  const [admin, setAdmin] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  let generation = 0;
  const loadTask = createLatestTask();
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let list: HTMLDivElement | undefined;
  const canEdit = (user?: ManagedUser) => canEditManagedUser(currentUser(), user);
  const visible = createMemo(() =>
    rows().filter((user) => user.active === (status() === "active") && `${user.name} ${user.email} ${user.subject}`.toLowerCase().includes(query().trim().toLowerCase())),
  );
  const activeCount = createMemo(() => rows().filter((user) => user.active).length);
  const close = () => {
    setOpen(false);
    setEditing(null);
    setName("");
    setEmail("");
    setSaveError("");
    setConflict(false);
  };
  const load = async () => {
    const request = loadTask.begin();
    setLoading(true);
    setError("");
    try {
      const value = await loadManagedUsers(request.signal);
      if (request.isCurrent()) {
        setRows(value);
        setLoaded(true);
      }
    } catch (cause) {
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      if (request.isCurrent()) setLoading(false);
      request.finish();
    }
  };
  // The management endpoint requires a developer; other roles get an explanation instead of a request
  // that can only fail.
  createEffect(
    () => {
      const user = currentUser();
      return {
        identity: `${user?.subject ?? ""}:${user?.role ?? ""}:${user?.isAdmin ?? false}`,
        allowsManagement: canManageDevelopmentConfiguration(user),
      };
    },
    ({ identity, allowsManagement }, previous) => {
      if (identity === previous?.identity) return;
      generation++;
      loadTask.cancel();
      close();
      setSaving(false);
      setRows([]);
      setLoaded(false);
      setQuery("");
      setStatus("active");
      if (identity.split(":")[0] && allowsManagement) void load();
    },
  );
  onCleanup(() => {
    generation++;
    loadTask.cancel();
  });
  const edit = (user?: ManagedUser) => {
    if (!canEdit(user)) return;
    setEditing(user ?? null);
    setName(user?.name ?? "");
    setEmail(user?.email ?? "");
    setRole(user?.role ?? "product");
    setAdmin(user?.isAdmin ?? false);
    setSaveError("");
    setOpen(true);
  };
  const refresh = async (owner: number) => {
    const results = await Promise.allSettled([owner === generation ? load() : undefined, refreshPeople()]);
    if (owner !== generation) return;
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") setError(errorText(failure.reason));
  };
  const save = async () => {
    if (saving() || !canEdit(editing() ?? undefined)) return;
    if (!name().trim() || !email().trim()) {
      setSaveError("请填写姓名和邮箱");
      return;
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email().trim())) {
      setSaveError("请填写有效的邮箱地址");
      return;
    }
    const owner = generation,
      target = editing();
    const subject = target?.subject ?? email().trim().toLowerCase();
    const input = { name: name().trim(), email: email().trim(), role: role(), ...(hasAdministratorAccess(currentUser()) ? { isAdmin: admin() } : {}) };
    setSaving(true);
    setSaveError("");
    try {
      if (target) await updateUser(target.subject, { ...input, expectedRevision: target.revision });
      else await createUser({ subject, ...input });
      if (owner === generation) close();
      await refresh(owner);
    } catch (cause) {
      if (owner === generation) {
        if (open()) {
          setSaveError(errorText(cause));
          setConflict(cause instanceof Error && cause.message === "configuration_changed");
        } else setError(errorText(cause));
      }
    } finally {
      if (owner === generation) {
        setSaving(false);
        returnFocusToList(list, subject);
      }
    }
  };
  const toggle = async (user: ManagedUser) => {
    if (saving() || !canEdit(user)) return;
    // Only deactivation removes access, so activation proceeds without a prompt.
    if (user.active && !window.confirm(`停用“${user.name}”？停用后不能再被选为处理人或抄送人，其负责的工单也无法运行 Agent。`)) return;
    const owner = generation;
    setSaving(true);
    setError("");
    try {
      await updateUser(user.subject, { active: !user.active, expectedRevision: user.revision });
      await refresh(owner);
    } catch (cause) {
      if (owner === generation) setError(errorText(cause));
    } finally {
      if (owner === generation) {
        setSaving(false);
        returnFocusToList(list, user.subject);
      }
    }
  };
  return (
    <section class="settings-members" aria-label="人员管理">
      <header class="settings-page-header">
        <h2>人员</h2>
        <Show when={canManageDevelopmentConfiguration(currentUser())}>
          <Segmented
            aria-label="人员状态"
            value={status()}
            options={[
              { value: "active", label: <>在用 {activeCount()}</> },
              { value: "inactive", label: <>已停用 {rows().length - activeCount()}</> },
            ]}
            onChange={setStatus}
          />
          <div class="settings-page-actions">
            <Input class="settings-search" aria-label="搜索人员" value={query()} placeholder="姓名或邮箱" allowClear prefix={<Search size={14} />} onValueChange={setQuery} />
            <Button type="primary" icon={<Plus size={14} />} disabled={saving()} onClick={() => edit()}>
              添加人员
            </Button>
          </div>
        </Show>
      </header>
      <Show when={canManageDevelopmentConfiguration(currentUser())} fallback={<p class="settings-note">人员管理仅对开发者开放；个人凭据请在“我的凭证”中管理。</p>}>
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
              <Skeleton active paragraph={{ rows: 4 }} />
            </div>
          }
        >
          <div class="settings-card settings-list-card">
            <div ref={list} class="settings-table-scroll ip-scrollbar" role="region" aria-label="人员列表" aria-busy={loading() ? "true" : "false"} tabindex={0}>
              <table class="settings-table users-management-table">
                <thead>
                  <tr>
                    <th scope="col">姓名</th>
                    <th scope="col">邮箱</th>
                    <th scope="col">角色</th>
                    <th scope="col">管理权限</th>
                    <th scope="col" aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  <For
                    each={visible()}
                    fallback={
                      <tr>
                        <td colspan={5} class="settings-empty-cell">
                          {query().trim() ? "没有匹配人员" : status() === "active" ? "暂无在用人员" : "暂无停用人员"}
                        </td>
                      </tr>
                    }
                  >
                    {(user) => (
                      <tr class={user.active ? "" : "settings-inactive"} data-row-key={user.subject}>
                        <td>
                          <strong>{user.name}</strong>
                        </td>
                        <td>
                          <code>{user.email || user.subject}</code>
                        </td>
                        <td>{roleNames[user.role]}</td>
                        <td>{user.isAdmin ? <Tag color="blue">管理</Tag> : "—"}</td>
                        <td>
                          <Show when={canEdit(user)}>
                            <div class="settings-row-actions">
                              <Button type="text" size="small" disabled={saving()} onClick={() => edit(user)}>
                                编辑
                              </Button>
                              <Button
                                type="text"
                                size="small"
                                danger={user.active}
                                disabled={saving()}
                                onClick={() => {
                                  void toggle(user);
                                }}
                              >
                                {user.active ? "停用" : "启用"}
                              </Button>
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
        width={520}
        open={open()}
        title={editing() ? "编辑人员" : "添加人员"}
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
            <span>姓名</span>
            <Input aria-label="人员姓名" value={name()} onValueChange={setName} />
          </label>
          <label>
            <span>邮箱</span>
            <Input aria-label="人员邮箱" type="email" value={email()} onValueChange={setEmail} />
          </label>
          <label>
            <span>角色</span>
            <Select
              aria-label="人员角色"
              value={role()}
              options={USER_ROLES.map((value) => ({ value, label: roleNames[value] }))}
              onChange={(value) => {
                if (typeof value === "string" && USER_ROLES.includes(value as UserRole)) setRole(value as UserRole);
              }}
            />
          </label>
          <Show when={hasAdministratorAccess(currentUser())}>
            <label class="settings-checkbox">
              <Checkbox checked={admin()} onChange={setAdmin} />
              管理权限
            </label>
          </Show>
        </div>
      </Modal>
    </section>
  );
}
