import { createEffect, For, Show } from "solid-js";
import type { ManagedRepository, Service } from "../data/client";
import { Tag } from "../ui";
import { Markdown } from "../ui/Markdown";
import { environmentName } from "./model";

type Deployment = Service["deployments"][number];
const environmentOrder = ["prod", "test", "dev"] as const;

const dmsSummary = (deployment: Deployment) => (deployment.dms?.databases.length ? `${deployment.dms.databases.length} 个库` : "");
const slsSummary = (deployment: Deployment) => {
  const sls = deployment.sls;
  if (!sls) return "";
  const projects = sls.targets?.length ?? 1;
  return `${sls.project} · ${sls.logstores.length} 个 logstore${projects > 1 ? ` 等 ${projects} 个 project` : ""}`;
};
const dbhubSummary = (deployment: Deployment) => (deployment.dbhub?.length ? `${deployment.dbhub.length} 个目标` : "");

export function ServiceOverview(props: { service: Service; configurationDescription?: string | undefined; repositories: ManagedRepository[]; environments: Array<{ key: string; name: string }> }) {
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let repositoryList!: HTMLDivElement;
  createEffect(
    () => props.service.key,
    () => {
      repositoryList.scrollTop = 0;
      repositoryList.scrollLeft = 0;
    },
  );
  const description = () => props.configurationDescription ?? props.service.context ?? props.service.description;
  const deployment = (environment: string) => props.service.deployments.find((row) => row.environmentKey === environment);
  const environments = () => environmentOrder.filter((key) => deployment(key));
  const repositoryName = (url: string) => props.repositories.find((repository) => repository.url === url)?.name ?? url;
  const branch = (id: string, environment: string) => deployment(environment)?.repositoryBranches.find((row) => row.repositoryId === id)?.baseBranch;
  // Development baselines derive from the production branch; say so instead of repeating it.
  const inheritsProduction = (id: string, environment: string) => environment === "dev" && branch(id, "dev") !== undefined && branch(id, "dev") === branch(id, "prod");
  const capability = (summary: string) => (summary ? <Tag color="blue">{summary}</Tag> : <span class="settings-muted">—</span>);
  return (
    <article class="service-detail">
      <section class="settings-card service-card" aria-labelledby="service-branches-title">
        <header class="settings-card-header">
          <h3 id="service-branches-title">代码分支</h3>
          <Show when={deployment("dev") && deployment("prod")}>
            <span>开发基线取自正式分支</span>
          </Show>
        </header>
        <div ref={repositoryList} class="service-repositories ip-scrollbar" role="region" aria-label="仓库与环境分支" tabindex={0}>
          <table class="settings-table service-branch-table">
            <thead>
              <tr>
                <th scope="col">仓库</th>
                <For each={environments()}>{(key) => <th scope="col">{environmentName(props.environments, key)}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <For each={props.service.repositories}>
                {(repository) => (
                  <tr>
                    <th scope="row" class="service-repository-name" title={repository.url}>
                      {repositoryName(repository.url)}
                    </th>
                    <For each={environments()}>
                      {(key) => (
                        <td>
                          <Show when={!inheritsProduction(repository.id, key)} fallback={<span class="settings-muted">同正式</span>}>
                            <code class="service-repository-branch" title={branch(repository.id, key) ?? "未配置"}>
                              {branch(repository.id, key) ?? "—"}
                            </code>
                          </Show>
                        </td>
                      )}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </section>
      <section class="settings-card service-card" aria-labelledby="service-capabilities-title">
        <header class="settings-card-header">
          <h3 id="service-capabilities-title">查询能力</h3>
          <Show when={deployment("dev")}>
            <span>开发环境查询时显式选择正式或测试</span>
          </Show>
        </header>
        <div class="settings-table-wrap">
          <table class="settings-table service-capability-table">
            <thead>
              <tr>
                <th scope="col">环境</th>
                <th scope="col">DMS</th>
                <th scope="col">SLS</th>
                <th scope="col">MySQL（DBHub）</th>
              </tr>
            </thead>
            <tbody>
              <For each={environments()}>
                {(key) => (
                  <tr>
                    <th scope="row">{environmentName(props.environments, key)}</th>
                    <Show
                      when={key !== "dev"}
                      fallback={
                        <td colspan={3} class="settings-muted">
                          继承正式和测试
                        </td>
                      }
                    >
                      <td>{capability(dmsSummary(deployment(key)!))}</td>
                      <td>{capability(slsSummary(deployment(key)!))}</td>
                      <td>{capability(dbhubSummary(deployment(key)!))}</td>
                    </Show>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </section>
      <section class="settings-card service-card" aria-labelledby="service-description-title">
        <header class="settings-card-header">
          <h3 id="service-description-title">服务描述</h3>
          <span>Agent 处理这个服务的工单时读取</span>
        </header>
        <div class="service-description" role="region" aria-label="服务描述">
          <Show when={description().trim()} fallback={<p class="settings-muted">暂无描述。编辑时可以写业务知识、排查步骤和查询范例。</p>}>
            <Markdown source={description()} cache={props.configurationDescription === undefined} />
          </Show>
        </div>
      </section>
    </article>
  );
}
