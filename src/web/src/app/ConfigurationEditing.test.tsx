import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal, Show } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Config } from "../data/client";

const state = vi.hoisted(() => ({
  configuration: undefined as unknown as () => Config,
  replaceConfiguration: undefined as unknown as (value: Config) => void,
  mysql: vi.fn<typeof import("../data/client").loadServiceDbHubTargets>(),
  repositories: vi.fn<typeof import("../data/client").loadRepositories>(),
  description: vi.fn<typeof import("../data/client").loadServiceConfigurationDescription>(),
  refresh: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshConfiguration"]>(),
  catalog: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshCatalog"]>(),
  save: vi.fn<typeof import("../data/client").updateService>(),
  create: vi.fn<typeof import("../data/client").createService>(),
}));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: () => ({ subject: "alice", role: "developer" }),
    configuration: state.configuration,
    configurationLoaded: () => true,
    refreshConfiguration: state.refresh,
    refreshCatalog: state.catalog,
    configurationError: () => "",
  }),
}));
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  loadServiceDbHubTargets: state.mysql,
  loadRepositories: state.repositories,
  loadServiceConfigurationDescription: state.description,
  updateService: state.save,
  createService: state.create,
}));
import { ConfigurationView } from "./ConfigurationView";
import { settle } from "../test-settle";

