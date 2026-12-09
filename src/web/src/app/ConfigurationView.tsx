import { Button, Checkbox, Input, Modal, Select, Skeleton, TextArea } from "../ui";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { createEffect, createMemo, createSignal, createStore, For, Match, onCleanup, Show, snapshot, Switch, untrack } from "solid-js";

import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { CAPABILITY_KEYS, canManageDevelopmentConfiguration } from "../../../domain/contracts";
import { ChevronRight, Pencil, Plus, Trash2 } from "../ui/icons";
import {
  loadRepositories,
  loadServiceConfigurationDescription,
  type ServiceInput,
  type ManagedRepository,
  createService,
  deleteService,
  resolveDmsScope,
  updateService,
  type CapabilityName,
  type Service,
} from "../data/client";
import { normalizeDmsScope, serializeCapabilityDraft, type DeploymentCapabilityDraft } from "./configuration-model";
import { environmentName } from "./model";
import { errorText, type ErrorTexts } from "./error-text";
import { createLatestTask } from "../data/latest";
import { DatabaseTargetsEditor, SlsTargetsEditor, focusNewTarget } from "./ServiceTargets";
import { ServiceOverview } from "./ServiceOverview";
import { useApplicationResources } from "./ApplicationResources";

// Service editor codes; the shared table covers the rest.
const serviceSaveErrors: ErrorTexts = {
  configuration_changed: "配置已更新，请重新打开服务后再保存。当前输入已保留。",
  development_branches_inherited: "开发基线必须继承正式分支",
  development_production_deployment_required: "请配置正式环境分支",
  dms_credentials_not_configured: "请先在用户配置中设置个人或共享 DMS 凭证",
  personal_dms_credentials_incomplete: "个人 DMS 凭证不完整，请补齐或清除后使用共享凭证",
  invalid_dms_url: "请填写有效的 DMS MCP HTTPS URL",
  invalid_dms_authorization: "请填写完整的 Bearer 格式 DMS MCP Authorization",
  invalid_dms_databases: "请至少配置一个且不超过 20 个 DMS 数据库",
  duplicate_dms_database_schema: "DMS schema 不能重复",
  duplicate_dms_database_id: "同一个 DMS 数据库不能配置多次",
  dms_mcp_connection_failed: "无法连接 DMS MCP，请检查 URL 和 Authorization",
  dms_mcp_http_429: "DMS MCP 请求被限流（HTTP 429），请稍后重试；频繁发生时请检查入口请求量和服务额度",
  dms_mcp_http_401: "DMS MCP 认证失败（HTTP 401），请检查 Authorization",
  dms_mcp_http_403: "DMS MCP 拒绝访问（HTTP 403），请检查凭证权限",
  dms_mcp_scope_resolve_unavailable: "当前 DMS MCP 未提供实例或数据库解析工具",
  dms_mcp_scope_resolve_failed: "未找到该实例或数据库，或 DMS 无法连接目标实例",
  dms_mcp_scope_resolve_invalid_response: "DMS 返回了无法识别或不唯一的实例/数据库信息",
  invalid_database_host: "请填写数据库主机",
  invalid_database_username: "请填写数据库用户名",
  invalid_database_password: "请填写数据库密码",
  invalid_database_name: "请填写数据库名",
  invalid_database_type: "请选择数据库类型",
  invalid_database_target: "数据库主机或端口无效，也不能是本机或元数据地址",
  duplicate_database_target: "同一环境的数据库名不能重复",
  invalid_sls_scope: "SLS 查询范围无效：region 和 project 只能使用小写字母、数字和连字符，logstore 使用字母、数字、下划线或连字符",
  invalid_sls_region: "请填写 SLS region",
  invalid_sls_project: "请填写 SLS project",
  invalid_sls_logstores: "请至少填写一个 SLS logstore",
  invalid_sls_logstore: "SLS logstore 无效",
  credential_not_configured: "没有可保留的现有凭证，请填写新凭证",
  invalid_credential_replacement: "请填写完整的新凭证",
  invalid_credential_update: "凭证更新状态无效，请刷新配置后重试",
  credential_fields_not_allowed: "请刷新页面后重新提交配置",
  repository_not_registered: "请先在仓库配置中登记地址，再在服务中选择",
  invalid_repository: "仓库标识无效，请刷新配置后重试",
  duplicate_repository_alias: "仓库别名不能重复",
  invalid_deployment_repository_branches: "请为每个环境配置全部仓库分支",
  development_capabilities_inherited: "开发环境能力继承正式和测试，请刷新后只编辑代码分支",
  development_configuration_layout_invalid: "开发配置需要按当前迁移升级，请联系维护人员检查",
};
const serviceSaveErrorMessage = (error: unknown) => errorText(error, serviceSaveErrors);

interface ServiceRepositoryDraft {
  id?: string;
  key: string;
  alias: string;
  url: string;
}

type ServiceDeploymentDraft = DeploymentCapabilityDraft & {
  included: boolean;
  environmentKey: string;
  dbhub?: import("../../../domain/contracts").DatabaseTarget[];
  repositoryBranches: Array<{ repositoryKey: string; baseBranch: string }>;
};

type DmsDatabaseDraft = NonNullable<ServiceDeploymentDraft["dms"]>["databases"][number];
const newDmsDatabaseDraft = (): DmsDatabaseDraft => ({ instanceAlias: "", schemaName: "", instanceId: "", instanceHost: "", instancePort: "", databaseId: "" });

