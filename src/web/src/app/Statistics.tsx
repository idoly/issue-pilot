import { Segmented } from "../ui";
import { createMemo, createSignal, For, Show } from "solid-js";

import type { IssueListItem } from "../data/client";
import { typeLabel } from "./model";

type StatisticsPeriod = "7d" | "30d" | "90d";
const shownServices = 8;
const shownAssignees = 6;

/** Period statistics for the home page, computed from the Issue list it already holds. */
export function Statistics(props: { issues: IssueListItem[] }) {
  const [period, setPeriod] = createSignal<StatisticsPeriod>("30d");
  const periodDays = createMemo(() => Number.parseInt(period(), 10));
  const filteredIssues = createMemo(() => {
    const threshold = Date.now() - periodDays() * 24 * 60 * 60_000;
    return props.issues.filter((issue) => Date.parse(issue.createdAt) >= threshold);
  });
  const completed = createMemo(() => filteredIssues().filter((issue) => issue.status === "resolved").length);
  const completionRate = createMemo(() => (filteredIssues().length ? Math.round((completed() / filteredIssues().length) * 1000) / 10 : 0));
  const dailyCompletion = createMemo(() => Math.round((completed() / periodDays()) * 10) / 10);
  const services = createMemo(() => {
    const rows = new Map<string, { name: string; count: number }>();
    for (const issue of filteredIssues()) {
      const row = rows.get(issue.service.key) ?? { name: issue.service.name, count: 0 };
      row.count += 1;
      rows.set(issue.service.key, row);
    }
    return [...rows.values()].sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
  });
  const types = createMemo(() =>
    Object.entries(typeLabel)
      .map(([key, name]) => ({ key, name, count: filteredIssues().filter((issue) => issue.type === key).length }))
      .filter((item) => item.count > 0)
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
  );
  const assignees = createMemo(() => {
    const rows = new Map<string | null, { name: string; completed: number; active: number }>();
    for (const issue of filteredIssues()) {
      const key = issue.assigneeSubject;
      const row = rows.get(key) ?? { name: issue.assignee ?? "未分配", completed: 0, active: 0 };
      if (issue.status === "resolved") row.completed += 1;
      else row.active += 1;
      rows.set(key, row);
    }
    return [...rows.values()].sort((left, right) => right.active - left.active || right.completed - left.completed || left.name.localeCompare(right.name));
  });
  const share = (count: number) => `${(count / filteredIssues().length) * 100}%`;

  return (
    <section class="overview-card statistics-card" aria-labelledby="statistics-title">
      <header class="overview-card-header">
        <h2 id="statistics-title">统计</h2>
        <Segmented
          aria-label="统计周期"
          value={period()}
          options={[
            { value: "7d", label: "7 天" },
            { value: "30d", label: "30 天" },
            { value: "90d", label: "90 天" },
          ]}
          onChange={setPeriod}
        />
      </header>
      <div class="statistics-body">
        <div class="statistics-metrics" role="group" aria-label="周期产出指标">
          <div>
            <span>新增</span>
            <strong>{filteredIssues().length}</strong>
          </div>
          <div>
            <span>解决</span>
            <strong>{completed()}</strong>
          </div>
          <div>
            <span>解决率</span>
            <strong>{completionRate()}%</strong>
          </div>
          <div>
            <span>日均解决</span>
            <strong>{dailyCompletion()}</strong>
          </div>
        </div>
        <section class="statistics-block" aria-labelledby="service-ranking-title">
          <h3 id="service-ranking-title">服务工单量</h3>
          <For each={services().slice(0, shownServices)} fallback={<p class="statistics-empty">周期内暂无服务工单</p>}>
            {(service) => (
              <div class="ranking-row">
                <span title={service.name}>{service.name}</span>
                <div>
                  <i style={{ width: `${(service.count / (services()[0]?.count ?? 1)) * 100}%` }} />
                </div>
                <strong>{service.count}</strong>
              </div>
            )}
          </For>
          <Show when={services().length > shownServices}>
            <p class="statistics-empty">另有 {services().length - shownServices} 个服务</p>
          </Show>
        </section>
        <section class="statistics-block" aria-labelledby="type-summary-title">
          <h3 id="type-summary-title">工单类型</h3>
          <Show when={types().length} fallback={<p class="statistics-empty">周期内暂无工单</p>}>
            <div class="type-bar" aria-hidden="true">
              <For each={types()}>{(type, index) => <i class={`type-${index() % 5}`} style={{ width: share(type.count) }} />}</For>
            </div>
            <ul class="type-legend">
              <For each={types()}>
                {(type, index) => (
                  <li title={type.key}>
                    <i class={`type-${index() % 5}`} aria-hidden="true" />
                    {type.name}
                    <strong>{type.count}</strong>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>
        <section class="statistics-block" aria-labelledby="assignee-summary-title">
          <h3 id="assignee-summary-title">个人处理情况</h3>
          <Show when={assignees().length} fallback={<p class="statistics-empty">周期内暂无工单</p>}>
            <table class="overview-table assignee-table" aria-label="处理人统计">
              <thead>
                <tr>
                  <th scope="col">处理人</th>
                  <th scope="col">已解决</th>
                  <th scope="col">未解决</th>
                </tr>
              </thead>
              <tbody>
                <For each={assignees().slice(0, shownAssignees)}>
                  {(row) => (
                    <tr>
                      <th scope="row">{row.name}</th>
                      <td>{row.completed}</td>
                      <td>{row.active}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <Show when={assignees().length > shownAssignees}>
              <p class="statistics-empty">另有 {assignees().length - shownAssignees} 位处理人</p>
            </Show>
          </Show>
        </section>
      </div>
    </section>
  );
}
