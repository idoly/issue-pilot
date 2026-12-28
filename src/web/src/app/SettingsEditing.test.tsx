import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ManagedUser, Person, PersonalCredentialStatus } from "../data/client";

const state = vi.hoisted(() => ({
  user: undefined as unknown,
  users: vi.fn<typeof import("../data/client").loadManagedUsers>(),
  createUser: vi.fn<typeof import("../data/client").createUser>(),
  updateUser: vi.fn<typeof import("../data/client").updateUser>(),
  credentials: vi.fn<typeof import("../data/client").loadPersonalCredentials>(),
  saveCredentials: vi.fn<typeof import("../data/client").updatePersonalCredentials>(),
  repositories: vi.fn<typeof import("../data/client").loadRepositories>(),
  register: vi.fn<typeof import("../data/client").registerRepository>(),
  updateRepository: vi.fn<typeof import("../data/client").updateRepository>(),
  removeRepository: vi.fn<typeof import("../data/client").deleteRepository>(),
  refreshPeople: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshPeople"]>(),
  refreshConfiguration: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshConfiguration"]>(),
  refreshCatalog: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshCatalog"]>(),
}));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: state.user,
    configurationLoaded: () => true,
    configuration: () => ({
      agent: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "on" },
      agentModels: [
        { provider: "fixture", id: "model", thinkingLevels: ["medium"] },
        { provider: "deepseek", id: "deepseek-flash", thinkingLevels: ["medium"] },
      ],
    }),
    refreshPeople: state.refreshPeople,
    refreshConfiguration: state.refreshConfiguration,
    refreshCatalog: state.refreshCatalog,
  }),
}));
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  loadManagedUsers: state.users,
  createUser: state.createUser,
  updateUser: state.updateUser,
  loadPersonalCredentials: state.credentials,
  updatePersonalCredentials: state.saveCredentials,
  loadSharedDmsCredentials: async () => ({ configured: false, url: "", revision: 0 }),
  loadSharedSlsCredentials: async () => ({ configured: false, revision: 0 }),
  loadRepositories: state.repositories,
  registerRepository: state.register,
  updateRepository: state.updateRepository,
  deleteRepository: state.removeRepository,
}));
import { PersonalCredentials } from "./PersonalCredentials";
import { UserManagement } from "./UserManagement";
import { RepositoryManagement } from "./RepositoryManagement";
import { settle } from "../test-settle";

const alice: Person = { subject: "alice", name: "Alice", email: "alice@example.test", role: "developer", isAdmin: true };
// Personal credential tests use a developer without management access, so dialogs edit personal groups.
const personalOnly: Person = { ...alice, isAdmin: false };
const users: ManagedUser[] = [
  { ...alice, revision: 2, active: true, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" },
  { ...alice, subject: "inactive", name: "Inactive", email: "inactive@example.test", revision: 0, active: false, isAdmin: false, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" },
];
const status: PersonalCredentialStatus = {
  model: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "off", apiKey: "" },
  gitSshConfigured: true,
  gitPrivateKey: "",
  productionDmsConfigured: false,
  productionDmsUrl: "",
  productionDmsAuthorization: "",
  productionSlsConfigured: false,
  productionSlsAccessKeyId: "",
  productionSlsAccessKeySecret: "",
  revision: 3,
};
beforeEach(() => {
  state.user = () => alice;
  state.users.mockResolvedValue(structuredClone(users));
  state.createUser.mockResolvedValue(users[0]);
  state.updateUser.mockResolvedValue(users[0]);
  state.credentials.mockResolvedValue(status);
  state.saveCredentials.mockResolvedValue({ ...status, revision: 4 });
  state.repositories.mockResolvedValue([
    { id: "repo", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", name: "Repository", url: "git@example.test:team/repo.git", group: "other", services: [], revision: 2 },
  ]);
  state.register.mockResolvedValue({ id: "new" });
  state.updateRepository.mockResolvedValue({ ok: true });
  state.removeRepository.mockResolvedValue(undefined);
  state.refreshPeople.mockResolvedValue([]);
  state.refreshConfiguration.mockResolvedValue({
    agent: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "off", runtime: {}, apiKey: "", apiKeyConfigured: false, revision: 0 },
    agentModels: [],
    environments: [],
    services: [],
  });
  state.refreshCatalog.mockResolvedValue({ environments: [], services: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

test("inactive personnel are hidden until requested and enablement carries the row revision", async () => {
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  expect(screen.queryByText("Inactive")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: /^已停用/ }));
  await screen.findByText("Inactive");
  fireEvent.click(screen.getByRole("button", { name: "启用" }));
  await waitFor(() => expect(state.updateUser).toHaveBeenCalledWith("inactive", { active: true, expectedRevision: 0 }));
  await waitFor(() => expect(state.refreshPeople).toHaveBeenCalled());
});

test("deactivation asks for confirmation while activation does not", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  const row = screen.getByText("Alice").closest("tr")!;
  fireEvent.click(within(row).getByRole("button", { name: "停用" }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]![0]).toContain("停用“Alice”");
  await settle();
  expect(state.updateUser).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  fireEvent.click(within(row).getByRole("button", { name: "停用" }));
  await waitFor(() => expect(state.updateUser).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ active: false })));
});

