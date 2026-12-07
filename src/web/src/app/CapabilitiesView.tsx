import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Input, Modal, PasswordInput, Segmented, Skeleton, Tag } from "../ui";
import { Select } from "../ui/Select";
import { DGATE_ENDPOINTS, canManageDevelopmentConfiguration } from "../../../domain/contracts";
import {
  createMcpConnection,
  deleteMcpConnection,
  loadPersonalMcpConnections,
  loadServiceMcpConnections,
  testMcpConnection,
  updateMcpConnection,
  type McpConnection,
  type McpConnectionInput,
  type McpTestResult,
} from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";

const dgateRegions: Record<(typeof DGATE_ENDPOINTS)[number]["region"], string> = { "cn-hangzhou": "杭州", "cn-shanghai": "上海", "cn-beijing": "北京", "cn-shenzhen": "深圳" };
type Preset = "custom" | "dgate";
type Transport = McpConnectionInput["transport"];
/** Which list a dialog edits: the person's own connections or one service deployment's. */
type Scope = { personal: true } | { personal: false; serviceKey: string; environmentKey: string };
interface Draft {
  id: string | null;
  scope: Scope;
  preset: Preset;
  name: string;
  url: string;
  transport: Transport;
  enabled: boolean;
  secret: string;
  credentialConfigured: boolean;
  storedUrl: string;
  storedTransport: string;
}

const selectedDeployment = (scope: Scope) => (scope.personal || !scope.serviceKey ? undefined : `${scope.serviceKey}\u0000${scope.environmentKey}`);
const hostAndPath = (value: string) => {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return value;
  }
};

/**
 * 配置 → 能力: the MCP connections an Agent can use. Personal connections join every Issue the person owns as
 * credential owner (assignee, else reporter); service connections join that service deployment's Issues. Dgate is an
 * ordinary connection whose official host the server restricts to read-only tools. Saves apply from each Issue's next round.
 */
