import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { Button, Input, PasswordInput, Modal, Skeleton, Tag, TextArea } from "../ui";
import { createLatestTask } from "../data/latest";
import { hasAdministratorAccess, hasPersonalGitIdentity } from "../../../domain/contracts";
import {
  loadPersonalCredentials,
  loadSharedDmsCredentials,
  loadSharedSlsCredentials,
  updateAgentConfiguration,
  updatePersonalCredentials,
  updateSharedDmsCredentials,
  updateSharedSlsCredentials,
  type AgentModelSelection,
  type PersonalCredentialStatus,
  type PersonalCredentialUpdate,
  type SharedDmsCredentialStatus,
  type SharedSlsCredentialStatus,
} from "../data/client";
import { useApplicationResources } from "./ApplicationResources";
import { ModelCredentialDialog } from "./ModelCredentialDialog";
import { errorText } from "./error-text";
import { thinkingLevelLabel } from "./model";

type Group = "ticketops" | "model" | "git" | "dms" | "sls";
const groups: Array<{ key: Group; label: string; row: string }> = [
  { key: "model", label: "API Key", row: "模型 API Key" },
  { key: "git", label: "SSH Key", row: "SSH Key" },
  { key: "dms", label: "DMS", row: "DMS" },
  { key: "sls", label: "SLS", row: "SLS" },
  { key: "ticketops", label: "TicketOps", row: "TicketOps" },
];
const sharedGroups: readonly Group[] = ["model", "dms", "sls"];
// Personal-only groups never fall back to a shared group; say why in the shared column.
const personalOnlyNotes: Partial<Record<Group, string>> = {
  ticketops: "仅本人导入工单和 Bug 时使用",
  git: "不支持共享，开发 Git 只用本人身份",
};

