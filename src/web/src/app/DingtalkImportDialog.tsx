import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { Button, Input, Modal, Select } from "../ui";
import {
  importDingtalkRecords,
  issueScopeForWorkMode,
  loadDingtalkSource,
  type DingtalkImportResponse,
  type DingtalkSourceResponse,
  type IssuePriority,
  type IssueWorkMode,
  type Person,
} from "../data/client";
import { IssueCreatedError } from "../../../issues/creation-receipt";
import { creationNoticeText } from "./IssueCreationNotice";
import { createLatestTask } from "../data/latest";
import { useApplicationResources } from "./ApplicationResources";
import { availableWorkModes, priorityOptions, servicesForWorkMode } from "./model";
import { errorText, type ErrorTexts } from "./error-text";

const errors: ErrorTexts = {
  invalid_dingtalk_record_url: "请输入包含 dentryUuid、sheetId 和 rowId 的钉钉单条记录链接。",
  dingtalk_configuration_invalid: "钉钉配置无效，请检查钉钉偏好配置。",
  dingtalk_connection_failed: "钉钉连接失败，请检查连接和凭证。",
  dingtalk_read_failed: "钉钉读取失败，请重试或检查记录访问权限。",
  dingtalk_fields_changed: "字段映射不存在或有重名，请检查个人或共享字段映射。",
  dingtalk_columns_required: "请配置钉钉标题字段映射。",
  dingtalk_record_not_found: "记录不存在或无权访问。",
  dingtalk_record_invalid: "记录标题为空或内容超出工单长度，请检查记录。",
  dingtalk_manual_match_ambiguous: "同一服务和环境中有多个同名手工工单，请先核对工单再导入。",
  dingtalk_attachment_host_not_allowed: "附件下载地址尚未受信任，请检查附件存储配置。",
  dingtalk_attachment_download_failed: "附件下载失败，工单未创建，可重试。",
  dingtalk_attachment_size_changed: "附件大小已变化，请重试。",
  invalid_dingtalk_attachments: "附件信息无效，请检查记录。",
  dingtalk_request_cancelled_or_timed_out: "导入已取消或超时；请先核对是否已有工单，再重试。",
  invalid_current_subject: "当前用户已停用或不存在。",
  developer_role_required: "当前用户无权使用所选处理方式。",
};
const message = (error: unknown) => (error instanceof Error ? errorText(error, errors, "导入失败，请检查配置后重试。") : "导入失败，请重试。");
const attachmentNotice = (warning: NonNullable<DingtalkImportResponse["attachmentWarning"]>) =>
  warning.status === "incomplete" ? `以下附件未导入，请打开工单补传原件：${warning.missing.join("、")}` : "未能核对钉钉附件，请打开工单与原记录核对。";

/**
 * The DingTalk import dialog for the "新建" menu. The caller owns `open`; an identity change closes it so
 * no import is started or reported under the previous identity.
 */
export function DingtalkImport(props: { open: boolean; onClose: () => void; onOpenIssue: (key: string) => boolean }) {
  const { currentUser } = useApplicationResources();
  createEffect(
    () => currentUser()?.subject,
    (subject, previous) => {
      if (previous !== undefined && subject !== previous) props.onClose();
    },
  );
  return <Show when={props.open && currentUser()}>{(user) => <DingtalkImportDialog user={user()} onClose={props.onClose} onOpenIssue={props.onOpenIssue} />}</Show>;
}

