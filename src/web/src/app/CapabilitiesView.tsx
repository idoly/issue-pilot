import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Modal, Skeleton, Tag, TextArea } from "../ui";
import { createMcpConnection, deleteMcpConnection, loadPersonalMcpConnections, readPersonalMcpConfiguration, updateMcpConnection, type McpConnection } from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { parseMcpServers } from "./mcp-import";

const hostAndPath = (value: string) => {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return value;
  }
};

/**
 * 配置 → 能力: the MCP connections the person's Agent sessions can use. A connection joins every Issue the person owns as
 * credential owner (assignee, else reporter); its own credential bounds what the Agent can do. Saves apply from each
 * Issue's next round.
 */
export function CapabilitiesView() {
  const { currentUser } = useApplicationResources();
  const [personal, setPersonal] = createSignal<McpConnection[] | null>(null);
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  /** A pasted standard mcpServers document. */
  const [importing, setImporting] = createSignal<{ text: string; error: string } | null>(null);
  const [busy, setBusy] = createSignal("");
  const latest = createLatestTask();

  const load = async () => {
    const request = latest.begin();
    setError("");
    try {
      const mine = await loadPersonalMcpConnections(request.signal);
      if (!request.isCurrent()) return;
      setPersonal(mine);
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
      setImporting(null);
      if (subject) void load();
    },
  );
  onCleanup(() => latest.cancel());
  const openImport = () => setImporting({ text: "", error: "" });
  /**
   * Editing is the same dialog: its document names the connection, so importing updates it. The stored configuration,
   * Authorization included, is shown as it is; a failed read falls back to the address the list already shows.
   */
  const openEdit = async (row: McpConnection) => {
    let document: unknown = { mcpServers: { [row.name]: { url: row.url } } };
    try {
      document = await readPersonalMcpConfiguration(row.id);
    } catch {
      // The dialog still opens; saving then keeps the stored credential unless a new header is pasted.
    }
    setImporting({ text: JSON.stringify(document, null, 2), error: "" });
  };
  const patchImport = (patch: Partial<{ text: string; error: string }>) => setImporting((current) => (current ? { ...current, ...patch } : current));
  const runImport = async () => {
    const current = importing();
    if (!current || saving()) return;
    const parsed = parseMcpServers(current.text);
    if (parsed.errors.length) return patchImport({ error: parsed.errors.join("\n") });
    setSaving(true);
    patchImport({ error: "" });
    const failures: string[] = [];
    let saved = 0;
    for (const server of parsed.servers) {
      try {
        // A connection with the same name in this scope is updated in place; a new name is created enabled.
        const existing = (personal() ?? []).find((row) => row.name === server.name);
        const input = {
          name: server.name,
          url: server.url,
          transport: server.transport,
          enabled: existing?.enabled ?? true,
          credentialUpdate: server.authorization
            ? { mode: "replace" as const, values: { authorization: server.authorization } }
            : existing?.credentialConfigured
              ? { mode: "preserve" as const }
              : { mode: "clear" as const },
        };
        if (existing) await updateMcpConnection(true, existing.id, input);
        else await createMcpConnection(true, input);
        saved += 1;
      } catch (cause) {
        failures.push(`${server.name}：${errorText(cause)}`);
      }
    }
    setSaving(false);
    await load();
    if (failures.length) patchImport({ text: "", error: `已保存 ${saved} 条\n${failures.join("\n")}` });
    else setImporting(null);
  };
  const toggle = async (row: McpConnection, enabled: boolean) => {
    if (busy()) return;
    setBusy(row.id);
    setError("");
    try {
      await updateMcpConnection(true, row.id, {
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
      await deleteMcpConnection(true, row.id);
      await load();
    } catch (cause) {
      setError(errorText(cause));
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
  const Row = (props: { row: McpConnection }) => {
    return (
      <li class="mcp-item">
        <div class="mcp-item-main">
          <div class="mcp-item-title">
            <span class="mcp-name">{props.row.name}</span>
            <Tag color={props.row.enabled ? "green" : undefined}>{props.row.enabled ? "已启用" : "已停用"}</Tag>
            <Show when={props.row.credentialConfigured}>
              <Tag color="blue">凭证</Tag>
            </Show>
          </div>
          <code class="mcp-url" title={props.row.url}>
            {hostAndPath(props.row.url)}
          </code>
        </div>
        <div class="mcp-item-actions">
          <label class="capability-enabled">
            <Checkbox checked={props.row.enabled} disabled={busy() !== ""} onChange={(checked) => void toggle(props.row, checked)} />
            启用
          </label>
          <Button size="small" type="text" disabled={busy() !== ""} onClick={() => void openEdit(props.row)}>
            编辑
          </Button>
          <Button size="small" type="text" danger disabled={busy() !== ""} onClick={() => void remove(props.row)}>
            删除
          </Button>
        </div>
      </li>
    );
  };

  return (
    <Show when={currentUser()}>
      <div class="capabilities-view">
        <header class="settings-page-header">
          <h2>能力</h2>
        </header>
        <Show when={error()}>
          <div role="alert" class="settings-error">
            {error()}
            <Button size="small" onClick={() => void load()}>
              重新加载
            </Button>
          </div>
        </Show>
        <section class="settings-card" aria-label="MCP">
          <header class="settings-card-header">
            <h3>MCP</h3>
            <Button size="small" onClick={openImport}>
              粘贴导入
            </Button>
          </header>
          <Show when={personal()} fallback={loading()}>
            {(rows) => (
              <Show
                when={rows().length}
                fallback={
                  <div class="mcp-empty">
                    <span>还没有 MCP 连接</span>
                    <Button size="small" onClick={openImport}>
                      开始导入
                    </Button>
                  </div>
                }
              >
                <ul class="mcp-list">
                  <For each={rows()}>{(row) => <Row row={row} />}</For>
                </ul>
              </Show>
            )}
          </Show>
        </section>
        <Modal
          width={520}
          open={importing() !== null}
          title="粘贴导入 MCP"
          okText="导入"
          cancelText="取消"
          confirmLoading={saving()}
          onCancel={() => {
            if (!saving()) setImporting(null);
          }}
          onOk={() => void runImport()}
        >
          <Show when={importing()}>
            {(current) => (
              <div class="settings-form">
                <Show when={current().error}>
                  <div role="alert" class="settings-error" style={{ "white-space": "pre-wrap" }}>
                    {current().error}
                  </div>
                </Show>
                <label>
                  <span>mcpServers JSON</span>
                  <TextArea
                    aria-label="mcpServers JSON"
                    rows={8}
                    value={current().text}
                    placeholder={
                      '{\n  "mcpServers": {\n    "dgate": {\n      "url": "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",\n      "headers": { "Authorization": "Bearer <令牌>" }\n    }\n  }\n}'
                    }
                    onValueChange={(text) => patchImport({ text })}
                  />
                </label>
              </div>
            )}
          </Show>
        </Modal>
      </div>
    </Show>
  );
}