test("new personnel use a stable email account and failures retain the draft", async () => {
  state.createUser.mockRejectedValueOnce(new Error("conflict"));
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
  const dialog = await screen.findByRole("dialog", { name: "添加人员" });
  await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "New person" } });
  await fireEvent.input(within(dialog).getByLabelText("人员邮箱"), { target: { value: "NEW@example.test" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await within(dialog).findByRole("alert");
  expect(within(dialog).getByLabelText("人员姓名")).toHaveProperty("value", "New person");
  expect(state.createUser).toHaveBeenCalledWith({ subject: "new@example.test", name: "New person", email: "NEW@example.test", role: "product", isAdmin: false });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

for (const outcome of ["success", "failure"] as const)
  test(`old identity personnel save ${outcome} cannot close or overwrite the next editor`, async () => {
    const [user, setUser] = createSignal<Person>(alice);
    state.user = user;
    let finish!: () => void;
    state.createUser.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = outcome === "success" ? () => resolve(users[0]) : () => reject(new Error("old_user_save_failed"));
        }),
    );
    render(() => <UserManagement />);
    await screen.findByText("Alice");
    fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
    let dialog = await screen.findByRole("dialog");
    await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "Old draft" } });
    await fireEvent.input(within(dialog).getByLabelText("人员邮箱"), { target: { value: "old@example.test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    setUser({ ...alice, subject: "bob", name: "Bob" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
    dialog = await screen.findByRole("dialog");
    await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "Current draft" } });
    finish();
    await settle();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByLabelText("人员姓名")).toHaveProperty("value", "Current draft");
    expect(screen.queryByText("old_user_save_failed")).toBeNull();
    expect(state.refreshPeople).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
  });

test("a repository save finishing after navigation refreshes shared bindings without reloading the disposed list", async () => {
  let finish!: () => void;
  state.updateRepository.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  const view = render(() => <RepositoryManagement />);
  await showUnusedRepositories();
  await screen.findByText("Repository");
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.updateRepository).toHaveBeenCalledOnce());
  view.unmount();
  finish();
  await waitFor(() => expect(state.refreshConfiguration).toHaveBeenCalledOnce());
  expect(state.refreshCatalog).toHaveBeenCalledOnce();
  expect(state.repositories).toHaveBeenCalledOnce();
  expect(state.updateRepository).toHaveBeenCalledOnce();
});

test("credential popup opens directly, preserves blanks and reports stale writes without discarding the new value", async () => {
  state.user = () => personalOnly;
  state.saveCredentials.mockRejectedValueOnce(new Error("configuration_changed"));
  render(() => <PersonalCredentials />);
  await screen.findByText("SSH Key");
  fireEvent.click(screen.getByRole("button", { name: "更新我的 SSH Key" }));
  let dialog = await screen.findByRole("dialog");
  expect(within(dialog).queryByRole("button", { name: "替换" })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(state.saveCredentials).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "更新我的 SSH Key" }));
  dialog = await screen.findByRole("dialog");
  const privateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nreplacement\n-----END OPENSSH PRIVATE KEY-----";
  await fireEvent.input(within(dialog).getByLabelText("SSH 私钥"), { target: { value: privateKey } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("配置已被更新");
  expect(within(dialog).getByLabelText("SSH 私钥")).toHaveProperty("value", privateKey);
  expect(state.saveCredentials).toHaveBeenCalledWith({ expectedRevision: 3, git: { mode: "replace", type: "ssh", privateKey } });
});