export function CapabilitiesView() {
  const { currentUser, configuration, configurationLoaded, refreshConfiguration } = useApplicationResources();
  const [personal, setPersonal] = createSignal<McpConnection[] | null>(null);
  const [service, setService] = createSignal<McpConnection[] | null>(null);
  const [error, setError] = createSignal("");
  const [draft, setDraft] = createSignal<Draft | null>(null);
  const [saveError, setSaveError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [busy, setBusy] = createSignal("");
  const [results, setResults] = createSignal<Record<string, { tools?: McpTestResult["tools"]; error?: string }>>({});
  const latest = createLatestTask();
  const developer = () => canManageDevelopmentConfiguration(currentUser());

  const load = async () => {
    const request = latest.begin();
    setError("");
    try {
      const [mine, services] = await Promise.all([loadPersonalMcpConnections(request.signal), loadServiceMcpConnections(request.signal)]);
      if (!request.isCurrent()) return;
      setPersonal(mine);
      setService(services.filter((row) => row.service !== null));
    } catch (cause) {
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  createEffect(
    () => currentUser()?.subject ?? "",
    (subject, previous) => {
      if (subject === previous) return;
      latest.cancel();
      setPersonal(null);
      setService(null);
      setDraft(null);
      setResults({});
      if (subject) void load();
    },
  );
  onCleanup(() => latest.cancel());
  // The service picker needs the configured deployments.
  createEffect(
    () => developer() && !configurationLoaded(),
    (needed) => {
      if (needed) void refreshConfiguration().catch(() => undefined);
    },
  );
  const deployments = createMemo(() =>
    configuration().services.flatMap((row) =>
      row.deployments.map((deployment) => ({
        value: `${row.key}\u0000${deployment.environmentKey}`,
        label: `${row.name} · ${deployment.environmentKey}`,
        serviceKey: row.key,
        environmentKey: deployment.environmentKey,
      })),
    ),
  );
  const serviceGroups = createMemo(() => {
    const groups = new Map<string, { label: string; rows: McpConnection[] }>();
    for (const row of service() ?? []) {
      const key = `${row.service!.serviceName} · ${row.service!.environmentKey}`;
      groups.set(key, { label: key, rows: [...(groups.get(key)?.rows ?? []), row] });
    }
    return [...groups.values()].sort((left, right) => left.label.localeCompare(right.label));
  });

  const open = (scope: Scope, row?: McpConnection) => {
    const dgate = row ? row.dgate : false;
    setSaveError("");
    setDraft({
      id: row?.id ?? null,
      scope,
      preset: dgate ? "dgate" : row ? "custom" : "dgate",
      name: row?.name ?? (scope.personal ? "dgate" : ""),
      url: row?.url ?? DGATE_ENDPOINTS[0].url,
      transport: row?.transport === "sse" ? "sse" : "streamable_http",
      enabled: row?.enabled ?? true,
      secret: "",
      credentialConfigured: row?.credentialConfigured ?? false,
      storedUrl: row?.url ?? "",
      storedTransport: row?.transport ?? "",
    });
  };
  const patchDraft = (patch: Partial<Draft>) => setDraft((current) => (current ? { ...current, ...patch } : current));
  const close = () => {
    if (!saving()) setDraft(null);
  };
  const save = async () => {
    const current = draft();
    if (!current || saving()) return;
    const name = current.name.trim();
    const url = current.url.trim();
    // Name only the fields the chosen type shows: Dgate takes its address from the region.
    const custom = current.preset === "custom";
    if (!name) return setSaveError(custom && !url ? "请填写名称和地址" : "请填写名称");
    if (!url) return setSaveError(custom ? "请填写地址" : "请选择地域");
    if (!current.scope.personal && !current.scope.serviceKey) return setSaveError("请选择服务和环境");
    const targetChanged = current.id !== null && (url !== current.storedUrl || current.transport !== current.storedTransport);
    const secret = current.secret.trim();
    if (!secret && current.credentialConfigured && targetChanged) return setSaveError("更换地址或传输方式时请重新填写凭证");
    if (!secret && current.preset === "dgate" && !current.credentialConfigured) return setSaveError("请填写 Dgate Access Token");
    const authorization = current.preset === "dgate" && secret && !/^bearer\s/i.test(secret) ? `Bearer ${secret}` : secret;
    const input: McpConnectionInput = {
      name,
      url,
      transport: current.preset === "dgate" ? "streamable_http" : current.transport,
      enabled: current.enabled,
      credentialUpdate: authorization ? { mode: "replace", values: { authorization } } : current.id && current.credentialConfigured ? { mode: "preserve" } : { mode: "clear" },
      ...(current.id === null && !current.scope.personal ? { serviceKey: current.scope.serviceKey, environmentKey: current.scope.environmentKey } : {}),
    };
    setSaving(true);
    setSaveError("");
    try {
      if (current.id) await updateMcpConnection(current.scope.personal, current.id, input);
      else await createMcpConnection(current.scope.personal, input);
      setDraft(null);
      await load();
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };
  const toggle = async (row: McpConnection, enabled: boolean) => {
    if (busy()) return;
    setBusy(row.id);
    setError("");
    try {
      await updateMcpConnection(row.service === null, row.id, {
        name: row.name,
        url: row.url,
        transport: row.transport === "sse" ? "sse" : "streamable_http",
        enabled,
        credentialUpdate: row.credentialConfigured ? { mode: "preserve" } : { mode: "clear" },
      });
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  };
  const remove = async (row: McpConnection) => {
    if (busy() || !window.confirm(`删除 MCP 连接「${row.name}」？相关工单从下一轮对话起不再使用它。`)) return;
    setBusy(row.id);
    setError("");
    try {
      await deleteMcpConnection(row.service === null, row.id);
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  };
  const test = async (row: McpConnection) => {
    if (busy()) return;
    setBusy(row.id);
    try {
      const result = await testMcpConnection(row.service === null, row.id);
      setResults((current) => ({ ...current, [row.id]: { tools: result.tools } }));
    } catch (cause) {
      setResults((current) => ({ ...current, [row.id]: { error: errorText(cause) } }));
    } finally {
      setBusy("");
    }
  };

  const loading = () => (
    <Show when={!error()}>
      <div class="settings-loading">
        <Skeleton active paragraph={{ rows: 2 }} />
      </div>
    </Show>
  );
  const Row = (props: { row: McpConnection; editable: boolean }) => {
    const result = () => results()[props.row.id];
    return (
      <tr>
        <th scope="row">
          <span class="capability-name">{props.row.name}</span>
          <Show when={props.row.dgate}>
            <Tag>Dgate 只读</Tag>
          </Show>
          <Show when={props.row.generated}>
            <Tag>DBHub</Tag>
          </Show>
        </th>
        <td>
          <Show when={!props.row.generated} fallback={<span class="settings-muted">在「服务」中按部署配置数据库</span>}>
            <code>{hostAndPath(props.row.url)}</code>
          </Show>
          <Show when={result()}>
            {(value) => (
              <p class={value().error ? "capability-test capability-test-error" : "capability-test"} role="status">
                {value().error ??
                  `${value().tools!.length} 个工具：${
                    value()
                      .tools!.map((tool) => tool.name)
                      .join("、") || "无"
                  }`}
              </p>
            )}
          </Show>
        </td>
        <td class="capability-actions">
          <Show when={props.editable && !props.row.generated}>
            <label class="capability-enabled">
              <Checkbox checked={props.row.enabled} disabled={busy() !== ""} onChange={(checked) => void toggle(props.row, checked)} />
              启用
            </label>
            <Button size="small" type="text" disabled={busy() !== ""} onClick={() => void test(props.row)}>
              {busy() === props.row.id ? "测试中…" : "测试"}
            </Button>
            <Button
              size="small"
              type="text"
              disabled={busy() !== ""}
              onClick={() => open(props.row.service ? { personal: false, serviceKey: props.row.service.serviceKey, environmentKey: props.row.service.environmentKey } : { personal: true }, props.row)}
            >
              编辑
            </Button>
            <Button size="small" type="text" danger disabled={busy() !== ""} onClick={() => void remove(props.row)}>
              删除
            </Button>
          </Show>
        </td>
      </tr>
    );
  };

  return (
    <Show when={currentUser()}>
      <div class="capabilities-view">
        <header class="settings-page-header">
          <h2>能力</h2>
          <span>Agent 在工单中可用的 MCP 连接；保存后各工单从下一轮对话开始生效</span>
        </header>
        <Show when={error()}>
          <div role="alert" class="settings-error">
            {error()}
            <Button size="small" onClick={() => void load()}>
              重新加载
            </Button>
          </div>
        </Show>
        <section class="settings-card" aria-label="我的 MCP">
          <header class="settings-card-header">
            <h3>我的 MCP</h3>
            <span>在你负责的工单（处理人；未分配时为报告人）中可用，别人指派给你的工单也会使用；正式、测试和开发环境都适用</span>
            <Button size="small" onClick={() => open({ personal: true })}>
              添加
            </Button>
          </header>
          <Show when={personal()} fallback={loading()}>
            {(rows) => (
              <Show when={rows().length} fallback={<p class="settings-empty">还没有个人 MCP。可添加 Dgate 或任何 HTTPS MCP 服务。</p>}>
                <div class="settings-table-wrap">
                  <table class="settings-table capability-table">
                    <tbody>
                      <For each={rows()}>{(row) => <Row row={row} editable />}</For>
                    </tbody>
                  </table>
                </div>
              </Show>
            )}
          </Show>
        </section>
        <section class="settings-card" aria-label="服务 MCP">
          <header class="settings-card-header">
            <h3>服务 MCP</h3>
            <span>按服务和环境提供给该服务的工单（入口或协作服务）</span>
            <Show when={developer()}>
              <Button size="small" onClick={() => open({ personal: false, serviceKey: "", environmentKey: "" })}>
                添加
              </Button>
            </Show>
          </header>
          <Show when={service()} fallback={loading()}>
            <Show when={serviceGroups().length} fallback={<p class="settings-empty">还没有服务 MCP。</p>}>
              <div class="settings-table-wrap">
                <table class="settings-table capability-table">
                  <For each={serviceGroups()}>
                    {(group) => (
                      <tbody>
                        <tr class="capability-group">
                          <th scope="rowgroup" colspan={3}>
                            {group.label}
                          </th>
                        </tr>
                        <For each={group.rows}>{(row) => <Row row={row} editable={developer()} />}</For>
                      </tbody>
                    )}
                  </For>
                </table>
              </div>
            </Show>
          </Show>
        </section>
        <Modal
          width={480}
          open={draft() !== null}
          title={draft()?.id ? "编辑 MCP 连接" : draft()?.scope.personal ? "添加我的 MCP" : "添加服务 MCP"}
          okText="保存"
          cancelText="取消"
          confirmLoading={saving()}
          onCancel={close}
          onOk={() => void save()}
        >
          <Show when={draft()}>
            {(current) => (
              <div class="settings-form">
                <Show when={saveError()}>
                  <div role="alert" class="settings-error">
                    {saveError()}
                  </div>
                </Show>
                <Show when={!current().scope.personal && current().id === null}>
                  <div class="settings-form-field">
                    <span>服务和环境</span>
                    <Select
                      aria-label="服务和环境"
                      showSearch
                      placeholder="选择服务部署"
                      options={deployments()}
                      value={selectedDeployment(current().scope)}
                      onChange={(value) => {
                        const choice = deployments().find((option) => option.value === value);
                        if (choice) patchDraft({ scope: { personal: false, serviceKey: choice.serviceKey, environmentKey: choice.environmentKey } });
                      }}
                    />
                  </div>
                </Show>
                <Show when={current().id === null}>
                  <div class="settings-form-field">
                    <span>类型</span>
                    <Segmented
                      aria-label="MCP 类型"
                      value={current().preset}
                      options={[
                        { value: "dgate", label: "Dgate 数据网关" },
                        { value: "custom", label: "自定义" },
                      ]}
                      onChange={(preset) => patchDraft({ preset, url: preset === "dgate" ? DGATE_ENDPOINTS[0].url : "", name: current().name || (preset === "dgate" ? "dgate" : "") })}
                    />
                  </div>
                </Show>
                <label>
                  <span>名称</span>
                  <Input aria-label="MCP 名称" value={current().name} placeholder="如 dgate、docs" onValueChange={(name) => patchDraft({ name })} />
                </label>
                <Show
                  when={current().preset === "dgate"}
                  fallback={
                    <>
                      <label>
                        <span>地址</span>
                        <Input aria-label="MCP 地址" value={current().url} placeholder="https://…" onValueChange={(url) => patchDraft({ url })} />
                      </label>
                      <div class="settings-form-field">
                        <span>传输</span>
                        <Segmented
                          aria-label="MCP 传输"
                          value={current().transport}
                          options={[
                            { value: "streamable_http", label: "Streamable HTTP" },
                            { value: "sse", label: "SSE" },
                          ]}
                          onChange={(transport) => patchDraft({ transport })}
                        />
                      </div>
                    </>
                  }
                >
                  <div class="settings-form-field">
                    <span>地域</span>
                    <Segmented
                      aria-label="Dgate 地域"
                      value={DGATE_ENDPOINTS.some((endpoint) => endpoint.url === current().url) ? current().url : DGATE_ENDPOINTS[0].url}
                      options={DGATE_ENDPOINTS.map((endpoint) => ({ value: endpoint.url, label: dgateRegions[endpoint.region] }))}
                      onChange={(url) => patchDraft({ url })}
                    />
                  </div>
                </Show>
                <label>
                  <span>{current().preset === "dgate" ? "Access Token" : "Authorization 请求头"}</span>
                  <PasswordInput
                    aria-label="MCP 凭证"
                    value={current().secret}
                    placeholder={current().credentialConfigured ? "留空保留原值" : current().preset === "dgate" ? "" : "如 Bearer xxx，可留空"}
                    onValueChange={(secret) => patchDraft({ secret })}
                  />
                </label>
                <p class="settings-note">
                  {current().preset === "dgate"
                    ? "只填 Token，保存后不回显；地域需与 Token 一致。Agent 只能使用 Dgate 的只读工具，SQL 仅允许单条只读语句，能访问的数据由 Token 的 Dgate 权限决定。"
                    : "仅支持 HTTPS 远程 MCP；凭证保存后不回显。能给你负责的工单发消息的人都能让 Agent 以此凭证调用工具，请使用只读、最小权限的令牌；只读提示仅作说明，实际权限由 MCP 服务自身控制。"}
                </p>
              </div>
            )}
          </Show>
        </Modal>
      </div>
    </Show>
  );
}