const mysqlSummary = { host: "db.example.test", port: 3306, username: "reader", database: "orders", passwordConfigured: true };
function configuration(): Config {
  return {
    agent: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "off", runtime: {}, apiKeyConfigured: false, revision: 0 },
    agentModels: [],
    environments: [
      { key: "dev", name: "开发" },
      { key: "test", name: "测试" },
      { key: "prod", name: "正式" },
    ],
    services: [
      {
        key: "orders",
        name: "Orders",
        description: "",
        context: "",
        revision: 1,
        repositories: [{ id: "repo", alias: "app", url: "git@example.test:team/app.git" }],
        deployments: ["dev", "test", "prod"].map((environmentKey) => ({
          environmentKey,
          capabilities: [],
          repositoryBranches: [{ repositoryId: "repo", repositoryAlias: "app", baseBranch: "main" }],
          ...(environmentKey === "prod"
            ? { dbhub: [{ type: "mysql" as const, host: mysqlSummary.host, port: mysqlSummary.port, username: mysqlSummary.username, database: mysqlSummary.database, passwordConfigured: true }] }
            : {}),
        })),
      },
    ],
  };
}
beforeEach(() => {
  const [value, setValue] = createSignal(configuration());
  state.configuration = value;
  state.replaceConfiguration = (next) => {
    setValue(next);
  };
  state.repositories.mockResolvedValue([
    { id: "catalog", revision: 0, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", name: "App", url: "git@example.test:team/app.git", group: "other", services: [] },
  ]);
  state.description.mockResolvedValue({ context: "" });
  state.mysql.mockResolvedValue({ revision: 1, deployments: [{ environmentKey: "prod", dbhub: [{ ...mysqlSummary, type: "mysql" }] }] });
  state.refresh.mockImplementation(async () => {
    const next = configuration();
    setValue(next);
    return next;
  });
  state.catalog.mockResolvedValue({ environments: [], services: [] });
  state.create.mockResolvedValue({ key: "new", name: "New" });
  state.save.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

for (const [url, addTest] of [
  ["git@example.test:team/app.git", false],
  ["https://example.test/team/app.git", false],
  ["https://example.test/team/app.git", true],
] as const)
  test(`editing a prod-only ${url} service preserves its deployments unless explicitly added (addTest=${addTest})`, async () => {
    const next = configuration();
    const service = next.services[0]!;
    service.repositories[0]!.url = url;
    service.deployments = service.deployments.filter((row) => row.environmentKey === "prod");
    state.replaceConfiguration(next);
    render(() => <ConfigurationView />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = within(await screen.findByRole("dialog"));
    await waitFor(() => expect(dialog.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
    fireEvent.input(dialog.getByLabelText("项目描述"), { target: { value: "notes only" } });
    if (addTest) {
      fireEvent.click(dialog.getByRole("button", { name: "添加测试部署" }));
      fireEvent.click(await dialog.findByRole("button", { name: "展开部署2" }));
      fireEvent.input(await dialog.findByLabelText(/部署 2 仓库 .* 分支/), { target: { value: "release/test" } });
      await settle();
    }
    fireEvent.click(dialog.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
    const { deployments } = state.save.mock.calls[0]![1];
    expect(deployments.map((row) => row.environmentKey)).toEqual(addTest ? ["test", "prod"] : ["prod"]);
    expect(deployments.map((row) => row.repositoryBranches)).toEqual((addTest ? ["release/test", "main"] : ["main"]).map((baseBranch) => [{ repositoryAlias: "app", baseBranch }]));
  });

test("retries the selected description even when the service revision is unchanged", async () => {
  state.description.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ context: "recovered description" });
  render(() => <ConfigurationView />);
  const alert = await screen.findByRole("alert");
  fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
  await screen.findByText("recovered description");
  expect(state.description).toHaveBeenCalledTimes(2);
});

test("keeps a service requested before the configuration arrives", async () => {
  const loaded = configuration();
  loaded.services = [0, 1].map((index) => ({ ...loaded.services[0]!, key: `service-${index}`, name: `Service ${index}` }));
  state.replaceConfiguration({ ...loaded, services: [] });
  render(() => <ConfigurationView selectedServiceKey="service-1" />);
  state.replaceConfiguration(loaded);
  await waitFor(() => expect(screen.getByRole("tab", { name: "Service 1" }).getAttribute("aria-selected")).toBe("true"));
});

test("keeps the vertical service list separate from actions with many long labels", async () => {
  const next = configuration();
  next.services = Array.from({ length: 20 }, (_, index) => ({ ...next.services[0]!, key: `service-${index}`, name: `digital-biz-projects/example-${index}/servers` }));
  state.replaceConfiguration(next);
  const select = vi.fn<(key: string) => void>();
  render(() => <ConfigurationView onSelectService={select} />);
  const tabs = screen.getByRole("tablist", { name: "服务列表" });
  expect(within(tabs).getAllByRole("tab")).toHaveLength(20);
  const last = within(tabs).getByRole("tab", { name: next.services[19]!.name });
  expect(last.getAttribute("title")).toBe(next.services[19]!.name);
  fireEvent.click(last);
  await waitFor(() => expect(last.getAttribute("aria-selected")).toBe("true"));
  expect(select).toHaveBeenCalledWith("service-19");
  const first = within(tabs).getByRole("tab", { name: next.services[0]!.name });
  last.focus();
  fireEvent.keyDown(last, { key: "ArrowDown" });
  await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
  expect(document.activeElement).toBe(first);
  expect(
    within(tabs)
      .getAllByRole("tab")
      .filter((tab) => tab.tabIndex === 0),
  ).toEqual([first]);
  fireEvent.keyDown(first, { key: "ArrowUp" });
  await waitFor(() => expect(last.getAttribute("aria-selected")).toBe("true"));
  expect(document.activeElement).toBe(last);
  expect(select.mock.calls.map(([key]) => key)).toEqual(["service-19", "service-0", "service-19"]);
  // Adding belongs to the list and editing to the selected service; neither sits inside the tablist.
  const listHeader = screen.getByRole("heading", { name: "服务" }).parentElement!;
  expect(within(listHeader).getByRole("button", { name: "添加" })).toBeTruthy();
  const title = screen.getByRole("heading", { name: next.services[19]!.name }).parentElement!;
  expect(within(title).getByRole("button", { name: "编辑" })).toBeTruthy();
  expect(within(tabs).queryByRole("button")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "选择服务" })).toBeNull();
});

for (const outcome of ["success", "failure"] as const)
  test(`closing a private MySQL load invalidates its late ${outcome} before creating another service`, async () => {
    let finish!: () => void;
    state.mysql.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish =
            outcome === "success"
              ? () => resolve({ revision: 1, deployments: [{ environmentKey: "prod", dbhub: [{ ...mysqlSummary, type: "mysql" }] }] })
              : () => reject(new Error("old_mysql_load_failed"));
        }),
    );
    render(() => <ConfigurationView />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    let dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(state.mysql).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    dialog = await screen.findByRole("dialog", { name: "添加服务" });
    fireEvent.input(within(dialog).getByLabelText("服务名称"), { target: { value: "New draft" } });
    finish();
    await settle();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    const repositories = within(dialog).getByRole("combobox", { name: "关联仓库" });
    fireEvent.click(repositories);
    fireEvent.click(await within(dialog).findByRole("option", { name: /App/ }));
    await waitFor(() => expect(repositories.textContent).toContain("App"));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    await waitFor(() => expect(state.create).toHaveBeenCalled());
    const input = state.create.mock.calls[0]![0];
    expect(input.name).toBe("New draft");
    expect(input.deployments.every((row: { dbhub?: unknown[] }) => !row.dbhub?.length)).toBe(true);
    expect(JSON.stringify(input)).not.toContain("fixture-old-secret");
  });

test("a private version conflict offers reload and a fresh editor can save and close normally", async () => {
  state.mysql.mockResolvedValue({ revision: 2, deployments: [{ environmentKey: "prod", dbhub: [{ ...mysqlSummary, type: "mysql" }] }] });
  state.refresh.mockImplementation(async () => {
    const next = configuration();
    next.services[0]!.revision = 2;
    state.replaceConfiguration(next);
    return next;
  });
  render(() => <ConfigurationView />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  let dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("配置已更新"));
  expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "重新加载" }));
  await waitFor(() => expect(state.refresh).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(state.save.mock.calls[0]![1].expectedRevision).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "添加" }));
  const nextDialog = await screen.findByRole("dialog", { name: "添加服务" });
  await waitFor(() => expect(within(nextDialog).getByRole("button", { name: "添加" })).toHaveProperty("disabled", false));
});

