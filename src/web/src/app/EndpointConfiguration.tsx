import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Segmented, Skeleton } from "../ui";
import { Copy } from "../ui/icons";
import { loadApplicationEndpoints, type ApplicationEndpoint } from "../data/client";
import { createLatestTask } from "../data/latest";
import { copyText } from "../ui/clipboard";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";

const clientFormats = [
  { value: "json", label: "Pi / Cursor / Claude Code", guidance: "加入 ~/.pi/agent/mcp.json、.cursor/mcp.json 或 .mcp.json 的已有配置" },
  { value: "vscode", label: "VS Code", guidance: "把 servers 条目加入 .vscode/mcp.json" },
  { value: "codex", label: "Codex", guidance: "追加到 ~/.codex/config.toml" },
] as const;

export function EndpointConfiguration() {
  const { currentUser } = useApplicationResources();
  const [endpoints, setEndpoints] = createSignal<ApplicationEndpoint[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal("");
  const [copied, setCopied] = createSignal("");
  const [copyError, setCopyError] = createSignal("");
  const [format, setFormat] = createSignal<(typeof clientFormats)[number]["value"]>("json");
  const latest = createLatestTask();
  const load = async () => {
    const request = latest.begin();
    setLoading(true);
    setError("");
    try {
      const value = await loadApplicationEndpoints(request.signal);
      if (request.isCurrent()) setEndpoints(value.endpoints);
    } catch (cause) {
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      if (request.isCurrent()) setLoading(false);
      request.finish();
    }
  };
  // A resource refresh republishes the same person as a new object; only an actual identity change reloads.
  let loadedSubject: string | undefined;
  createEffect(
    () => currentUser()?.subject,
    (subject) => {
      if (subject === loadedSubject) return;
      loadedSubject = subject;
      setEndpoints([]);
      setCopied("");
      setCopyError("");
      void load();
    },
  );
  onCleanup(() => latest.cancel());
  const url = (endpoint: ApplicationEndpoint) => new URL(endpoint.path, window.location.origin).href;
  const client = () => clientFormats.find((client) => client.value === format())!;
  const configuration = (endpoint: ApplicationEndpoint) => {
    const subject = currentUser()?.subject;
    if (!subject) return "";
    if (format() === "codex") return `[mcp_servers.issue-pilot]\nurl = ${JSON.stringify(url(endpoint))}\nhttp_headers = { "X-Issue-Pilot-Subject" = ${JSON.stringify(subject)} }`;
    return JSON.stringify({ [format() === "vscode" ? "servers" : "mcpServers"]: { "issue-pilot": { type: "http", url: url(endpoint), headers: { "X-Issue-Pilot-Subject": subject } } } }, null, 2);
  };
  const copyKey = (endpoint: ApplicationEndpoint) => `${currentUser()?.subject}:${endpoint.path}:${format()}`;
  const copy = async (endpoint: ApplicationEndpoint) => {
    const text = configuration(endpoint);
    if (!text) return;
    const key = copyKey(endpoint);
    setCopied("");
    setCopyError("");
    try {
      await copyText(text);
      if (key === copyKey(endpoint)) setCopied(key);
    } catch {
      if (key === copyKey(endpoint)) setCopyError("复制失败，请选中下方配置手动复制。");
    }
  };
  return (
    <main class="endpoint-configuration">
      <header class="settings-page-header">
        <h2>MCP 端点</h2>
        <span>让 Pi、Cursor、Claude Code、VS Code、Codex 等客户端直接创建和跟进工单</span>
      </header>
      <section class="endpoint-list" aria-label="端点说明">
        <Show when={error()}>
          <div class="settings-error" role="alert">
            {error()}
            <Button
              size="small"
              onClick={() => {
                void load();
              }}
            >
              重试
            </Button>
          </div>
        </Show>
        <Show
          when={!loading()}
          fallback={
            <div class="settings-card settings-loading">
              <Skeleton active paragraph={{ rows: 5 }} />
            </div>
          }
        >
          <For
            each={endpoints()}
            fallback={
              <Show when={!error()}>
                <div class="settings-card settings-empty">暂无可用端点</div>
              </Show>
            }
          >
            {(endpoint) => (
              <article class="endpoint-description">
                <section class="settings-card endpoint-config" aria-label="客户端接入配置">
                  <header class="settings-card-header">
                    <h3>接入客户端</h3>
                    <Segmented
                      aria-label="接入客户端"
                      value={format()}
                      options={clientFormats.map(({ value, label }) => ({ value, label }))}
                      onChange={(value) => {
                        setFormat(value);
                        setCopied("");
                        setCopyError("");
                      }}
                    />
                  </header>
                  <div class="endpoint-config-body">
                    <Show when={currentUser()} fallback={<p class="settings-note">连接身份加载后即可复制配置。</p>}>
                      <pre class="ip-scrollbar" aria-label="MCP 客户端配置">
                        <code>{configuration(endpoint)}</code>
                      </pre>
                    </Show>
                    <div class="endpoint-copy-row">
                      <Button
                        type="primary"
                        icon={<Copy size={14} />}
                        disabled={!currentUser()?.subject}
                        onClick={() => {
                          void copy(endpoint);
                        }}
                      >
                        {copied() === copyKey(endpoint) ? "已复制配置" : "复制配置"}
                      </Button>
                      <span class="settings-note">{client().guidance}</span>
                    </div>
                    <Show when={copyError()}>
                      <p class="settings-error" role="alert">
                        {copyError()}
                      </p>
                    </Show>
                    <p class="settings-note">配置使用当前身份{currentUser() ? `「${currentUser()!.name}」` : ""}。给别人配置前先在头像菜单切换身份；网关认证需在客户端另行配置。</p>
                    <span class="visually-hidden" role="status">
                      {copied() ? "复制成功" : ""}
                    </span>
                  </div>
                </section>
                <section class="settings-card endpoint-tools" aria-label="可用工具">
                  <header class="settings-card-header">
                    <h3>工具</h3>
                    <span>{endpoint.tools.length} 个</span>
                  </header>
                  <div class="endpoint-tool-list ip-scrollbar" role="region" aria-label="工具列表" tabindex={0}>
                    <For each={endpoint.tools}>
                      {(tool) => (
                        <div class="endpoint-tool">
                          <code>{tool.name}</code>
                          <p>{tool.description}</p>
                        </div>
                      )}
                    </For>
                  </div>
                  <Show when={!endpoint.readOnly}>
                    <p class="endpoint-tools-hint">连接后先用 users_list 确认身份、services_list 查看服务，再创建工单或发消息；用 issue_get 和 issue_conversation 查看进展和回复。</p>
                  </Show>
                </section>
              </article>
            )}
          </For>
        </Show>
      </section>
    </main>
  );
}
