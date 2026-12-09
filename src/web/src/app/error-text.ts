import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { errorMessage } from "../data/client";

const megabytes = (bytes: number) => `${Math.floor(bytes / 1024 / 1024)} MB`;

export type ErrorTexts = Readonly<Record<string, string>>;

/**
 * One user-facing message per server or client error code. Contexts pass overrides only where the
 * same code needs different advice; unknown codes stay visible as diagnostics unless a context
 * supplies its own fallback.
 */
const messages: ErrorTexts = {
  // Configuration and administration
  configuration_changed: "配置已被更新，请重新加载后再保存。当前输入已保留。",
  "invalid_application_parameter:dingtalkAttachmentHosts": "钉钉附件主机每行填一个主机名，不含协议、端口或路径，最多 100 个且不能重复。",
  "invalid_application_parameter:networkAllowedDomains": "Agent 网络基础白名单包含无效或重复的域名，最多填写 100 个。",
  invalid_issue_search_account_id: "请填写 32 位十六进制的 Cloudflare Account ID。",
  invalid_issue_search_token: "请填写有效的 Cloudflare API Token。",
  issue_search_account_token_required: "更换 Cloudflare 账号需要填写新 Token，或关闭搜索并清除旧 Token。",
  issue_search_credentials_required: "启用搜索需要填写 Cloudflare Account ID 和 API Token。",
  issue_sandbox_network_sync_failed: "参数已保存，但 Agent 沙箱网络规则同步失败；下次启动沙箱时会重试。如持续出现请联系管理员。",
  conflict: "该邮箱或仓库地址已存在。",
  invalid_user_email: "请填写有效的邮箱地址。",
  invalid_repository_url: "请填写有效的 HTTPS 或 SSH 仓库地址。",
  invalid_repository_group: "请填写 1 至 64 个字符的分组名称，不能包含控制字符。",
  repository_is_used_by_services: "仓库仍被服务使用，请先解除关联。",
  repository_has_development_bindings: "仍有未解决的开发工单在这个仓库上保留代码分支，修改地址或移除仓库会让它们换到新分支。请先解决这些工单后再保存。",
  repository_required: "请至少选择一个关联仓库。",
  invalid_service_deployment: "环境部署配置包含无法识别的字段，请刷新页面后重新提交。",
  deployment_save_failed: "环境部署保存失败，请重新加载确认当前配置后重试；如持续出现请联系管理员。",
  service_is_used_by_issues: "已有工单属于该服务，不能删除。工单记录需要保留该服务。",
  deployment_is_used_by_issues: "已有工单属于要移除的环境部署，不能移除。请保留该环境部署后再保存。",
  mcp_configuration_save_failed: "MCP 连接保存失败，请稍后重试；如持续失败请联系管理员查看服务日志。",
  mcp_name_conflict: "MCP 连接名称已存在，请换一个名称。",
  resource_in_use: "配置仍被使用，不能删除。",
  last_active_admin: "至少保留一位在用的开发管理人员。",
  last_active_developer: "至少保留一位在用的开发人员。",
  workspace_statistics_refresh_too_frequent: "统计刚刚重新采样过，请稍后再试。",
  sls_scope_targets_mismatch: "SLS 顶层地域、项目和日志库必须与第一个查询目标一致。",
  current_subject_required: "网关没有提供当前用户身份，请联系管理员检查网关配置。",
  last_active_user: "至少保留一位在用人员。",
  developer_role_required: "此操作需要开发角色。",
  admin_role_required: "此操作需要管理权限。",
  agent_model_not_available: "该 provider／模型不在全局 Pi models.json 中。",
  agent_thinking_level_not_supported: "该模型不支持所选的思考级别。",
  agent_api_key_required: "请填写 API Key；更换 provider 时需要新的 API Key，或清除凭证。",
  database_unavailable: "数据库暂时不可用，请稍后重试；如持续出现请联系管理员。",
  database_operation_failed: "数据库操作失败，请稍后重试；如持续出现请联系管理员。",

  // Credentials and capabilities
  model_api_key_not_configured: "尚未配置模型 API Key，请在用户配置中设置个人或共享 API Key 后重试。",
  dms_credentials_not_configured: "尚未配置 DMS 凭证，请在用户配置中设置个人或共享 DMS 凭证后重试。",
  personal_dms_credentials_incomplete: "个人 DMS 凭证不完整，请补齐或清除后使用共享凭证。",
  sls_credentials_not_configured: "尚未配置 SLS 凭证，请在用户配置中设置个人或共享 SLS 凭证后重试。",
  personal_sls_credentials_incomplete: "个人 SLS 凭证不完整，请重新设置完整凭证后重试。",
  issue_developer_owner_required: "开发工单的处理人（未分配时为报告人）必须是在用的开发人员。",
  issue_credential_owner_inactive: "工单处理人（未分配时为报告人）已停用，请更换处理人后重试。",
  invalid_git_private_key: "SSH 私钥格式无效，请粘贴完整私钥，以 -----BEGIN … PRIVATE KEY----- 开头。",
  user_credentials_save_failed: "凭证保存失败，请重新加载确认当前状态后重试；如持续出现请联系管理员。",
  user_git_ssh_credentials_required: "工单处理人（未分配时为报告人）尚未配置个人 SSH Key，请在“我的凭证”中设置后重试。",
  development_repository_ssh_url_required: "含开发环境部署的服务必须使用 SSH 仓库地址（如 git@host:group/repo.git）。",
  personal_git_ssh_url_required: "开发处理只能通过 SSH 访问仓库，请联系管理员将仓库地址改为 SSH 格式（如 git@host:group/repo.git）。",
  dms_scope_resolve_failed: "无法连接 DMS 解析实例或数据库，请检查 DMS 地址和网络后重试；如持续出现请联系管理员。",
  sls_result_too_large_narrow_query: `SLS 查询结果超过 ${Math.floor(sharedConfig.limits.capability.inlineResultBytes / 1024)} KiB 上限，请缩短时间范围、增加过滤条件或在 SQL 分析中使用 LIMIT。`,
  dms_mcp_result_too_large_use_export: `DMS 查询结果超过 ${Math.floor(sharedConfig.limits.capability.inlineResultBytes / 1024)} KiB 上限，请加 LIMIT 或更严格的过滤条件，或改用导出。`,
  dingtalk_mcp_not_configured: "尚未启用钉钉 MCP 连接，请联系管理员在全局 MCP 连接中配置。",
  mcp_stdio_not_allowed: "个人和服务 MCP 只支持 HTTPS 远程连接，不能启动本机命令。",
  invalid_mcp_name: "请填写 MCP 名称（最多 100 个字符）。",
  invalid_mcp_url: "MCP 地址无效：需为 https:// 开头，且不含用户名、密码或 # 片段。",
  invalid_mcp_authorization: "凭证不能包含换行。",
  mcp_credentials_target_changed: "更换地址或传输方式时请重新填写凭证。",
  mcp_service_not_found: "MCP 连接不存在或已删除，请刷新后重试。",
  mcp_connection_failed: "连接 MCP 失败：请检查地址、凭证和网络。",
  mcp_timeout: "连接 MCP 超时，请稍后重试或检查地址。",
  mcp_timeout_or_aborted: "连接 MCP 超时或已取消。",
  mcp_target_not_allowed: "MCP 服务尝试跳转到其他地址，已拒绝。",
  mcp_too_many_tools: "MCP 服务提供的工具数量超过上限。",
  mcp_operation_failed: "MCP 请求失败，请稍后重试。",
  service_deployment_not_found: "所选服务环境不存在，请刷新后重新选择。",

  // Issue lifecycle and editing
  issue_not_found: "工单不存在或已被删除。",
  issue_already_running: "工单正在处理，请稍后重试。",
  invalid_subject: "处理人或抄送人包含已停用的用户，请重新选择后保存。",
  invalid_issue_status_transition: "工单状态已变化，请按最新状态操作。",
  issue_not_retryable: "工单当前无需重试，请刷新查看最新状态。",
  issue_edit_conflict: "工单已被修改，请重新载入最新工单。",
  invalid_reset_version: "缺少有效的会话版本，请刷新页面后重新打开编辑工单。",
  issue_edit_enqueue_unconfirmed: "工单已保存，但无法确认 Agent 是否已入队，请重新读取",
  issue_edit_reset_notification_failed: "工单已保存并重置，但会话通知失败，请重新读取",
  issue_edit_summary_unavailable: "工单已保存，但未能读取最新摘要，请重新读取",
  resolved_issue_cannot_reset_session: "请先重开工单。",
  agent_session_changed: "会话已更新，请重新打开编辑工单。",
  agent_session_not_found: "暂无可重置的会话。",
  invalid_service_for_work_mode: "所选服务不支持此处理方式。",
  related_issue_limit_exceeded: `关联工单最多 ${sharedConfig.limits.relatedIssues} 个。`,
  related_issue_context_unavailable: "本工单或所选关联工单的工作区尚未就绪，请等待准备完成后重试。",
  related_issue_update_not_allowed: "已解决的工单不能修改关联，请先重开。",
  invalid_related_issues: "所选关联工单无效，请重新选择。",
  attachment_not_found: "附件不存在或已被删除，请刷新工单后重试。",
  issue_work_file_not_found: "工单文件不存在或已被删除，请刷新文件列表后重试。",

  // Versions, approvals and dependencies
  invalid_version_name: "版本号只能包含字母、数字、点、下划线和连字符，以字母或数字开头，最多 64 个字符。",
  version_name_exists: "该版本号已被使用。",
  version_requires_production_analysis: "版本主工单的处理方式必须是「正式 · 分析」。",
  version_child_requires_development: "子工单的处理方式必须是「开发 · 缺陷修复」或「开发 · 功能开发」。",
  invalid_version_input: "版本主工单不能属于其他版本。",
  version_parent_unavailable: "版本不存在或已完成，不能添加子工单。",
  version_has_unresolved_children: "版本还有未解决的子工单，请先解决或删除。",
  version_parent_resolved: "所属版本已完成，请先重新打开版本主工单。",
  version_has_children: "版本仍有子工单，请先删除子工单。",
  version_issue_scope_fixed: "版本主工单和子工单不能变更处理范围。",
  version_approval_not_allowed: "只有未解决的子工单可以批准。",
  version_approval_role_required: "只有产品或开发人员可以批准。",
  issue_content_changed: "子工单内容已更新，请查看后再批准。",
  invalid_content_revision: "批准请求无效，请刷新后重试。",
  version_merge_not_allowed: "只有版本的子工单可以合入或撤回，且需要已准备的开发代码。",
  version_merge_requires_approval: "子工单当前内容尚未批准，批准后才能合入。",
  version_merge_conflict: "子工单与版本分支冲突：请在子工单让 Agent「从版本分支更新」，提交后再合入。",
  version_branch_missing: "子工单从版本分支开始，但远端已没有该分支，不能合入；请联系管理员核对远端分支。",
  version_branch_moved: "版本分支在合入期间有了新提交，请重试。",
  version_push_failed: "推送失败，请检查网络和处理人的 SSH Key 后重试。",
  version_mirror_update_failed: "已推送到远端，但本地记录未更新；请重试以刷新合入状态。",
  workspace_git_merge_in_progress: "子工单还有未完成的合并，请先让 Agent 提交后再合入。",
  personal_git_fetch_failed: "无法从远端获取分支，请检查处理人的 SSH Key 和网络后重试。",
  dependency_not_sibling: "依赖只能选择同一版本的其他子工单。",
  dependency_cycle: "依赖关系不能形成循环。",
  dependency_also_related: "同一工单不能同时是关联工单和依赖。",

  // Code browser
  source_file_changed: "The file was changed elsewhere; your draft is kept. View the diff, then overwrite or discard it.",
  source_file_binary: "Binary file; it cannot be shown in the editor but can be downloaded.",
  source_file_too_large: `The file exceeds ${megabytes(sharedConfig.limits.sourceBrowser.fileBytes)} and cannot be shown in the editor; download it instead.`,
  source_read_only: "The code is read-only and cannot be changed.",
  source_path_not_found: "The file or directory does not exist; it may have been moved or deleted.",
  source_path_exists: "A file or directory with that name already exists.",
  source_path_not_empty: "The directory is not empty and cannot be deleted directly.",
  source_path_not_file: "The selected path is not a file.",
  source_path_not_directory: "The selected path is not a directory.",
  source_path_outside_repository: "The path points outside the repository and was refused.",
  invalid_source_path: "Invalid path; enter a relative path inside the repository.",
  invalid_source_query: `Search text must be 1 to ${sharedConfig.limits.sourceBrowser.searchQueryCharacters} characters.`,
  invalid_source_commit_message: "Enter a commit message of at most 4000 characters.",
  invalid_source_commit_author: "The commit author name or email is invalid; check the person's profile.",
  source_repository_not_found: "The repository no longer belongs to this issue; refresh.",
  source_browser_unavailable: "The issue code is not ready yet; wait for preparation to finish.",
  source_repository_state_invalid: "The issue code record is invalid; ask an administrator to check it.",
  source_runtime_invalid: "The issue code directory is invalid; ask an administrator to check it.",
  source_git_binding_invalid: "The issue code does not match the recorded branch or commit; ask an administrator to check it.",
  source_issue_base_unavailable: "No issue baseline commit is available, so issue changes cannot be listed.",
  source_commit_not_found: "The commit is not in the current branch history; refresh.",
  source_commit_file_not_found: "The file is no longer in the commit; refresh.",
  source_diff_file_not_found: "The file is no longer in the change list; refresh.",
  source_commit_too_large: "The commit touches too many files to list.",
  source_diff_too_large: "Too many files changed to list.",
  source_commit_failed: "Commit failed: there was nothing to commit, or Git refused it.",
  source_discard_failed: "Discarding changes failed; refresh and try again.",
  source_diff_failed: "Reading the diff failed; try again later.",
  source_history_failed: "Reading commit history failed; try again later.",
  source_search_failed: "Code search failed; try again later.",
  source_git_timeout: "The Git operation timed out; try again later.",
  source_diff_timeout: "Reading the diff timed out; try again later.",
  source_history_timeout: "Reading commit history timed out; try again later.",
  source_search_timeout: "Code search timed out; narrow the scope and try again.",
  source_commit_timeout: "The commit timed out; refresh to confirm the result before retrying.",
  source_discard_timeout: "Discarding changes timed out; refresh to confirm the result before retrying.",
  source_save_cleanup_failed: "The file may have been saved, but cleaning up the temporary file failed. Refresh and verify before continuing.",
  source_create_cleanup_failed: "The file may have been created, but cleaning up the temporary file failed. Refresh and verify before continuing.",
  embedded_repository_not_allowed: "不能提交嵌套的 Git 仓库，已从暂存中移除。",

  // Scope transitions
  scope_transition_plan_stale: "工单或配置已变化，预检已失效，请重新预检。",
  issue_not_convertible_to_development: "当前工单不能转为开发处理：需为待处理或待确认的分析工单，且工作区已就绪。",
  issue_not_migratable_between_development_scopes: "当前开发工单不能迁移：需为待处理或待确认状态，且工作区已就绪。",
  service_not_available_in_environment: "所选服务在目标环境没有部署。",
  development_production_deployment_required: "开发处理需要所选服务具备正式环境部署。",
  selected_service_has_no_repository: "所选服务没有配置仓库，不能用于开发处理。",

  // Agent execution and messages
  agent_message_scope_changed: "历史排队消息的处理范围已变更，已停止恢复。请核对历史输入后重试，或按当前范围重新发送。",
  model_response_failed: "模型响应中断，处理未完成。已有对话和文件已保留，请核对结果后重试处理。",
  model_response_idle_timeout: "等待模型输出超时，本轮已停止。请先核对已完成的操作，再决定是否重试。",
  model_compaction_timeout: "上下文压缩超时，本轮已停止。已有对话和文件已保留，请先核对已完成的操作。",
  agent_run_failed: "处理未完成：发生了未识别的错误。已有对话和文件已保留，请核对结果后重试处理。",
  configured_model_not_found: "处理未开始：工单所用的模型已不在模型目录中。请凭证所属人在「配置 → 用户 → 我的凭证」更换模型（使用共享模型时请联系管理员），然后重试处理。",
  configured_model_unavailable: "处理未开始：工单所用的模型当前没有可用的提供方或密钥。请检查「配置 → 用户 → 我的凭证」中的模型和 API Key，然后重试处理。",
  agent_message_too_long: `消息超过 ${sharedConfig.limits.agentMessageChars.toLocaleString()} 字符上限，请分段发送。`,
  invalid_agent_message: "消息内容无效，请输入文字后重新发送。",
  agent_session_file_incomplete: "会话文件不完整，消息未接收。请保留草稿并联系管理员检查会话文件。",
  agent_session_file_missing: "会话文件缺失，消息未接收。请保留草稿并联系管理员检查会话绑定。",
  issue_root_missing: "工单目录缺失，消息未接收。请保留草稿并联系管理员恢复原目录。",
  invalid_issue_root: "工单目录异常，消息未接收。请保留草稿并联系管理员检查目录。",
  issue_workspace_missing: "工单工作区记录缺失，请联系管理员检查。",
  issue_repository_binding_changed: "工单记录的代码仓库已改地址或不再属于该服务，重新打开会换到新分支，因此未打开。请先恢复仓库配置，或联系管理员检查。",
  issue_repository_configuration_changed: "准备代码期间服务的仓库配置发生了变化，本次准备已撤销。请重试，工单会按新配置准备代码。",
  issue_not_running: "处理结束时工单已不在处理中，结果未能登记。已有对话和文件已保留，请刷新后核对结果。",
  issue_scope_changed: "工单已解决或处理范围已变更，操作已停止。请刷新后按最新范围重试。",
  resolved_issue_cannot_run_agent: "工单已解决，请先重开后再发送。",
  agent_event_connection_failed: "事件连接中断，正在自动重连",
  agent_event_protocol_error: "收到无法识别的 Agent 事件",
  agent_message_failed: "消息发送失败，请重试",
  invalid_agent_image: `只能粘贴 PNG、JPEG、GIF 或 WebP 图片，最多 ${sharedConfig.limits.agentImage.files} 张`,
  agent_image_limit_exceeded: `图片最多 ${sharedConfig.limits.agentImage.files} 张，单张不超过 ${megabytes(sharedConfig.limits.agentImage.fileBytes)}，合计不超过 ${megabytes(sharedConfig.limits.agentImage.requestBytes)}`,
};

/** What browsers report when fetch cannot reach the server (Chromium, Firefox, Safari, Node); callers often pass only the message. */
const networkFailures = new Set(["Failed to fetch", "NetworkError when attempting to fetch resource.", "Load failed", "fetch failed"]);

/** Failures without an application code: the network, or an HTTP status whose body named no error. */
function transportText(error: unknown, code: string): string | undefined {
  if (networkFailures.has(code) || (error instanceof TypeError && /fetch|network/i.test(code))) return "无法连接服务器，请检查网络后重试。";
  const status = /^request_failed:(\d{3})$/.exec(code)?.[1];
  if (!status) return undefined;
  return status.startsWith("5") ? `服务暂时不可用（HTTP ${status}），请稍后重试；如持续出现请联系管理员。` : `请求失败（HTTP ${status}），请刷新页面后重试。`;
}

/**
 * Maps an error (or its code) to display text: context overrides, then the shared table, then the context's
 * fallback, then a message for network and bare HTTP failures, then the code itself.
 */
export function errorText(error: unknown, overrides?: ErrorTexts, fallback?: string): string {
  const code = errorMessage(error);
  return overrides?.[code] ?? messages[code] ?? fallback ?? transportText(error, code) ?? code;
}