test("a stale save retains its draft and shows reload inside the edit dialog", async () => {
  state.save.mockRejectedValueOnce(new Error("configuration_changed"));
  render(() => <ConfigurationView />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
  fireEvent.input(within(dialog).getByLabelText("服务名称"), { target: { value: "Retained draft" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await within(dialog).findByRole("alert");
  expect(within(dialog).getByLabelText("服务名称")).toHaveProperty("value", "Retained draft");
  expect(within(dialog).getByRole("button", { name: "重新加载" })).toBeTruthy();
});

test("a service save finishing after navigation refreshes shared data without replacing the new draft", async () => {
  let finish!: () => void;
  state.save.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const [visible, setVisible] = createSignal(true);
  render(() => (
    <Show when={visible()}>
      <ConfigurationView />
    </Show>
  ));
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const previous = await screen.findByRole("dialog");
  await waitFor(() => expect(within(previous).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
  fireEvent.click(within(previous).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
  setVisible(false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  setVisible(true);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const current = await screen.findByRole("dialog");
  await fireEvent.input(within(current).getByLabelText("服务名称"), { target: { value: "Next draft" } });
  finish();
  await waitFor(() => expect(state.refresh).toHaveBeenCalledOnce());
  expect(state.catalog).toHaveBeenCalledOnce();
  expect(screen.getByRole("dialog")).toBe(current);
  expect(within(current).getByLabelText("服务名称")).toHaveProperty("value", "Next draft");
  expect(state.save).toHaveBeenCalledOnce();
});

for (const failed of ["configuration", "catalog"] as const)
  test(`a successful service save reports ${failed} refresh failure without offering to resubmit`, async () => {
    const refresh = failed === "configuration" ? state.refresh : state.catalog;
    refresh.mockRejectedValueOnce(new Error("refresh_unavailable"));
    render(() => <ConfigurationView />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("已保存");
    expect(error.textContent).toContain("refresh_unavailable");
    expect(state.save).toHaveBeenCalledTimes(1);
    fireEvent.click(within(error).getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(state.save).toHaveBeenCalledTimes(1);
  });

test("DBHub changes MySQL targets to PostgreSQL with the selected default port", async () => {
  render(() => <ConfigurationView />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(state.mysql).toHaveBeenCalledOnce());
  fireEvent.click(await within(dialog).findByRole("button", { name: "展开部署3" }));
  const type = await within(dialog).findByRole("combobox", { name: "dbhub prod 1 type" });
  expect(within(dialog).getByLabelText("dbhub prod 1 host")).toHaveProperty("value", mysqlSummary.host);
  expect(dialog.textContent).toContain("PostgreSQL、MySQL、MariaDB、SQL Server、Oracle");
  fireEvent.click(type);
  fireEvent.click(await screen.findByRole("option", { name: /^PostgreSQL$/ }));
  await waitFor(() => expect(within(dialog).getByLabelText("dbhub prod 1 port")).toHaveProperty("value", "5432"));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
  const deployment = state.save.mock.calls[0]![1].deployments.find((row: { environmentKey: string }) => row.environmentKey === "prod");
  expect(deployment?.dbhub).toEqual([{ host: mysqlSummary.host, port: 5432, username: mysqlSummary.username, password: "", database: mysqlSummary.database, type: "postgres" }]);
  expect(deployment).not.toHaveProperty("mysql");
});

test("DBHub is an optional service ability and can be added and removed like the others", async () => {
  const value = configuration();
  for (const deployment of value.services[0]!.deployments) delete deployment.dbhub;
  state.replaceConfiguration(value);
  render(() => <ConfigurationView />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  await fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
  const environment = within(dialog).getByLabelText("部署 2 环境").closest(".service-deployment-row")!;
  expect(within(environment as HTMLElement).queryByRole("button", { name: "添加 DBHub" })).toBeNull();
  expect(within(environment as HTMLElement).getByRole("checkbox", { name: "DMS" })).toBeTruthy();
  await fireEvent.click(within(environment as HTMLElement).getByRole("checkbox", { name: "DBHub" }));
  const host = await within(environment as HTMLElement).findByLabelText("dbhub test 1 host");
  await fireEvent.input(host, { target: { value: "retained-draft.example.test" } });
  await fireEvent.click(within(environment as HTMLElement).getByRole("checkbox", { name: "DBHub" }));
  expect(within(environment as HTMLElement).queryByLabelText("dbhub test 1 host")).toBeNull();
  expect(within(environment as HTMLElement).getByRole("checkbox", { name: "DBHub" })).toBeTruthy();
  await fireEvent.click(within(environment as HTMLElement).getByRole("checkbox", { name: "DBHub" }));
  expect(await within(environment as HTMLElement).findByLabelText("dbhub test 1 host")).toHaveProperty("value", "retained-draft.example.test");
  const summary = within(dialog).getByLabelText("部署 2 能力");
  expect(within(summary).getAllByRole("checkbox")).toHaveLength(3);
  expect(summary.querySelector(".capability-labels")).toBeNull();
  await fireEvent.click(within(dialog).getByRole("button", { name: "收起部署2" }));
  expect(within(summary).queryByRole("checkbox")).toBeNull();
  expect(summary.querySelector("code")?.textContent).toBe("DBHub");
  await fireEvent.click(within(dialog).getByRole("button", { name: "展开部署2" }));
  expect(within(summary).getByRole("checkbox", { name: "DBHub", checked: true })).toBeTruthy();
  expect(await within(environment as HTMLElement).findByLabelText("dbhub test 1 host")).toHaveProperty("value", "retained-draft.example.test");
});