export function DingtalkImportDialog(props: { user: Person; onClose: () => void; onOpenIssue: (key: string) => boolean }) {
  const { catalog } = useApplicationResources(),
    subject = untrack(() => props.user.subject);
  const [source, setSource] = createSignal<DingtalkSourceResponse | null>(null);
  const [url, setUrl] = createSignal("");
  const [busy, setBusy] = createSignal<"defaults" | "import" | "">("defaults");
  const [error, setError] = createSignal("");
  const [results, setResults] = createSignal<DingtalkImportResponse[]>([]);
  const [workMode, setWorkMode] = createSignal<IssueWorkMode>("production_analysis");
  const [service, setService] = createSignal("");
  const [priority, setPriority] = createSignal<IssuePriority>("p2");
  const latest = createLatestTask();
  let disposed = false;
  const begin = () => latest.begin();
  const current = (task: { isCurrent(): boolean }) => !disposed && task.isCurrent();
  onCleanup(() => {
    disposed = true;
    latest.cancel();
  });
  const modes = createMemo(() => availableWorkModes(props.user.role, catalog().services));
  const services = createMemo(() => servicesForWorkMode(catalog().services, workMode()));
  createEffect(
    () => ({ modes: modes(), mode: workMode(), services: services(), selected: service() }),
    (value) => {
      if (!value.modes.some((mode) => mode.value === value.mode)) setWorkMode(value.modes[0]?.value ?? "production_analysis");
      if (!value.services.some((service) => service.key === value.selected)) setService(value.services[0]?.key ?? "");
    },
  );
  const defaults = async () => {
    const task = begin();
    try {
      const response = await loadDingtalkSource(task.signal);
      if (!current(task)) return;
      if (response.user.subject !== subject) throw new Error("invalid_current_subject");
      setSource(response);
      setUrl(response.url);
      // An unavailable connection has no import path; say why instead of leaving the button disabled silently.
      setError(response.connection.available ? "" : "尚未配置可用的钉钉导入连接，请联系管理员在全局 MCP 连接中配置。");
      if (response.environment) setWorkMode(modes().find((mode) => issueScopeForWorkMode(mode.value).environmentKind === response.environment)?.value ?? workMode());
    } catch (error) {
      if (current(task)) setError(message(error));
    } finally {
      if (current(task)) setBusy("");
      task.finish();
    }
  };
  void defaults();
  const submit = async () => {
    if (busy() || !url().trim() || !service() || !source()?.connection.available) return;
    const task = begin();
    setBusy("import");
    setError("");
    try {
      const response = await importDingtalkRecords({ url: url().trim(), serviceKey: service(), workMode: workMode(), priority: priority(), startAgent: true }, task.signal);
      if (!current(task)) return;
      if (response.user.subject !== subject) throw new Error("invalid_current_subject");
      setResults((values) => [...values.filter((row) => row.issueKey !== response.issueKey), response]);
      setUrl("");
      if (response.connectionCleanup === "failed") setError("工单结果已确认，但钉钉连接关闭失败；请联系管理员检查连接。");
      if (response.status === "created" && !response.attachmentWarning && response.connectionCleanup !== "failed" && props.onOpenIssue(response.issueKey)) props.onClose();
    } catch (error) {
      if (!current(task)) return;
      if (error instanceof IssueCreatedError) {
        setResults((rows) => [...rows.filter((row) => row.issueKey !== error.issueKey), { user: props.user, status: "created", issueKey: error.issueKey }]);
        setUrl("");
        setError(creationNoticeText(error));
      } else setError(message(error));
    } finally {
      if (current(task)) setBusy("");
      task.finish();
    }
  };
  // Closing during an import aborts the request; the server may already have created the Issue. Ask before
  // discarding the only in-page confirmation. Identity changes still close through the parent without this.
  const requestClose = () => {
    if (busy() === "import" && !window.confirm("导入仍在进行。关闭会中断本次导入，可能留下已创建的工单；请关闭后到工单列表核对。确认关闭？")) return;
    props.onClose();
  };
  return (
    <Modal
      open
      title="导入"
      width={800}
      onOk={() => {
        void submit();
      }}
      onCancel={requestClose}
      footer={
        <div class="dingtalk-footer">
          <Button onClick={requestClose}>关闭</Button>
          <Button
            type="primary"
            loading={busy() === "import"}
            disabled={Boolean(busy()) || !url().trim() || !service() || !source()?.connection.available}
            onClick={() => {
              void submit();
            }}
          >
            导入工单
          </Button>
        </div>
      }
    >
      <div class="dingtalk-import user-form">
        <label>
          <span>钉钉记录链接</span>
          <Input
            aria-label="钉钉记录链接"
            value={url()}
            disabled={Boolean(busy())}
            placeholder="https://alidocs.dingtalk.com/notable/record?dentryUuid=…&rowId=…&sheetId=…"
            onValueChange={(value) => {
              setUrl(value);
              // Keep the unavailable-connection explanation (and its retry) while the user edits the link.
              if (source()?.connection.available !== false) setError("");
            }}
          />
        </label>
        <div class="dingtalk-fields">
          <label>
            <span>入口服务</span>
            <Select aria-label="导入工单服务" value={service()} disabled={Boolean(busy())} options={services().map((service) => ({ value: service.key, label: service.name }))} onChange={setService} />
          </label>
          <label>
            <span>处理方式</span>
            <Select aria-label="导入工单处理方式" value={workMode()} disabled={Boolean(busy())} options={modes()} onChange={setWorkMode} />
          </label>
          <label>
            <span>优先级</span>
            <Select aria-label="导入工单优先级" value={priority()} disabled={Boolean(busy())} options={priorityOptions} onChange={setPriority} />
          </label>
        </div>
        <p class="dingtalk-note">导入这条记录和可下载的附件。重复导入只显示已有工单，不会补传附件。</p>
        <For each={results()}>
          {(row) => (
            <p role="status">
              {row.status === "created" ? "已创建" : `工单已存在${row.assignee ? `，当前处理人：${row.assignee.name || row.assignee.subject}` : "，当前未分配"}`}：
              <Button
                type="text"
                onClick={() => {
                  if (props.onOpenIssue(row.issueKey)) props.onClose();
                }}
              >
                {row.issueKey}
              </Button>
              <Show when={row.attachmentWarning}>
                {(warning) => (
                  <span role="alert" class="form-error">
                    {attachmentNotice(warning())}
                  </span>
                )}
              </Show>
            </p>
          )}
        </For>
        <Show when={error()}>
          <p role="alert" class="form-error">
            {error()}
            <Show when={!source() || !source()!.connection.available}>
              <Button
                size="small"
                loading={busy() === "defaults"}
                disabled={Boolean(busy())}
                onClick={() => {
                  setError("");
                  void defaults();
                }}
              >
                重新加载
              </Button>
            </Show>
          </p>
        </Show>
      </div>
    </Modal>
  );
}