test("personal model preserves its key and cannot save a stale draft until reloaded", async () => {
  state.user = () => personalOnly;
  state.saveCredentials.mockRejectedValueOnce(new Error("configuration_changed"));
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  fireEvent.click(screen.getByRole("button", { name: "更新我的 API Key" }));
  const dialog = await screen.findByRole("dialog", { name: "更新 API Key" });
  expect(within(dialog).getByLabelText("Codemode").closest(".ui-select")?.textContent).toContain("off");
  const latest = { ...status, revision: 4, model: { ...status.model!, codemode: "on" as const } };
  state.credentials.mockResolvedValue(latest);
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("配置已被更新");
  expect(state.saveCredentials).toHaveBeenCalledWith({ expectedRevision: 3, model: { mode: "replace", provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "off" } });
  expect(screen.getByRole("dialog")).toBe(dialog);
  const save = within(dialog).getByRole("button", { name: "保存" });
  expect(save).toHaveProperty("disabled", true);
  expect(within(dialog).getByRole("button", { name: "清除凭证" })).toHaveProperty("disabled", true);
  await fireEvent.click(save);
  expect(state.saveCredentials).toHaveBeenCalledTimes(1);
  expect(state.credentials).toHaveBeenCalledTimes(1);

  fireEvent.click(within(dialog).getByRole("button", { name: "重新加载" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: "更新我的 API Key" }));
  const reopened = await screen.findByRole("dialog", { name: "更新 API Key" });
  await waitFor(() => expect(within(reopened).getByLabelText("Codemode").closest(".ui-select")?.textContent).toContain("on"));
  fireEvent.click(within(reopened).getByRole("button", { name: "保存" }));
  const { apiKey: _storedKey, ...latestModel } = latest.model!;
  await waitFor(() => expect(state.saveCredentials).toHaveBeenLastCalledWith({ expectedRevision: 4, model: { mode: "replace", ...latestModel } }));
});