function serviceDeploymentDraft(deployment: Service["deployments"][number]): ServiceDeploymentDraft {
  const dbhub = deployment.dbhub;
  return {
    included: true,
    environmentKey: deployment.environmentKey,
    repositoryBranches: deployment.repositoryBranches.map((branch) => ({ repositoryKey: branch.repositoryId, baseBranch: branch.baseBranch })),
    capabilities: [...deployment.capabilities],
    ...(deployment.dms ? { dms: { databases: deployment.dms.databases.map((database) => ({ ...database })) } } : {}),
    ...(dbhub ? { dbhub: dbhub.map(({ passwordConfigured: _configured, ...target }) => ({ ...target, password: "" })) } : {}),
    ...(deployment.sls
      ? {
          sls: {
            region: deployment.sls.region,
            project: deployment.sls.project,
            logstores: [...deployment.sls.logstores],
            ...(deployment.sls.targets ? { targets: deployment.sls.targets.map((target) => ({ ...target, logstores: [...target.logstores] })) } : {}),
          },
        }
      : {}),
  };
}

function serializeServiceDeployment(deployment: ServiceDeploymentDraft, repositories: ServiceRepositoryDraft[]): ServiceInput["deployments"][number] {
  return {
    environmentKey: deployment.environmentKey,
    capabilities: [...deployment.capabilities],
    repositoryBranches:
      deployment.environmentKey === "dev"
        ? []
        : deployment.repositoryBranches.map((branch) => ({ repositoryAlias: repositories.find((repository) => repository.key === branch.repositoryKey)!.alias, baseBranch: branch.baseBranch.trim() })),
    ...(deployment.dbhub?.length ? { dbhub: deployment.dbhub } : {}),
    ...serializeCapabilityDraft(deployment),
  };
}

/**
 * What saving a service draft would change, compared to tell edits from an untouched draft. It reads only the saved
 * parts, so rows filling defaults or inherited branches while they mount never count as edits.
 */
function serviceDraftKey(draft: { name: string; description: string; repositories: readonly ServiceRepositoryDraft[]; deployments: readonly ServiceDeploymentDraft[] }): string {
  return JSON.stringify([
    draft.name.trim(),
    draft.description.trim(),
    draft.repositories.map((repository) => repository.url.trim()),
    draft.deployments
      .filter((deployment) => deployment.included)
      .map((deployment) => [
        deployment.environmentKey,
        [...deployment.capabilities].sort(),
        deployment.environmentKey === "dev" ? [] : deployment.repositoryBranches.map((branch) => [branch.repositoryKey, branch.baseBranch.trim()]),
        deployment.dbhub ?? [],
        serializeCapabilityDraft(deployment),
      ]),
  ]);
}

function deploymentValidationError(deployment: ServiceDeploymentDraft): string {
  if (deployment.environmentKey === "dev") return "";
  if (deployment.repositoryBranches.some((branch) => !branch.baseBranch.trim())) return "请填写所有仓库分支";
  if (deployment.capabilities.includes("dms")) {
    if (!deployment.dms?.databases.length) return "请添加 DMS 数据库";
    if (deployment.dms.databases.some((database) => !database.instanceAlias.trim() || !database.schemaName.trim())) return "请填写全部 DMS 数据库的实例和 schema";
  }
  if (deployment.capabilities.includes("sls")) {
    // Every target is saved, not only the first one mirrored at the top level.
    const targets = deployment.sls?.targets ?? (deployment.sls ? [deployment.sls] : []);
    if (!targets.length || targets.some((target) => !target.region.trim() || !target.project.trim() || !target.logstores.length)) return "请填写全部 SLS 日志目标的 region、project 和 logstore";
  }
  return "";
}