export function PersonalCredentials() {
  const { currentUser, configuration, configurationLoaded, refreshConfiguration } = useApplicationResources();
  // Development Git uses only the person's own SSH identity, so the SSH Key row is for developers only.
  const visibleGroups = () => groups.filter((group) => group.key !== "git" || hasPersonalGitIdentity(currentUser()?.role));
  const [status, setStatus] = createSignal<PersonalCredentialStatus | null>(null);
  const [sharedDms, setSharedDms] = createSignal<SharedDmsCredentialStatus | null>(null);
  const [sharedSls, setSharedSls] = createSignal<SharedSlsCredentialStatus | null>(null);
  const [error, setError] = createSignal("");
  const [selected, setSelected] = createSignal<Group | null>(null);
  // The column a dialog was opened from decides whether it edits the person's own group or the shared one.
  const [shared, setShared] = createSignal(false);
  const [secret, setSecret] = createSignal("");
  const [accessKeyId, setAccessKeyId] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [saveError, setSaveError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const latest = createLatestTask();
  const isAdmin = () => hasAdministratorAccess(currentUser());
  const configured = (group: Group) => {
    const personal = status();
    switch (group) {
      case "ticketops":
        return Boolean(personal?.ticketops);
      case "model":
        return Boolean(personal?.model);
      case "git":
        return personal?.gitSshConfigured === true;
      case "dms":
        return personal?.productionDmsConfigured === true;
      case "sls":
        return personal?.productionSlsConfigured === true;
    }
  };
  const sharedConfigured = (group: Group) => (group === "model" ? configuration().agent.apiKeyConfigured : group === "dms" ? sharedDms()?.configured === true : sharedSls()?.configured === true);
  const targetConfigured = (group: Group) => (shared() ? sharedConfigured(group) : configured(group));
  const sharedModel = (): AgentModelSelection => {
    const agent = configuration().agent;
    return { provider: agent.provider, model: agent.model, thinkingLevel: agent.thinkingLevel, codemode: agent.codemode };
  };
  // A new personal group starts from the shared model so only the key has to be filled in.
  const modelInitial = () => (shared() ? sharedModel() : (status()?.model ?? sharedModel()));
  const dmsUrl = (sharedTarget = shared()) => (sharedTarget ? (sharedDms()?.url ?? "") : (status()?.productionDmsUrl ?? ""));
  // Signal writes are not readable until the next flush, so callers pass the new group and target explicitly.
  const resetDrafts = (group: Group | null, sharedTarget: boolean) => {
    const personal = group ? status() : null;
    let credential: string | undefined;
    if (group === "ticketops") credential = personal?.ticketops?.token;
    if (group === "git") credential = personal?.gitPrivateKey;
    if (group === "dms") credential = sharedTarget ? sharedDms()?.authorization : personal?.productionDmsAuthorization;
    if (group === "sls") credential = sharedTarget ? sharedSls()?.accessKeySecret : personal?.productionSlsAccessKeySecret;
    setSecret(credential ?? "");
    setAccessKeyId(group === "sls" ? (sharedTarget ? (sharedSls()?.accessKeyId ?? "") : (personal?.productionSlsAccessKeyId ?? "")) : "");
    setUrl(group === "ticketops" ? (personal?.ticketops?.baseUrl ?? sharedConfig.defaults.ticketopsSite) : group === "dms" ? dmsUrl(sharedTarget) : "");
    setSaveError("");
    setConflict(false);
  };
  const close = () => {
    setSelected(null);
    setShared(false);
    resetDrafts(null, false);
  };
  const load = async (admin: boolean) => {
    const request = latest.begin();
    setStatus(null);
    setSharedDms(null);
    setSharedSls(null);
    setError("");
    try {
      const [value, dms, sls] = await Promise.all([loadPersonalCredentials(), admin ? loadSharedDmsCredentials() : null, admin ? loadSharedSlsCredentials() : null]);
      if (request.isCurrent()) {
        setStatus(value);
        setSharedDms(dms);
        setSharedSls(sls);
      }
    } catch (cause) {
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  createEffect(
    () => `${currentUser()?.subject ?? ""}:${currentUser()?.role ?? ""}:${isAdmin()}`,
    (identity, previous) => {
      if (identity === previous) return;
      latest.cancel();
      close();
      setSaving(false);
      setStatus(null);
      setError("");
      const [subject, , admin] = identity.split(":");
      if (subject) void load(admin === "true");
    },
  );
  onCleanup(() => {
    latest.cancel();
  });
  const open = (group: Group, sharedTarget: boolean) => {
    close();
    if (group === "model" && !configurationLoaded()) void refreshConfiguration().catch(() => undefined);
    setShared(sharedTarget);
    setSelected(group);
    resetDrafts(group, sharedTarget);
  };
  // A selection the catalog no longer offers fails every round; say so where the owner can change it.
  const unavailableModel = (selection: { provider: string; model: string } | null | undefined) =>
    configurationLoaded() && Boolean(selection?.model) && !configuration().agentModels.some((option) => option.provider === selection!.provider && option.id === selection!.model);
  const unavailableTag = () => (
    <span class="credential-warning" title="模型目录里已没有这个模型或没有可用的密钥，使用它的工单会运行失败。请更换模型。">
      <Tag color="red">模型不可用</Tag>
    </span>
  );
  const sharedModelSummary = () => {
    const agent = configuration().agent;
    return `${agent.model} · 思考：${thinkingLevelLabel(agent.thinkingLevel)} · Codemode ${agent.codemode === "on" ? "开" : "关"}`;
  };
  const personalCell = (group: (typeof groups)[number]) => (
    <>
      <Show when={configured(group.key)} fallback={<span class="credential-note">{sharedGroups.includes(group.key) ? "未配置，使用共享" : "未配置"}</span>}>
        <Tag color="green">已配置</Tag>
      </Show>
      <Show when={group.key === "model" && unavailableModel(status()?.model)}>{unavailableTag()}</Show>
      <Button type="text" size="small" aria-label={`${configured(group.key) ? "更新" : "设置"}我的 ${group.label}`} disabled={saving()} onClick={() => open(group.key, false)}>
        {configured(group.key) ? "更新" : "设置"}
      </Button>
    </>
  );
  const sharedCell = (group: (typeof groups)[number]) => (
    <Show when={sharedGroups.includes(group.key)} fallback={<span class="credential-note">{personalOnlyNotes[group.key]}</span>}>
      <Show when={group.key !== "model" || configurationLoaded()} fallback={<span class="credential-note">—</span>}>
        <Show when={group.key === "model" && configuration().agent.model}>
          <code class="credential-model">{sharedModelSummary()}</code>
        </Show>
        <Show when={group.key === "model" && unavailableModel(configuration().agent)}>{unavailableTag()}</Show>
        <Show when={isAdmin() || group.key === "model"} fallback={<span class="credential-note">由管理员维护</span>}>
          <Tag color={sharedConfigured(group.key) ? "green" : "default"}>{sharedConfigured(group.key) ? "已配置" : "未配置"}</Tag>
        </Show>
        <Show when={isAdmin()}>
          <Button type="text" size="small" aria-label={`编辑共享 ${group.label}`} disabled={saving()} onClick={() => open(group.key, true)}>
            编辑
          </Button>
        </Show>
      </Show>
    </Show>
  );
  const saveModel = async (selection: AgentModelSelection | null, apiKey: string | undefined) => {
    const request = latest.begin();
    try {
      if (shared()) {
        const apiKeyUpdate = selection ? (apiKey ? { apiKey: { mode: "replace" as const, value: apiKey } } : {}) : { apiKey: { mode: "clear" as const } };
        // Runtime settings and the revision come from the same projection, so a stale snapshot is refused rather than restored.
        const { runtime, revision } = configuration().agent;
        await updateAgentConfiguration({ ...(selection ?? sharedModel()), runtime, expectedRevision: revision, ...apiKeyUpdate });
        await refreshConfiguration().catch(() => undefined);
        if (request.isCurrent()) close();
        return;
      }
      const credentials = status();
      if (!credentials) return;
      const model: NonNullable<PersonalCredentialUpdate["model"]> = selection ? { mode: "replace", ...selection, ...(apiKey ? { apiKey } : {}) } : { mode: "clear" };
      const value = await updatePersonalCredentials({ expectedRevision: credentials.revision, model });
      if (request.isCurrent()) {
        setStatus(value);
        close();
      }
    } catch (error) {
      if (request.isCurrent() && error instanceof Error && error.message === "configuration_changed") setConflict(true);
      throw error;
    } finally {
      request.finish();
    }
  };
  const saveShared = async (group: "dms" | "sls", clear: boolean, request: { isCurrent(): boolean }) => {
    if (group === "dms") {
      const current = sharedDms();
      if (!current) throw new Error("shared_credentials_not_loaded");
      const value = await updateSharedDmsCredentials(
        clear ? { expectedRevision: current.revision, mode: "clear" } : { expectedRevision: current.revision, mode: "replace", url: url().trim(), authorization: secret() },
      );
      if (request.isCurrent()) setSharedDms(value);
      return;
    }
    const current = sharedSls();
    if (!current) throw new Error("shared_credentials_not_loaded");
    const value = await updateSharedSlsCredentials(
      clear ? { expectedRevision: current.revision, mode: "clear" } : { expectedRevision: current.revision, mode: "replace", accessKeyId: accessKeyId(), accessKeySecret: secret() },
    );
    if (request.isCurrent()) setSharedSls(value);
  };
  const save = async (clear = false) => {
    const group = selected(),
      credentials = status();
    if (!group || !credentials || saving()) return;
    const supplied = Boolean(secret() || accessKeyId());
    if (!clear && !supplied) {
      // An unchanged group is retained by sending nothing; a changed address needs the secret again.
      if (group === "ticketops" && url().trim() !== credentials.ticketops?.baseUrl) {
        setSaveError("请填写此站点的 Access Token");
        return;
      }
      if (targetConfigured(group) && (group !== "dms" || url().trim() === dmsUrl())) {
        close();
        return;
      }
      setSaveError(!targetConfigured(group) ? "请填写凭证" : group === "dms" ? "更换地址时请填写 Authorization" : "请填写凭证");
      return;
    }
    if (!clear && (!secret().trim() || (group === "sls" && !accessKeyId().trim()) || ((group === "dms" || group === "ticketops") && !url().trim()))) {
      setSaveError("请填写完整凭证");
      return;
    }
    const request = latest.begin();
    setSaving(true);
    setSaveError("");
    try {
      if (shared() && (group === "dms" || group === "sls")) {
        await saveShared(group, clear, request);
        if (request.isCurrent()) close();
        return;
      }
      const input: PersonalCredentialUpdate = { expectedRevision: credentials.revision };
      if (group === "ticketops") input.ticketops = clear ? { mode: "clear" } : { mode: "replace", baseUrl: url().trim(), token: secret() };
      if (group === "git") input.git = clear ? { mode: "clear" } : { mode: "replace", type: "ssh", privateKey: secret() };
      if (group === "dms") input.production = { dms: clear ? { mode: "clear" } : { mode: "replace", url: url().trim(), authorization: secret() } };
      if (group === "sls") input.production = { sls: clear ? { mode: "clear" } : { mode: "replace", accessKeyId: accessKeyId(), accessKeySecret: secret() } };
      const value = await updatePersonalCredentials(input);
      if (request.isCurrent()) {
        setStatus(value);
        close();
      }
    } catch (cause) {
      if (request.isCurrent()) {
        setSaveError(errorText(cause));
        setConflict(cause instanceof Error && cause.message === "configuration_changed");
      }
    } finally {
      if (request.isCurrent()) setSaving(false);
      request.finish();
    }
  };
  const reloadCredentials = () => {
    // The shared model group is part of the application configuration, not the credential status.
    const sharedModelTarget = shared() && selected() === "model";
    close();
    if (sharedModelTarget) void refreshConfiguration().catch(() => undefined);
    void load(isAdmin());
  };
  const title = (group: Group | null) => {
    const label = groups.find((row) => row.key === group)?.label ?? "";
    return shared() ? `共享 ${label}` : `${group && configured(group) ? "更新" : "设置"} ${label}`;
  };
  const clearConfirmText = (group: Group | null) => {
    const label = groups.find((row) => row.key === group)?.label ?? "";
    if (shared()) return `清除共享 ${label}？所有未配置个人 ${label} 的人员都将无法使用它。`;
    if (group === "ticketops") return "清除 TicketOps 个人凭证？清除后无法导入新记录，已导入的工单不受影响。";
    if (group === "git") return "清除个人 SSH Key？清除后无法以你的身份执行开发 Git 操作。";
    return `清除个人 ${label}？清除后将使用共享凭证。`;
  };
  return (
    <Show when={currentUser()}>
      <section class="personal-credentials" aria-label="我的凭证">
        <header class="settings-page-header">
          <h2>我的凭证</h2>
          <span>支持共享的凭证优先使用个人配置</span>
        </header>
        <Show when={error()}>
          <div role="alert" class="settings-error">
            {error()}
            <Button
              size="small"
              onClick={() => {
                void load(isAdmin());
              }}
            >
              重试
            </Button>
          </div>
        </Show>
        <Show
          when={status()}
          fallback={
            <Show when={!error()}>
              <div class="settings-card settings-loading">
                <Skeleton active paragraph={{ rows: 4 }} />
              </div>
            </Show>
          }
        >
          <div class="settings-card">
            <table class="settings-table credential-table">
              <thead>
                <tr>
                  <th scope="col">凭证</th>
                  <th scope="col">我的</th>
                  <th scope="col">共享 · 管理员维护</th>
                </tr>
              </thead>
              <tbody>
                <For each={visibleGroups()}>
                  {(group) => (
                    <tr>
                      <th scope="row">{group.row}</th>
                      <td data-label="我的">
                        <div class="credential-cell">{personalCell(group)}</div>
                      </td>
                      <td data-label="共享">
                        <div class="credential-cell">{sharedCell(group)}</div>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
        <ModelCredentialDialog
          open={selected() === "model"}
          draftKey={`${currentUser()?.subject}:${currentUser()?.role}:${isAdmin()}:${shared()}`}
          onSavingChange={setSaving}
          title={title("model")}
          models={configuration().agentModels}
          initial={modelInitial()}
          initialKey={shared() ? configuration().agent.apiKey : (status()?.model?.apiKey ?? "")}
          keyConfigured={targetConfigured("model")}
          onClose={close}
          onReload={conflict() ? reloadCredentials : undefined}
          onSave={(selection, apiKey) => saveModel(selection, apiKey)}
          onClear={() => saveModel(null, undefined)}
          clearConfirmText={clearConfirmText("model")}
        />
        <Modal
          width={460}
          open={selected() !== null && selected() !== "model"}
          title={title(selected())}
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
              <div role="alert" class="settings-error">
                {saveError()}
                <Show when={conflict()}>
                  <Button size="small" onClick={reloadCredentials}>
                    重新加载
                  </Button>
                </Show>
              </div>
            </Show>
            <Show when={selected() === "ticketops"}>
              <label>
                <span>站点地址（Base URL）</span>
                <Input
                  aria-label="TicketOps 站点地址"
                  value={url()}
                  onValueChange={(value) => {
                    if (value !== url()) setSecret("");
                    setUrl(value);
                  }}
                />
              </label>
              <label>
                <span>Access Token</span>
                <PasswordInput aria-label="TicketOps Access Token" value={secret()} placeholder="粘贴本人令牌，无需 Bearer 前缀" onValueChange={setSecret} />
              </label>
              <span class="credential-note">保存时验证本人身份。更换站点后请重新填写令牌。</span>
            </Show>
            <Show when={selected() === "dms"}>
              <label>
                <span>DMS 地址</span>
                <Input aria-label="DMS 地址" value={url()} onValueChange={setUrl} />
              </label>
            </Show>
            <Show when={selected() === "sls"}>
              <label>
                <span>AccessKey ID</span>
                <Input aria-label="AccessKey ID" value={accessKeyId()} placeholder={selected() && targetConfigured(selected()!) ? "留空保留原值" : ""} onValueChange={setAccessKeyId} />
              </label>
            </Show>
            <Show when={selected() !== "ticketops"}>
              <label>
                <span>{selected() === "git" ? "SSH 私钥" : selected() === "dms" ? "Authorization" : "AccessKey Secret"}</span>
                <Show
                  when={selected() === "git"}
                  fallback={<Input aria-label="新凭证" value={secret()} placeholder={selected() && targetConfigured(selected()!) ? "留空保留原值" : ""} onValueChange={setSecret} />}
                >
                  <TextArea data-agent-secret="" aria-label="SSH 私钥" value={secret()} placeholder="留空保留原值" onValueChange={setSecret} autoSize={{ minRows: 5, maxRows: 10 }} />
                </Show>
              </label>
            </Show>
            <Show when={selected() && targetConfigured(selected()!)}>
              <Button
                danger
                type="text"
                size="small"
                disabled={saving()}
                onClick={() => {
                  if (window.confirm(clearConfirmText(selected()))) void save(true);
                }}
              >
                清除凭证
              </Button>
            </Show>
          </div>
        </Modal>
      </section>
    </Show>
  );
}
