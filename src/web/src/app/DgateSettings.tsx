import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Button, Segmented, Skeleton } from "../ui";
import { hasAdministratorAccess } from "../../../domain/contracts";
import { loadDgateSwitch, updateDgateSwitch } from "../data/client";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { errorText } from "./error-text";

/** Administrator switch for Dgate tools. It saves on change; each Issue picks it up at its next round. */
export function DgateSettings() {
  const { currentUser } = useApplicationResources();
  const [enabled, setEnabled] = createSignal<boolean | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const latest = createLatestTask();
  const isAdmin = () => hasAdministratorAccess(currentUser());
  const load = async () => {
    const request = latest.begin();
    setEnabled(null);
    setError("");
    try {
      const value = await loadDgateSwitch(request.signal);
      if (request.isCurrent()) setEnabled(value.enabled);
    } catch (cause) {
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      request.finish();
    }
  };
  const save = async (next: boolean) => {
    const current = enabled();
    if (current === null || saving() || current === next) return;
    const request = latest.begin();
    setSaving(true);
    setError("");
    try {
      const value = await updateDgateSwitch(next);
      if (request.isCurrent()) setEnabled(value.enabled);
    } catch (cause) {
      // The control stays on the stored value; reloading shows what the server holds after an uncertain save.
      if (request.isCurrent()) setError(errorText(cause));
    } finally {
      if (request.isCurrent()) setSaving(false);
      request.finish();
    }
  };
  createEffect(
    () => ({ subject: currentUser()?.subject ?? "", admin: isAdmin() }),
    (identity, previous) => {
      if (identity.subject === previous?.subject && identity.admin === previous?.admin) return;
      latest.cancel();
      setEnabled(null);
      setSaving(false);
      setError("");
      if (identity.subject && identity.admin) void load();
    },
  );
  onCleanup(() => {
    latest.cancel();
  });
  return (
    <Show when={isAdmin()}>
      <section class="dgate-settings" aria-label="Dgate 数据网关">
        <header class="settings-page-header">
          <h2>Dgate 数据网关</h2>
          <span>默认关闭；切换后立即保存，各工单从下一轮对话开始生效</span>
        </header>
        <Show when={error()}>
          <div role="alert" class="settings-error">
            {error()}
            <Button size="small" onClick={() => void load()}>
              重新加载
            </Button>
          </div>
        </Show>
        <div class="settings-card parameter-section">
          <div class="parameter-section-head">
            <h3>Agent 使用 Dgate</h3>
            <Show
              when={enabled() !== null}
              fallback={
                <Show when={!error()}>
                  <Skeleton active paragraph={{ rows: 1 }} />
                </Show>
              }
            >
              <Segmented
                aria-label="Agent 使用 Dgate"
                value={enabled() ? "enabled" : "disabled"}
                options={[
                  { value: "disabled", label: "关闭" },
                  { value: "enabled", label: "启用" },
                ]}
                disabled={saving()}
                onChange={(value) => void save(value === "enabled")}
              />
            </Show>
          </div>
          <p>
            默认关闭，关闭时任何工单的 Agent 都看不到 Dgate。启用后，工单的凭证所有者（处理人，未分配时为报告人）在“我的凭证”中配置了个人 Dgate 时，Agent 可在正式、测试和开发环境使用阿里云 Agent Data
            Gateway 的只读工具；能访问哪些数据由该 Token 的 Dgate 权限决定，不受服务部署的查询目标限制。SQL 只允许单条只读语句，不支持需要人工确认的执行。
          </p>
        </div>
      </section>
    </Show>
  );
}
