import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Checkbox, Modal, Skeleton, Tag, TextArea } from "../ui";
import {
  createPersonalMcpConnection,
  currentUserSubject,
  deletePersonalMcpConnection,
  loadPersonalMcpConnections,
  updatePersonalMcpConnection,
  type McpConnection,
  type McpConnectionInput,
} from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";
import { parseMcpServers } from "./mcp-import";

const hostAndPath = (value: string) => {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "无效地址";
  }
};

/**
 * 配置 → 能力: the MCP connections the person's Agent sessions can use. A connection joins every Issue the person owns as
 * credential owner (assignee, else reporter); its own credential bounds what the Agent can do. Saves apply from each
 * Issue's next round.
 */
export function CapabilitiesView() {
  const { currentUser } = useApplicationResources();
  const [personal, setPersonal] = createSignal<McpConnection[] | null>(null, { name: "personalMcpConnections" });
  const [error, setError] = createSignal("", { name: "personalMcpError" });
  const [busy, setBusy] = createSignal<"import" | "row" | null>(null, { name: "personalMcpMutation" });
  const saving = () => busy() === "import";
  const [importing, setImporting] = createSignal<{ text: string; error: string } | null>(null, { name: "personalMcpImport" });
  const reads = createLatestTask();
  const writes = createLatestTask();

  const load = async (subject: string | undefined) => {
    if (!subject || currentUserSubject() !== subject) return;
    const request = reads.begin();
    const isCurrent = () => request.isCurrent() && currentUserSubject() === subject;
    setError("");
    try {
      const mine = await loadPersonalMcpConnections(request.signal);
      if (isCurrent()) setPersonal(mine);
    } catch (cause) {
      if (isCurrent()) setError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  createEffect(
    () => currentUser()?.subject ?? "",
    (subject, previous) => {
      if (subject === previous) return;
      reads.cancel();
      writes.cancel();
      setPersonal(null);
      setImporting(null);
      setBusy(null);
      setError("");
      if (subject) void load(subject);
    },
    { name: "loadCurrentUsersMcpConnections" },
  );
  onCleanup(() => {
    reads.cancel();
    writes.cancel();
  });

  const mutate = async (kind: "import" | "row", operation: (isCurrent: () => boolean) => Promise<void>) => {
    const subject = currentUser()?.subject;
    if (busy() || !subject || currentUserSubject() !== subject) return;
    const request = writes.begin();
    // Requests already submitted can commit. Only cancel unsent writes and ignore stale results.
    const isCurrent = () => request.isCurrent() && currentUserSubject() === subject;
    setBusy(kind);
    setError("");
    try {
      await operation(isCurrent);
      if (isCurrent()) await load(subject);
    } catch (cause) {
      if (isCurrent()) setError(errorText(cause));
    } finally {
      if (isCurrent()) setBusy(null);
      request.finish();
    }
  };
  const openImport = () => setImporting({ text: "", error: "" });
  /** Editing is the same dialog: its document names the connection, so importing updates it. */
  const openEdit = (row: McpConnection) => {
    const value = { url: row.url, ...(row.transport === "sse" ? { type: "sse" } : {}), ...(row.authorization ? { headers: { Authorization: row.authorization } } : {}) };
    setImporting({ text: JSON.stringify({ mcpServers: { [row.name]: value } }, null, 2), error: "" });
  };
  const patchImport = (patch: Partial<{ text: string; error: string }>) => setImporting((current) => (current ? { ...current, ...patch } : current));
  const runImport = async () => {
    const current = importing();
    const rows = personal();
    if (!current || !rows || busy()) return;
    const parsed = parseMcpServers(current.text);
    if (parsed.errors.length) return patchImport({ error: parsed.errors.join("\n") });
    await mutate("import", async (isCurrent) => {
      patchImport({ error: "" });
      const failures: string[] = [];
      let saved = 0;
      for (const server of parsed.servers) {
        if (!isCurrent()) return;
        const existing = rows.find((row) => row.name === server.name);
        const input: McpConnectionInput = {
          name: server.name,
          url: server.url,
          transport: server.transport,
          enabled: existing?.enabled ?? true,
          credentialUpdate: server.authorization ? { mode: "replace", values: { authorization: server.authorization } } : existing?.credentialConfigured ? { mode: "preserve" } : { mode: "clear" },
        };
        try {
          if (existing) await updatePersonalMcpConnection(existing.id, input);
          else await createPersonalMcpConnection(input);
          saved += 1;
        } catch (cause) {
          failures.push(`${server.name}：${errorText(cause)}`);
        }
      }
      if (!isCurrent()) return;
      if (failures.length) patchImport({ text: "", error: `已保存 ${saved} 条\n${failures.join("\n")}` });
      else setImporting(null);
    });
  };
  const toggle = (row: McpConnection, enabled: boolean) =>
    mutate("row", async () => {
      await updatePersonalMcpConnection(row.id, {
        name: row.name,
        url: row.url,
        transport: row.transport,
        enabled,
        credentialUpdate: row.credentialConfigured ? { mode: "preserve" } : { mode: "clear" },
      });
    });
  const remove = (row: McpConnection) => {
    if (busy() || !window.confirm(`删除 MCP 连接「${row.name}」？相关工单从下一轮对话起不再使用它。`)) return;
    void mutate("row", () => deletePersonalMcpConnection(row.id));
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
          <code class="mcp-url" title={hostAndPath(props.row.url)}>
            {hostAndPath(props.row.url)}
          </code>
        </div>
        <div class="mcp-item-actions">
          <label class="capability-enabled">
            <Checkbox checked={props.row.enabled} disabled={Boolean(busy())} onChange={(checked) => void toggle(props.row, checked)} />
            启用
          </label>
          <Button size="small" type="text" disabled={Boolean(busy())} onClick={() => openEdit(props.row)}>
            编辑
          </Button>
          <Button size="small" type="text" danger disabled={Boolean(busy())} onClick={() => void remove(props.row)}>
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
            <Button size="small" disabled={Boolean(busy())} onClick={() => void load(currentUser()?.subject)}>
              重新加载
            </Button>
          </div>
        </Show>
        <section class="settings-card" aria-label="MCP">
          <header class="settings-card-header">
            <h3>MCP</h3>
            <Button size="small" disabled={!personal() || Boolean(busy())} onClick={openImport}>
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
                    <Button size="small" disabled={Boolean(busy())} onClick={openImport}>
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
                    disabled={saving()}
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