function DmsDatabaseEditorRow(props: {
  deploymentIndex: number;
  databaseIndex: number;
  database: DmsDatabaseDraft;
  only: boolean;
  onChange: (database: DmsDatabaseDraft) => void;
  onDelete: () => void;
}) {
  let current = { ...props.database };
  const [database, setDatabase] = createSignal(current);
  const [loading, setLoading] = createSignal(false);
  const [resolveError, setResolveError] = createSignal("");
  let resolveTimer: ReturnType<typeof setTimeout> | undefined;
  const resolveTask = createLatestTask();
  const emit = (next: DmsDatabaseDraft) => {
    current = next;
    setDatabase(next);
    props.onChange(next);
  };
  const scheduleResolve = (next: DmsDatabaseDraft) => {
    if (resolveTimer) clearTimeout(resolveTimer);
    // Each edit supersedes the pending or in-flight lookup before the debounce starts a new one.
    resolveTask.cancel();
    const instanceAlias = next.instanceAlias.trim();
    const schemaName = next.schemaName.trim();
    if (!instanceAlias || !schemaName) {
      setLoading(false);
      setResolveError("");
      return;
    }
    resolveTimer = setTimeout(() => {
      const request = resolveTask.begin();
      setLoading(true);
      setResolveError("");
      void resolveDmsScope({ instanceAlias, schemaName }, request.signal)
        .then((scope) => {
          if (!request.isCurrent() || current.instanceAlias.trim() !== instanceAlias || current.schemaName.trim() !== schemaName) return;
          emit({ ...current, ...scope });
        })
        .catch((error) => {
          if (request.isCurrent()) setResolveError(serviceSaveErrorMessage(error));
        })
        .finally(() => {
          if (request.isCurrent()) setLoading(false);
          request.finish();
        });
    }, 500);
  };
  const updateScope = (change: Partial<Pick<DmsDatabaseDraft, "instanceAlias" | "schemaName">>) => {
    if (Object.entries(change).every(([key, value]) => current[key as "instanceAlias" | "schemaName"].trim() === value?.trim())) return;
    const next = { ...current, ...change, instanceId: "", instanceHost: "", instancePort: "", databaseId: "" };
    emit(next);
    scheduleResolve(next);
  };
  onCleanup(() => {
    if (resolveTimer) clearTimeout(resolveTimer);
    resolveTask.cancel();
  });
  return (
    <div class="settings-target-row">
      <div class="settings-target-actions">
        <Button size="small" type="text" danger aria-label={`移除 DMS ${props.deploymentIndex} ${props.databaseIndex}`} disabled={props.only} onClick={props.onDelete}>
          移除
        </Button>
      </div>
      <div class="settings-target-fields">
        <label>
          <span class="required-field">实例别名（alias）</span>
          <Input
            aria-label={`dms instance ${props.deploymentIndex}-${props.databaseIndex}`}
            placeholder="例如 RDS-XHGJ-SRM"
            value={database().instanceAlias}
            onValueChange={(instanceAlias) => updateScope({ instanceAlias })}
          />
        </label>
        <label>
          <span class="required-field">数据库（schema）</span>
          <Input
            aria-label={`dms database ${props.deploymentIndex}-${props.databaseIndex}`}
            placeholder="例如 srm"
            value={database().schemaName}
            onValueChange={(schemaName) => updateScope({ schemaName })}
          />
        </label>
        <Show when={loading()}>
          <small class="settings-target-feedback">正在解析实例和数据库...</small>
        </Show>
        <Show when={database().databaseId}>
          <small class="settings-target-feedback">数据库范围已确认</small>
        </Show>
        <Show when={resolveError()}>
          {(message) => (
            <div class="form-error" role="alert">
              {message()}
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}

function ServiceDeploymentEditorRow(props: {
  index: number;
  deployment: ServiceDeploymentDraft;
  environmentName: string;
  productionBranches: () => ServiceDeploymentDraft["repositoryBranches"];
  repositoryName: (repository: ServiceRepositoryDraft) => string;
  repositories: () => ServiceRepositoryDraft[];
  onChange: (deployment: ServiceDeploymentDraft) => void;
  /** Leaves this environment out of a new service. */
  onRemove?: (() => void) | undefined;
}) {
  // The row owns its draft after mount; parent updates are emitted through onChange, not reapplied.
  const initialDeployment = untrack(() => snapshot(props.deployment));
  let currentDeployment = initialDeployment;
  let dmsTargets: HTMLDivElement | undefined;
  const codeOnly = initialDeployment.environmentKey === "dev";
  const [expanded, setExpanded] = createSignal(false);
  const [repositoryBranches, setRepositoryBranches] = createSignal(initialDeployment.repositoryBranches);
  const [selectedCapabilities, setSelectedCapabilities] = createSignal<CapabilityName[]>([...initialDeployment.capabilities]);
  const [dbhubEnabled, setDbHubEnabled] = createSignal(Boolean(initialDeployment.dbhub?.length));
  let dbhubDraft = initialDeployment.dbhub ?? [];
  const abilityNames = { dms: "DMS", sls: "SLS", dbhub: "数据库" };
  const selectedAbilities = () => [...selectedCapabilities(), ...(dbhubEnabled() ? ["dbhub" as const] : [])];
  let currentDmsDraft = { databases: initialDeployment.dms?.databases?.map((database) => ({ ...database })) ?? [newDmsDatabaseDraft()] };
  const [dmsDraft, setDmsDraft] = createSignal(currentDmsDraft);
  const initialSlsTarget = initialDeployment.sls?.targets?.[0] ?? initialDeployment.sls;
  const [slsDraft, setSlsDraft] = createSignal({
    region: initialSlsTarget?.region ?? "",
    project: initialSlsTarget?.project ?? "",
    logstores: initialSlsTarget?.logstores.join(", ") ?? "",
    ...(initialDeployment.sls?.targets ? { targets: initialDeployment.sls.targets.map((target) => ({ ...target, logstores: [...target.logstores] })) } : {}),
  });
  const dms = (value = dmsDraft()) => normalizeDmsScope(value);
  const sls = (value = slsDraft()) => {
    const fields = {
      region: value.region.trim(),
      project: value.project.trim(),
      logstores: value.logstores
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    };
    return {
      ...value,
      ...fields,
      ...(value.targets ? { targets: value.targets.map((target, index) => (index === 0 ? { ...target, ...fields } : { ...target, logstores: [...target.logstores] })) } : {}),
    };
  };
  const update = (change: Partial<ServiceDeploymentDraft>) => {
    currentDeployment = { ...currentDeployment, ...change };
    props.onChange(snapshot(currentDeployment));
  };
  createEffect(
    () => props.repositories(),
    (repositories) => {
      const current = untrack(repositoryBranches);
      const next = repositories.map(
        (repository) => current.find((branch) => branch.repositoryKey === repository.key) ?? { repositoryKey: repository.key, baseBranch: sharedConfig.defaults.deployment.baseBranch },
      );
      if (next.length === current.length && next.every((branch, index) => branch.repositoryKey === current[index]?.repositoryKey && branch.baseBranch === current[index]?.baseBranch)) return;
      setRepositoryBranches(next);
      untrack(() => update({ repositoryBranches: next }));
    },
  );
  const updateRepositoryBranch = (repositoryKey: string, baseBranch: string) => {
    const next = repositoryBranches().map((branch) => (branch.repositoryKey === repositoryKey ? { ...branch, baseBranch } : branch));
    setRepositoryBranches(next);
    update({ repositoryBranches: next });
  };
  const updateDms = (change: Partial<ReturnType<typeof dmsDraft>>) => {
    currentDmsDraft = { ...currentDmsDraft, ...change };
    setDmsDraft(currentDmsDraft);
    update({ dms: dms(currentDmsDraft) });
  };
  const addDmsDatabase = () => {
    if (dmsDraft().databases.length >= sharedConfig.limits.capability.dms.databases) return;
    updateDms({ databases: [...dmsDraft().databases, newDmsDatabaseDraft()] });
    focusNewTarget(dmsTargets);
  };
  const updateDmsDatabase = (database: DmsDatabaseDraft, next: DmsDatabaseDraft) => {
    Object.assign(database, next);
    updateDms({ databases: [...dmsDraft().databases] });
  };
  const removeDmsDatabase = (database: DmsDatabaseDraft) => updateDms({ databases: dmsDraft().databases.filter((candidate) => candidate !== database) });
  const updateSls = (change: Partial<ReturnType<typeof slsDraft>>) => {
    const draft = { ...slsDraft(), ...change };
    setSlsDraft(draft);
    update({ sls: sls(draft) });
  };
  const addCapability = (key: CapabilityName | "dbhub") => {
    if (key === "dbhub") {
      if (!dbhubDraft.length) dbhubDraft = [{ type: "postgres", host: "", port: 5432, username: "", password: "", database: "" }];
      update({ dbhub: dbhubDraft });
      setDbHubEnabled(true);
      return;
    }
    if (selectedCapabilities().includes(key)) return;
    const capabilities = [...selectedCapabilities(), key];
    setSelectedCapabilities(capabilities);
    update({ capabilities, ...(key === "dms" ? { dms: dms() } : {}), ...(key === "sls" ? { sls: sls() } : {}) });
  };
  const removeCapability = (key: CapabilityName | "dbhub") => {
    if (key === "dbhub") {
      setDbHubEnabled(false);
      update({ dbhub: [] });
      return;
    }
    const capabilities = selectedCapabilities().filter((capability) => capability !== key);
    setSelectedCapabilities(capabilities);
    update({ capabilities });
  };
  return (
    <div class={`service-deployment-row${expanded() ? "" : " collapsed"}`}>
      <div class="deployment-environment" aria-label={`部署 ${props.index + 1} 环境`}>
        <strong>{props.environmentName}</strong>
      </div>
      <div class="deployment-summary" aria-label={`部署 ${props.index + 1} 能力`}>
        <Show when={!codeOnly} fallback={<small>分支继承正式 · 查询继承正式/测试</small>}>
          <Show
            when={expanded()}
            fallback={
              <div class="capability-labels">
                <For each={selectedAbilities()}>{(key) => <code>{abilityNames[key]}</code>}</For>
              </div>
            }
          >
            <div class="deployment-capabilities" role="group" aria-label={`${props.environmentName}能力选择`}>
              <For each={["dbhub", ...CAPABILITY_KEYS] as const}>
                {(key) => (
                  <label class="deployment-ability-choice">
                    <Checkbox checked={selectedAbilities().includes(key)} onChange={(checked) => (checked ? addCapability(key) : removeCapability(key))} />
                    <span>{abilityNames[key]}</span>
                  </label>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </div>
      <Show when={props.onRemove}>
        {(remove) => (
          <Button class="deployment-remove" type="text" aria-label={`移除此环境：${props.environmentName}`} onClick={() => remove()()}>
            移除此环境
          </Button>
        )}
      </Show>
      <Button
        class="icon-button deployment-toggle"
        type="text"
        shape="circle"
        icon={<ChevronRight size={15} />}
        title={`${expanded() ? "收起" : "展开"}部署${props.index + 1}`}
        aria-label={`${expanded() ? "收起" : "展开"}部署${props.index + 1}`}
        aria-expanded={expanded() ? "true" : "false"}
        onClick={() => setExpanded((current) => !current)}
      />
      <Show when={expanded()}>
        <div class="deployment-repositories">
          <div class="capability-settings-head">
            <code>代码分支</code>
          </div>
          <For each={props.repositories()}>
            {(repository) => (
              <label>
                <span class="required-field">{props.repositoryName(repository)}</span>
                <Show
                  when={codeOnly}
                  fallback={
                    <Input
                      aria-label={`部署 ${props.index + 1} 仓库 ${props.repositoryName(repository)} 分支`}
                      value={repositoryBranches().find((branch) => branch.repositoryKey === repository.key)?.baseBranch ?? ""}
                      onValueChange={(value) => updateRepositoryBranch(repository.key, value)}
                    />
                  }
                >
                  <code class="inherited-branch" aria-label={`${props.repositoryName(repository)} 开发基线`}>
                    {props
                      .productionBranches()
                      .find((branch) => branch.repositoryKey === repository.key)
                      ?.baseBranch.trim() || "待配置正式分支"}
                  </code>
                </Show>
              </label>
            )}
          </For>
        </div>
        <Show when={!codeOnly && dbhubEnabled()}>
          <DatabaseTargetsEditor
            value={currentDeployment.dbhub ?? []}
            environment={initialDeployment.environmentKey}
            onChange={(dbhub) => {
              dbhubDraft = dbhub;
              update({ dbhub });
            }}
          />
        </Show>
        <For each={codeOnly ? [] : CAPABILITY_KEYS.filter((key) => selectedCapabilities().includes(key))}>
          {(key) => (
            <Switch>
              <Match when={key === "dms"}>
                <div class="deployment-capability-settings" role="group" aria-label="DMS 配置">
                  <div class="capability-settings-head">
                    <code>DMS</code>
                  </div>
                  <p class="settings-target-feedback">使用个人 DMS 凭证，未配置时使用共享凭证。</p>
                  <section class="settings-targets" aria-label="DMS 查询目标">
                    <div class="settings-targets-head">
                      <span>查询目标</span>
                      <Button size="small" aria-label="添加 DMS 目标" disabled={dmsDraft().databases.length >= sharedConfig.limits.capability.dms.databases} onClick={addDmsDatabase}>
                        添加目标
                      </Button>
                    </div>
                    <div
                      ref={(value) => {
                        dmsTargets = value;
                      }}
                    >
                      <For each={dmsDraft().databases}>
                        {(database, databaseIndex) => (
                          <DmsDatabaseEditorRow
                            deploymentIndex={props.index + 1}
                            databaseIndex={databaseIndex() + 1}
                            database={database}
                            only={dmsDraft().databases.length === 1}
                            onChange={(next) => updateDmsDatabase(database, next)}
                            onDelete={() => removeDmsDatabase(database)}
                          />
                        )}
                      </For>
                    </div>
                  </section>
                </div>
              </Match>
              <Match when={key === "sls"}>
                <div class="deployment-capability-settings" role="group" aria-label="SLS 配置">
                  <div class="capability-settings-head">
                    <code>SLS</code>
                  </div>
                  <p class="settings-target-feedback">使用个人 SLS 凭证，未配置时使用共享凭证。</p>
                  <SlsTargetsEditor
                    deploymentIndex={props.index + 1}
                    value={
                      slsDraft().targets ?? [
                        {
                          region: slsDraft().region,
                          project: slsDraft().project,
                          logstores: slsDraft()
                            .logstores.split(",")
                            .map((value) => value.trim())
                            .filter(Boolean),
                        },
                      ]
                    }
                    onChange={(targets) =>
                      updateSls({
                        targets,
                        region: targets[0]?.region ?? "",
                        project: targets[0]?.project ?? "",
                        logstores: targets[0]?.logstores.join(", ") ?? "",
                      })
                    }
                  />
                </div>
              </Match>
            </Switch>
          )}
        </For>
      </Show>
    </div>
  );
}

export function ConfigurationView(
  props: {
    selectedServiceKey?: string;
    onSelectService?: (key: string) => void;
    /** Whether the service editor holds unsaved edits, for the application's navigation guard. */
    onDirtyChange?: (dirty: boolean) => void;
  } = {},
) {
  const { currentUser, configuration, configurationLoaded, refreshCatalog, refreshConfiguration, configurationError: resourceError } = useApplicationResources();
  const canConfigure = () => canManageDevelopmentConfiguration(currentUser());
  let editorGeneration = 0,
    serviceRevisionDraft = 0;
  const [saveConflict, setSaveConflict] = createSignal(false);
  const [serviceOpen, setServiceOpen] = createSignal(false);
  const [serviceName, setServiceName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [serviceRepositories, setServiceRepositories] = createSignal<ServiceRepositoryDraft[]>([]);
  const [serviceDeployments, setServiceDeployments] = createStore<ServiceDeploymentDraft[]>([]);
  // The opened draft's key; the editor is dirty while the current draft's key differs.
  const [serviceBaseline, setServiceBaseline] = createSignal("");
  const [editingServiceKey, setEditingServiceKey] = createSignal<string | null>(null);
  const [selectedServiceKey, setSelectedServiceKey] = createSignal("");
  const [deleteTarget, setDeleteTarget] = createSignal<{ kind: "service"; key: string; name: string } | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [configurationError, setConfigurationError] = createSignal("");
  const refresh = async (owner: number) => {
    try {
      await Promise.all([refreshConfiguration(), refreshCatalog()]);
      if (owner === editorGeneration) setConfigurationError("");
    } catch (error) {
      if (owner === editorGeneration) setConfigurationError(`变更已保存，刷新配置失败：${errorText(error)}`);
    }
  };
  createEffect(
    () => ({ services: configuration().services, selectedKey: selectedServiceKey() }),
    ({ services, selectedKey }) => {
      // Before the configuration arrives there is nothing to fall back to; keep a requested service until it can be checked.
      if (services.length && !services.some((service) => service.key === selectedKey)) setSelectedServiceKey(services[0]!.key);
    },
  );
  createEffect(
    () => props.selectedServiceKey,
    (key) => {
      if (key) setSelectedServiceKey(key);
    },
  );
  const selectedService = createMemo(() => configuration().services.find((service) => service.key === selectedServiceKey()));
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let detailPane!: HTMLDivElement;
  createEffect(
    () => selectedServiceKey(),
    () => {
      detailPane.scrollTop = 0;
    },
  );
  const [configurationDescription, setConfigurationDescription] = createSignal<{ serviceKey: string; subject: string; context: string } | null>(null);
  const [descriptionError, setDescriptionError] = createSignal("");
  const descriptionTask = createLatestTask();
  const [descriptionRetry, retryDescription] = createSignal(0);
  let descriptionKey: string | undefined;
  createEffect(
    () => {
      const service = selectedService();
      const user = currentUser();
      return { service, user, key: JSON.stringify([service?.key, service?.revision, user?.subject, user?.role, descriptionRetry()]) };
    },
    ({ service, user, key }) => {
      // Resource refreshes republish the same service/user objects; only real changes reset the description.
      if (key === descriptionKey) return;
      descriptionKey = key;
      descriptionTask.cancel();
      setConfigurationDescription(null);
      setDescriptionError("");
      if (!service || !user || !canManageDevelopmentConfiguration(user)) return;
      const request = descriptionTask.begin();
      void loadServiceConfigurationDescription(service.key, request.signal)
        .then((value) => {
          if (request.isCurrent()) setConfigurationDescription({ serviceKey: service.key, subject: user.subject, context: value.context });
        })
        .catch(() => {
          if (request.isCurrent()) setDescriptionError("无法读取完整配置，请刷新重试");
        })
        .finally(request.finish);
    },
  );
  onCleanup(() => {
    editorGeneration++;
    descriptionTask.cancel();
  });
  const visibleConfigurationDescription = () => {
    const value = configurationDescription();
    return canConfigure() && value?.serviceKey === selectedServiceKey() && value.subject === currentUser()?.subject ? value.context : undefined;
  };
  const environmentDrafts = (service?: Service): ServiceDeploymentDraft[] =>
    ["dev", "test", "prod"].map((environmentKey) => {
      const existing = service?.deployments.find((row) => row.environmentKey === environmentKey);
      return existing
        ? serviceDeploymentDraft(existing)
        : {
            included: !service,
            environmentKey,
            capabilities: [],
            repositoryBranches: service?.repositories.map((repository) => ({ repositoryKey: repository.id, baseBranch: sharedConfig.defaults.deployment.baseBranch })) ?? [],
          };
    });
  const resetServiceForm = () => {
    serviceRevisionDraft = 0;
    setSaveConflict(false);
    setServiceName("");
    setDescription("");
    setServiceRepositories([]);
    const deployments = environmentDrafts();
    setServiceDeployments(() => deployments);
    setServiceBaseline(serviceDraftKey({ name: "", description: "", repositories: [], deployments }));
    setEditingServiceKey(null);
  };
  const closeServiceEditor = () => {
    editorGeneration++;
    setServiceOpen(false);
    resetServiceForm();
    setSaving(false);
    setConfigurationError("");
  };
  const serviceDirty = createMemo(
    () => serviceOpen() && serviceDraftKey({ name: serviceName(), description: description(), repositories: serviceRepositories(), deployments: serviceDeployments }) !== serviceBaseline(),
  );
  // Esc, × and 取消 discard the draft, so unsaved edits need explicit consent, as in the Issue editor.
  const dismissServiceEditor = () => {
    if (serviceDirty() && !window.confirm("编辑内容尚未保存，是否放弃这些修改？")) return;
    closeServiceEditor();
  };
  // Notify only real changes, so mounting stays read-only for the host.
  let reportedDirty = false;
  createEffect(serviceDirty, (dirty) => {
    if (dirty === reportedDirty) return;
    reportedDirty = dirty;
    props.onDirtyChange?.(dirty);
  });
  onCleanup(() => {
    if (reportedDirty) props.onDirtyChange?.(false);
  });
  createEffect(
    () => `${currentUser()?.subject ?? ""}:${currentUser()?.role ?? ""}`,
    (identity, previous) => {
      if (identity === previous) return;
      closeServiceEditor();
      setDeleteTarget(null);
    },
  );
  const [repositoryChoices, setRepositoryChoices] = createSignal<ManagedRepository[]>([]);
  const [repositoryLoading, setRepositoryLoading] = createSignal(false);
  const [repositoryError, setRepositoryError] = createSignal("");
  const repositoryTask = createLatestTask();
  const loadRepositoryChoices = () => {
    const request = repositoryTask.begin();
    setRepositoryLoading(true);
    setRepositoryError("");
    void loadRepositories(request.signal)
      .then((rows) => {
        if (request.isCurrent()) setRepositoryChoices(rows);
      })
      .catch((cause) => {
        if (request.isCurrent()) setRepositoryError(errorText(cause));
      })
      .finally(() => {
        if (request.isCurrent()) setRepositoryLoading(false);
        request.finish();
      });
  };
  createEffect(
    () => (configurationLoaded() ? configuration().services : undefined),
    (services) => {
      if (services) loadRepositoryChoices();
    },
  );
  onCleanup(repositoryTask.cancel);
  const openNewService = () => {
    editorGeneration++;
    loadRepositoryChoices();
    resetServiceForm();
    setConfigurationError("");
    setServiceOpen(true);
  };
  const openServiceEditor = (service: Service) => {
    loadRepositoryChoices();
    // A new editor makes responses for the previous one stale.
    ++editorGeneration;
    serviceRevisionDraft = service.revision;
    setSaveConflict(false);
    setEditingServiceKey(service.key);
    setServiceName(service.name);
    setDescription(service.description);
    const repositories = service.repositories.map((repository) => ({ id: repository.id, key: repository.id, alias: repository.alias, url: repository.url }));
    setServiceRepositories(repositories);
    const deployments = environmentDrafts(service);
    setServiceDeployments(() => deployments);
    setServiceBaseline(serviceDraftKey({ name: service.name, description: service.description, repositories, deployments }));
    setConfigurationError("");
    setServiceOpen(true);
  };
  const includedDeployments = () => serviceDeployments.filter((row) => row.included);
  const serviceValidationError = () => {
    if (!serviceName().trim()) return "请填写服务名称";
    if (!serviceRepositories().length) return "请至少选择一个关联仓库";
    return includedDeployments().map(deploymentValidationError).find(Boolean) ?? "";
  };
  const repositoryName = (repository: ServiceRepositoryDraft) => repositoryChoices().find((choice) => choice.url === repository.url)?.name ?? (repository.alias || repository.url);
  const repositoryOptions = createMemo(() => repositoryChoices().map((repository) => ({ value: repository.url, label: repository.name, url: repository.url })));
  const selectRepositories = (urls: string[]) => {
    const previous = new Map(serviceRepositories().map((repository) => [repository.url, repository]));
    const choices = new Map(repositoryChoices().map((repository) => [repository.url, repository]));
    const next = [...new Set(urls)].map((url) => {
      const existing = previous.get(url);
      if (existing) return existing;
      const choice = choices.get(url);
      if (!choice) throw new Error("repository_not_registered");
      return { key: `catalog-${choice.id}`, alias: `repository-${choice.id}`, url };
    });
    setServiceRepositories(next);
    setServiceDeployments((deployments) => {
      for (const deployment of deployments) {
        deployment.repositoryBranches = next.map(
          (repository) =>
            deployment.repositoryBranches.find((branch) => branch.repositoryKey === repository.key) ?? { repositoryKey: repository.key, baseBranch: sharedConfig.defaults.deployment.baseBranch },
        );
      }
    });
  };
  let serviceErrorElement: HTMLDivElement | undefined;
  const showServiceSaveError = (message: string) => {
    setConfigurationError(message);
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    window.requestAnimationFrame(() => serviceErrorElement?.scrollIntoView?.({ block: "nearest", behavior }));
  };
  const saveService = async () => {
    if (saving() || !canConfigure()) return;
    let owner = editorGeneration;
    const validationError = serviceValidationError();
    if (validationError) {
      showServiceSaveError(validationError);
      return;
    }
    setSaving(true);
    setConfigurationError("");
    try {
      const definition = {
        name: serviceName().trim(),
        description: description().trim(),
        repositories: serviceRepositories().map((repository) => ({ ...(repository.id ? { id: repository.id } : {}), alias: repository.alias.trim(), url: repository.url.trim() })),
        deployments: includedDeployments().map((deployment) => serializeServiceDeployment(deployment, serviceRepositories())),
      };
      const editingKey = editingServiceKey();
      if (editingKey) await updateService(editingKey, { ...definition, expectedRevision: serviceRevisionDraft });
      else await createService(definition);
      if (owner === editorGeneration) {
        closeServiceEditor();
        owner = editorGeneration;
      }
      // The write outlives its editor; refresh application data even after navigation.
      await refresh(owner);
    } catch (error) {
      if (owner === editorGeneration) {
        setSaveConflict(error instanceof Error && error.message === "configuration_changed");
        showServiceSaveError(serviceSaveErrorMessage(error));
      }
    } finally {
      if (owner === editorGeneration) setSaving(false);
    }
  };
  const confirmDelete = async () => {
    const target = deleteTarget();
    if (!target || saving() || !canConfigure()) return;
    const owner = editorGeneration;
    setSaving(true);
    setConfigurationError("");
    try {
      await deleteService(target.key);
      if (owner === editorGeneration) setDeleteTarget(null);
      await refresh(owner);
    } catch (error) {
      if (owner === editorGeneration) setConfigurationError(serviceSaveErrorMessage(error));
    } finally {
      if (owner === editorGeneration) setSaving(false);
    }
  };
  return (
    <div class="configuration-workspace">
      <Show when={!configurationLoaded()}>
        <section class="queue-loading configuration-loading">
          <Show when={resourceError()} fallback={<Skeleton active paragraph={{ rows: 10 }} />}>
            <div class="workspace-error" role="alert">
              <span>{resourceError()}</span>
              <Button
                onClick={() => {
                  void refreshConfiguration().catch(() => undefined);
                }}
              >
                重试
              </Button>
            </div>
          </Show>
        </section>
      </Show>
      <Tabs
        class="service-panel"
        orientation="vertical"
        hidden={!configurationLoaded()}
        value={selectedServiceKey()}
        onValueChange={(key) => {
          if (key !== null) {
            setSelectedServiceKey(key);
            props.onSelectService?.(key);
          }
        }}
      >
        <div class="service-list-pane">
          <header class="service-list-header">
            <h2>服务</h2>
            <Button size="small" icon={<Plus size={14} />} disabled={!canConfigure()} onClick={openNewService}>
              添加
            </Button>
          </header>
          <TabsList class="service-tab-list ip-scrollbar" aria-label="服务列表">
            <For each={configuration().services}>
              {(service) => (
                <TabsTab value={service.key} aria-label={service.name} title={service.name} class={selectedServiceKey() === service.key ? "selected" : ""}>
                  <strong>{service.name}</strong>
                  <small>
                    {service.key} · {service.repositories.length} 个仓库
                  </small>
                </TabsTab>
              )}
            </For>
          </TabsList>
        </div>
        <div ref={detailPane} class="service-detail-pane ip-scrollbar">
          <Show when={selectedService()}>
            {(service) => (
              <header class="settings-page-header service-title">
                <h2>{service().name}</h2>
                <code>{service().key}</code>
                <Button size="small" icon={<Pencil size={14} />} disabled={!canConfigure()} onClick={() => openServiceEditor(service())}>
                  编辑
                </Button>
              </header>
            )}
          </Show>
          <Show when={configurationError() && !serviceOpen() && !deleteTarget()}>
            <div class="settings-error" role="alert">
              {configurationError()}
              <Button
                size="small"
                onClick={() => {
                  void refresh(editorGeneration);
                }}
              >
                重新加载
              </Button>
            </div>
          </Show>
          <Show when={resourceError()}>
            <div class="settings-error" role="alert">
              {resourceError()}
            </div>
          </Show>
          <Show when={selectedService()} fallback={<div class="settings-card settings-empty">暂无服务</div>}>
            {(service) => (
              <TabsPanel value={service().key} class="service-overview-panel">
                <Show when={descriptionError()}>
                  <div class="settings-error" role="alert">
                    {descriptionError()}
                    <Button size="small" onClick={() => retryDescription((attempt) => attempt + 1)}>
                      重试
                    </Button>
                  </div>
                </Show>
                <ServiceOverview service={service()} configurationDescription={visibleConfigurationDescription()} repositories={repositoryChoices()} environments={configuration().environments} />
              </TabsPanel>
            )}
          </Show>
        </div>
      </Tabs>
      <Modal
        width={780}
        open={serviceOpen()}
        title={editingServiceKey() ? "编辑服务" : "添加服务"}
        okText={editingServiceKey() ? "保存" : "添加"}
        cancelText="取消"
        confirmLoading={saving()}
        okButtonProps={{ disabled: saveConflict() || repositoryLoading() || Boolean(repositoryError()) }}
        onOk={() => {
          void saveService();
        }}
        onCancel={dismissServiceEditor}
      >
        <div class="service-form">
          <Show when={configurationError()}>
            <div
              ref={(element) => {
                serviceErrorElement = element;
              }}
              class="create-error"
              role="alert"
            >
              {configurationError()}
              <Show when={saveConflict()}>
                <Button
                  size="small"
                  onClick={() => {
                    closeServiceEditor();
                    void refreshConfiguration().catch(() => undefined);
                  }}
                >
                  重新加载
                </Button>
              </Show>
            </div>
          </Show>
          <label class="service-form-field">
            <span class="required-field">服务名称</span>
            <Input aria-label="服务名称" value={serviceName()} onValueChange={setServiceName} />
          </label>
          <div class="service-form-section">
            <div class="service-form-section-header">
              <div>
                <strong class="required-field">关联仓库</strong>
                <span>仓库在“仓库配置”中登记</span>
              </div>
              <span class="service-repository-count">已选 {serviceRepositories().length} 个</span>
            </div>
            <Show when={repositoryError()}>
              <div class="workspace-error" role="alert">
                仓库加载失败：{repositoryError()}
                <Button size="small" onClick={loadRepositoryChoices}>
                  重试
                </Button>
              </div>
            </Show>
            <Select
              mode="multiple"
              aria-label="关联仓库"
              placeholder="选择已登记的仓库"
              loading={repositoryLoading()}
              value={serviceRepositories().map((repository) => repository.url)}
              options={repositoryOptions()}
              showSearch={{ filterOption: (query, option) => `${option.label} ${option.url}`.toLowerCase().includes(query.trim().toLowerCase()) }}
              optionRender={(option) => (
                <span class="service-repository-option">
                  <strong>{option.label}</strong>
                  <code>{option.url}</code>
                </span>
              )}
              onChange={selectRepositories}
              maxTagCount={4}
              listHeight={360}
              notFoundContent="暂无可选仓库，请先在仓库配置中添加"
            />
            <Show when={!repositoryLoading() && !repositoryError() && !repositoryChoices().length}>
              <p class="service-form-empty">暂无已登记仓库，请先在“配置 → 仓库”中添加。</p>
            </Show>
          </div>
          <div class="service-form-section">
            <div class="service-form-section-header">
              <div>
                <strong>环境部署</strong>
                <span>开发基线继承正式分支；查询来源保持正式／测试</span>
              </div>
            </div>
            <div class="service-deployment-editor">
              <For each={serviceDeployments} fallback={<div class="service-form-empty">尚未配置部署</div>}>
                {(deployment, index) => (
                  <Show
                    when={deployment.included}
                    fallback={
                      <Button
                        size="small"
                        onClick={() =>
                          setServiceDeployments((rows) => {
                            rows[index()]!.included = true;
                          })
                        }
                      >
                        添加{environmentName(configuration().environments, deployment.environmentKey)}部署
                      </Button>
                    }
                  >
                    <ServiceDeploymentEditorRow
                      index={index()}
                      deployment={deployment}
                      productionBranches={() => includedDeployments().find((row) => row.environmentKey === "prod")?.repositoryBranches ?? []}
                      repositories={serviceRepositories}
                      repositoryName={repositoryName}
                      environmentName={environmentName(configuration().environments, deployment.environmentKey)}
                      onChange={(next) =>
                        setServiceDeployments((current) => {
                          Object.assign(current[index()]!, next);
                        })
                      }
                      // A new service may be analysis-only (for example HTTPS repositories, which development forbids).
                      // Removing a deployment from an existing service is a configuration change with its own impact.
                      onRemove={
                        editingServiceKey()
                          ? undefined
                          : () =>
                              setServiceDeployments((rows) => {
                                rows[index()]!.included = false;
                              })
                      }
                    />
                  </Show>
                )}
              </For>
            </div>
          </div>
          <label class="service-form-field">
            <span>服务描述（Markdown）</span>
            <TextArea
              aria-label="项目描述"
              placeholder="记录业务知识、排查步骤和查询范例；分支和公开能力参数会自动附加到展示及 AI 读取的描述中。"
              autoSize={{ minRows: 5, maxRows: 10 }}
              value={description()}
              onValueChange={setDescription}
            />
          </label>
          <Show when={editingServiceKey()}>
            <div class="destructive-action">
              <Button
                danger
                icon={<Trash2 size={14} />}
                onClick={() => {
                  const target = { kind: "service" as const, key: editingServiceKey()!, name: serviceName() };
                  closeServiceEditor();
                  setDeleteTarget(target);
                }}
              >
                删除服务
              </Button>
            </div>
          </Show>
        </div>
      </Modal>
      <Modal
        open={Boolean(deleteTarget())}
        title="删除服务"
        okText="确认删除"
        cancelText="取消"
        confirmLoading={saving()}
        okButtonProps={{ danger: true }}
        onOk={() => {
          void confirmDelete();
        }}
        onCancel={() => {
          setDeleteTarget(null);
          setConfigurationError("");
        }}
      >
        <p>确定删除“{deleteTarget()?.name}”吗？已被工单使用的配置不能删除。</p>
        <Show when={configurationError()}>
          <div class="create-error" role="alert">
            {configurationError()}
          </div>
        </Show>
      </Modal>
    </div>
  );
}