test("a new personal group starts from the shared model and switching providers requires a key", async () => {
  state.user = () => personalOnly;
  state.credentials.mockResolvedValue({ ...status, model: null });
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  fireEvent.click(screen.getByRole("button", { name: "设置我的 API Key" }));
  const dialog = await screen.findByRole("dialog", { name: "设置 API Key" });
  expect(within(dialog).getByLabelText("Codemode").closest(".ui-select")?.textContent).toContain("on");
  expect(within(dialog).queryByRole("button", { name: "清除凭证" })).toBeNull();
  fireEvent.click(within(dialog).getByLabelText("Provider"));
  fireEvent.click(await screen.findByRole("option", { name: "deepseek" }));
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("请填写 API Key");
  expect(state.saveCredentials).not.toHaveBeenCalled();
  await fireEvent.input(within(dialog).getByLabelText("API Key"), { target: { value: "deepseek-key" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(state.saveCredentials).toHaveBeenCalledWith({
      expectedRevision: 3,
      model: { mode: "replace", provider: "deepseek", model: "deepseek-flash", thinkingLevel: "medium", codemode: "on", apiKey: "deepseek-key" },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("TicketOps is personal only, verifies a draft and clears the token when changing sites", async () => {
  render(() => <PersonalCredentials />);
  fireEvent.click(await screen.findByRole("button", { name: "设置我的 TicketOps" }));
  expect(screen.queryByRole("button", { name: "编辑共享 TicketOps" })).toBeNull();
  const dialog = within(await screen.findByRole("dialog"));
  const site = dialog.getByLabelText("TicketOps 站点地址");
  const token = dialog.getByLabelText("TicketOps Access Token");
  expect(site).toHaveProperty("value", "https://ticket.k3s.xhgjdev.com");
  expect(token).toHaveProperty("type", "password");
  await fireEvent.input(token, { target: { value: "old-token" } });
  await fireEvent.input(site, { target: { value: "https://ticket.example.test" } });
  await waitFor(() => expect(token).toHaveProperty("value", ""));
  state.saveCredentials.mockRejectedValueOnce(new Error("ticketops_identity_failed"));
  await fireEvent.input(token, { target: { value: "new-token" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存" }));
  expect((await dialog.findByRole("alert")).textContent).toContain("本人身份");
  expect(state.saveCredentials).toHaveBeenCalledWith({ expectedRevision: 3, ticketops: { mode: "replace", baseUrl: "https://ticket.example.test", token: "new-token" } });
  expect(token).toHaveProperty("value", "new-token");
});

test("clearing removes the whole personal model group", async () => {
  state.user = () => personalOnly;
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  fireEvent.click(screen.getByRole("button", { name: "更新我的 API Key" }));
  const dialog = await screen.findByRole("dialog");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  expect(confirm).toHaveBeenCalledWith("清除个人 API Key？清除后将使用共享凭证。");
  await waitFor(() => expect(state.saveCredentials).toHaveBeenCalledWith({ expectedRevision: 3, model: { mode: "clear" } }));
});

test("identity changes clear secret drafts and late credential success cannot mutate the next identity", async () => {
  const [user, setUser] = createSignal<Person>(personalOnly);
  state.user = user;
  let finish!: () => void;
  state.saveCredentials.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ...status, productionDmsConfigured: true });
      }),
  );
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  fireEvent.click(screen.getByRole("button", { name: "更新我的 SSH Key" }));
  await fireEvent.input(await screen.findByLabelText("SSH 私钥"), { target: { value: "old-secret" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  setUser({ ...alice, subject: "bob", name: "Bob" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await screen.findByText("模型 API Key");
  finish();
  await settle();
  expect(screen.queryByText("old-secret")).toBeNull();
  // Bob's own status: DMS, SLS and TicketOps still unset, unaffected by Alice's late SSH save.
  expect(screen.getAllByRole("button", { name: /^设置我的 / }).map((button) => button.getAttribute("aria-label"))).toEqual(["设置我的 DMS", "设置我的 SLS", "设置我的 TicketOps"]);
});

// The repository page opens on repositories services use; these fixtures are not used by any service.
async function showUnusedRepositories() {
  fireEvent.click(await screen.findByRole("radio", { name: /^未使用/ }));
}

async function chooseRepositoryGroup(dialog: HTMLElement, name: string) {
  const group = within(dialog).getByRole("combobox", { name: "仓库分组" });
  fireEvent.click(group);
  const search = await screen.findByRole("combobox", { name: "搜索 仓库分组" });
  await fireEvent.input(search, { target: { value: name } });
  const option = await screen.findByRole("option", { name });
  await waitFor(() => expect(search.getAttribute("aria-activedescendant")).toBe(option.id));
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => expect(group.textContent).toBe(name));
}

test("repository saving infers a name, preserves stale drafts and refreshes shared configuration", async () => {
  state.register.mockRejectedValueOnce(new Error("conflict"));
  render(() => <RepositoryManagement />);
  await showUnusedRepositories();
  await screen.findByText("Repository");
  fireEvent.click(screen.getByRole("button", { name: "登记仓库" }));
  const dialog = await screen.findByRole("dialog");
  await fireEvent.input(within(dialog).getByLabelText("仓库地址"), { target: { value: "git@example.test:team/added.git" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("请选择分组");
  expect(state.register).not.toHaveBeenCalled();
  await chooseRepositoryGroup(dialog, "新建分组…");
  await fireEvent.input(await within(dialog).findByLabelText("新分组名称"), { target: { value: "platform" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("仓库地址已存在"));
  expect(within(dialog).getByLabelText("仓库地址")).toHaveProperty("value", "git@example.test:team/added.git");
  expect(state.register).toHaveBeenCalledWith({ name: "added", url: "git@example.test:team/added.git", group: "platform" });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(state.refreshCatalog).toHaveBeenCalled());
  expect(state.refreshConfiguration).toHaveBeenCalled();
});

test("a repository save keeps the loaded list mounted and returns focus to the edited row", async () => {
  render(() => <RepositoryManagement />);
  await showUnusedRepositories();
  const list = await screen.findByRole("region", { name: "仓库列表" });
  let reload!: (rows: Awaited<ReturnType<typeof import("../data/client").loadRepositories>>) => void;
  state.repositories.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reload = resolve;
      }),
  );
  const opener = within(list).getByRole("button", { name: "编辑" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole("dialog", { name: "编辑仓库" });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(list.getAttribute("aria-busy")).toBe("true"));
  expect(screen.getByRole("region", { name: "仓库列表" })).toBe(list);
  reload([{ id: "repo", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", name: "Renamed", url: "git@example.test:team/repo.git", group: "other", services: [], revision: 3 }]);
  await within(list).findByText("Renamed");
  await waitFor(() => expect(document.activeElement).toBe(within(list).getByRole("button", { name: "编辑" })));
  expect(list.getAttribute("aria-busy")).toBe("false");
});

test("a deactivated person leaves the list and focus returns to the list instead of the page", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(() => <UserManagement />);
  const list = await screen.findByRole("region", { name: "人员列表" });
  await within(list).findByText("Alice");
  state.users.mockResolvedValue(structuredClone(users).map((user) => (user.subject === "alice" ? { ...user, active: false } : user)));
  const deactivate = within(screen.getByText("Alice").closest("tr")!).getByRole("button", { name: "停用" });
  deactivate.focus();
  fireEvent.click(deactivate);
  await waitFor(() => expect(within(list).queryByText("Alice")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(list));
});

test("repository usage navigates to its service and linked repositories cannot be deleted", async () => {
  state.repositories.mockResolvedValue([
    {
      id: "repo",
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-01T00:00:00Z",
      name: "Repository",
      url: "git@example.test:team/repo.git",
      group: "other",
      revision: 2,
      services: [{ key: "orders", name: "Orders" }],
    },
  ]);
  const select = vi.fn<(key: string) => void>();
  render(() => <RepositoryManagement onSelectService={select} />);
  await screen.findByText("Repository");
  fireEvent.click(screen.getByRole("button", { name: "Orders" }));
  expect(select).toHaveBeenCalledWith("orders");
  expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
});

test("a failed repository delete keeps the loaded table and reports the failure in the dialog", async () => {
  state.removeRepository.mockRejectedValueOnce(new Error("repository_in_use"));
  render(() => <RepositoryManagement />);
  await showUnusedRepositories();
  await screen.findByText("Repository");
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
  const alert = await within(dialog).findByRole("alert");
  expect(alert.textContent).toContain("repository_in_use");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByText("Repository")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(screen.getByText("Repository")).toBeTruthy();
});

for (const failedRead of ["configuration", "catalog"] as const)
  test(`repository retry restores shared ${failedRead} after a successful write without repeating it`, async () => {
    const shared = failedRead === "configuration" ? state.refreshConfiguration : state.refreshCatalog;
    shared.mockRejectedValueOnce(new Error("shared_refresh_failed"));
    render(() => <RepositoryManagement />);
    await showUnusedRepositories();
    await screen.findByText("Repository");
    fireEvent.click(screen.getByRole("button", { name: "登记仓库" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.input(within(dialog).getByLabelText("仓库地址"), { target: { value: "git@example.test:team/retry.git" } });
    await chooseRepositoryGroup(dialog, "其他");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("shared_refresh_failed");
    fireEvent.click(within(error).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(shared).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(state.register).toHaveBeenCalledTimes(1);
  });

test("personnel retry refreshes shared identities after a successful write without creating another user", async () => {
  state.refreshPeople.mockRejectedValueOnce(new Error("people_refresh_failed"));
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
  const dialog = await screen.findByRole("dialog");
  await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "New member" } });
  await fireEvent.input(within(dialog).getByLabelText("人员邮箱"), { target: { value: "new@example.test" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const error = await screen.findByRole("alert");
  expect(error.textContent).toContain("people_refresh_failed");
  fireEvent.click(within(error).getByRole("button", { name: "重试" }));
  await waitFor(() => expect(state.refreshPeople).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(state.createUser).toHaveBeenCalledTimes(1);
});

test("user management translates the actual admin authorization error and preserves its draft", async () => {
  state.createUser.mockRejectedValueOnce(new Error("admin_role_required"));
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
  const dialog = await screen.findByRole("dialog");
  await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "New member" } });
  await fireEvent.input(within(dialog).getByLabelText("人员邮箱"), { target: { value: "new@example.test" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("此操作需要管理权限");
  expect(within(dialog).getByLabelText("人员姓名")).toHaveProperty("value", "New member");
});

test("personnel email errors stay local and retain the entered name", async () => {
  render(() => <UserManagement />);
  await screen.findByText("Alice");
  fireEvent.click(screen.getByRole("button", { name: "添加人员" }));
  const dialog = await screen.findByRole("dialog");
  await fireEvent.input(within(dialog).getByLabelText("人员姓名"), { target: { value: "New member" } });
  await fireEvent.input(within(dialog).getByLabelText("人员邮箱"), { target: { value: "invalid-email" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("请填写有效的邮箱地址");
  expect(within(dialog).getByLabelText("人员姓名")).toHaveProperty("value", "New member");
  expect(state.createUser).not.toHaveBeenCalled();
});
