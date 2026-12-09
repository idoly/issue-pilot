import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PersonalCredentialStatus } from "../data/client";

const state = vi.hoisted(() => ({
  user: undefined as unknown as () => { subject: string; name: string; role: string; isAdmin?: boolean },
  load: vi.fn<typeof import("../data/client").loadPersonalCredentials>(),
  savePersonal: vi.fn<typeof import("../data/client").updatePersonalCredentials>(),
  loadDms: vi.fn<typeof import("../data/client").loadSharedDmsCredentials>(),
  saveDms: vi.fn<typeof import("../data/client").updateSharedDmsCredentials>(),
  loadSls: vi.fn<typeof import("../data/client").loadSharedSlsCredentials>(),
  saveSls: vi.fn<typeof import("../data/client").updateSharedSlsCredentials>(),
  saveAgent: vi.fn<typeof import("../data/client").updateAgentConfiguration>(),
  refresh: vi.fn<ReturnType<typeof import("./ApplicationResources").useApplicationResources>["refreshConfiguration"]>(),
}));
const agent = {
  provider: "shared",
  model: "shared-model",
  thinkingLevel: "high" as const,
  codemode: "on" as const,
  runtime: { networkAllowedDomains: ["maven.aliyun.com:443"] },
  apiKey: "",
  apiKeyConfigured: true,
  revision: 4,
};
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: () => state.user(),
    configurationLoaded: () => true,
    refreshConfiguration: state.refresh,
    configuration: () => ({
      agent,
      agentModels: [
        { provider: "shared", id: "shared-model", thinkingLevels: ["medium", "high"] },
        { provider: "personal", id: "personal-model", thinkingLevels: ["low", "medium"] },
      ],
    }),
  }),
}));
vi.mock("../data/client", async (original) => ({
  ...(await original<typeof import("../data/client")>()),
  loadPersonalCredentials: state.load,
  updatePersonalCredentials: state.savePersonal,
  loadSharedDmsCredentials: state.loadDms,
  updateSharedDmsCredentials: state.saveDms,
  loadSharedSlsCredentials: state.loadSls,
  updateSharedSlsCredentials: state.saveSls,
  updateAgentConfiguration: state.saveAgent,
}));
import { PersonalCredentials } from "./PersonalCredentials";
import { settle } from "../test-settle";

const status: PersonalCredentialStatus = {
  revision: 2,
  model: { provider: "personal", model: "personal-model", thinkingLevel: "low", codemode: "off", apiKey: "" },
  gitSshConfigured: false,
  gitPrivateKey: "",
  productionDmsConfigured: true,
  productionDmsUrl: "https://personal.example.test/sse",
  productionDmsAuthorization: "",
  productionSlsConfigured: false,
  productionSlsAccessKeyId: "",
  productionSlsAccessKeySecret: "",
};
const admin = { subject: "alice", name: "Alice", role: "developer", isAdmin: true };
beforeEach(() => {
  state.user = () => admin;
  state.load.mockResolvedValue(status);
  state.savePersonal.mockResolvedValue({ ...status, revision: 3 });
  state.loadDms.mockResolvedValue({ configured: true, url: "https://shared.example.test/sse", authorization: "", revision: 5 });
  state.saveDms.mockResolvedValue({ configured: true, url: "https://new.example.test/sse", authorization: "", revision: 6 });
  state.loadSls.mockResolvedValue({ configured: true, accessKeyId: "", accessKeySecret: "", revision: 7 });
  state.saveSls.mockResolvedValue({ configured: false, accessKeyId: "", accessKeySecret: "", revision: 8 });
  state.saveAgent.mockResolvedValue({ ok: true, revision: 6 });
  state.refresh.mockResolvedValue({ agent: { ...agent, runtime: {}, apiKeyConfigured: true, revision: 5 }, agentModels: [], environments: [], services: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

const credentials = () => screen.getByRole("region", { name: "我的凭证" });
// The column an entry sits in decides the target: "我的" edits the person's group, "共享" the application's.
const openEntry = async (name: string) => {
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  fireEvent.click(within(credentials()).getByRole("button", { name }));
  return screen.findByRole("dialog");
};

test("the shared column edits the shared DMS group without revealing its Authorization", async () => {
  const dialog = await openEntry("编辑共享 DMS");
  expect(within(dialog).queryByRole("checkbox")).toBeNull();
  expect(within(dialog).getByLabelText("DMS 地址")).toHaveProperty("value", "https://shared.example.test/sse");
  expect(within(dialog).getByLabelText("新凭证")).toHaveProperty("value", "");
  await fireEvent.input(within(dialog).getByLabelText("DMS 地址"), { target: { value: "https://new.example.test/sse" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("Authorization");
  await fireEvent.input(within(dialog).getByLabelText("新凭证"), { target: { value: "Bearer shared" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.saveDms).toHaveBeenCalledWith({ expectedRevision: 5, mode: "replace", url: "https://new.example.test/sse", authorization: "Bearer shared" }));
  expect(state.savePersonal).not.toHaveBeenCalled();
});

test("the personal column edits the admin's own credentials", async () => {
  const dialog = await openEntry("更新我的 DMS");
  expect(within(dialog).getByLabelText("DMS 地址")).toHaveProperty("value", "https://personal.example.test/sse");
  await fireEvent.input(within(dialog).getByLabelText("新凭证"), { target: { value: "Bearer personal" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(state.savePersonal).toHaveBeenCalledWith({ expectedRevision: 2, production: { dms: { mode: "replace", url: "https://personal.example.test/sse", authorization: "Bearer personal" } } }),
  );
  expect(state.saveDms).not.toHaveBeenCalled();
});

test("shared SLS can be cleared with its own revision after confirming the shared scope", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const dialog = await openEntry("编辑共享 SLS");
  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  expect(confirm).toHaveBeenCalledWith("清除共享 SLS？所有未配置个人 SLS 的人员都将无法使用它。");
  await settle();
  expect(state.saveSls).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  await waitFor(() => expect(state.saveSls).toHaveBeenCalledWith({ expectedRevision: 7, mode: "clear" }));
});

test("clearing a personal group names the personal scope", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const dialog = await openEntry("更新我的 DMS");
  expect(within(dialog).getByLabelText("DMS 地址")).toHaveProperty("value", "https://personal.example.test/sse");
  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  expect(confirm).toHaveBeenCalledWith("清除个人 DMS？清除后将使用共享凭证。");
  await waitFor(() => expect(state.savePersonal).toHaveBeenCalledWith({ expectedRevision: 2, production: { dms: { mode: "clear" } } }));
  expect(state.saveDms).not.toHaveBeenCalled();
});

test("clearing the shared API key confirms before saving", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const dialog = await openEntry("编辑共享 API Key");
  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  expect(confirm).toHaveBeenCalledWith("清除共享 API Key？所有未配置个人 API Key 的人员都将无法使用它。");
  await settle();
  expect(state.saveAgent).not.toHaveBeenCalled();
});

test("the shared API key reuses the model dialog and keeps the global runtime settings", async () => {
  const dialog = await openEntry("编辑共享 API Key");
  expect(within(dialog).getByLabelText("模型").closest(".ui-select")?.textContent).toContain("shared-model");
  await fireEvent.input(within(dialog).getByLabelText("API Key"), { target: { value: "shared-key" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(state.saveAgent).toHaveBeenCalledWith({
      provider: "shared",
      model: "shared-model",
      thinkingLevel: "high",
      codemode: "on",
      runtime: agent.runtime,
      expectedRevision: 4,
      apiKey: { mode: "replace", value: "shared-key" },
    }),
  );
  await waitFor(() => expect(state.refresh).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(within(credentials()).getByRole("button", { name: "更新我的 API Key" }));
  const reopened = await screen.findByRole("dialog");
  await waitFor(() => expect(within(reopened).getByLabelText("模型").closest(".ui-select")?.textContent).toContain("personal-model"));
  fireEvent.click(within(reopened).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(state.savePersonal).toHaveBeenCalledWith({ expectedRevision: 2, model: { mode: "replace", provider: "personal", model: "personal-model", thinkingLevel: "low", codemode: "off" } }),
  );
});

test("a stale shared model keeps the draft and reloads the configuration before another save", async () => {
  state.saveAgent.mockRejectedValueOnce(new Error("configuration_changed"));
  const dialog = await openEntry("编辑共享 API Key");
  await fireEvent.input(within(dialog).getByLabelText("API Key"), { target: { value: "shared-key" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  const reload = await within(dialog).findByRole("button", { name: "重新加载" });
  expect(within(dialog).getByLabelText("API Key")).toHaveProperty("value", "shared-key");
  expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  expect(state.refresh).not.toHaveBeenCalled();
  fireEvent.click(reload);
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(state.saveAgent).toHaveBeenCalledTimes(1);
});

test("non-admins see no shared entries and never read shared credential status", async () => {
  state.user = () => ({ ...admin, isAdmin: false });
  const dialog = await openEntry("更新我的 DMS");
  expect(within(credentials()).queryByRole("button", { name: /^编辑共享 /, hidden: true })).toBeNull();
  expect(within(credentials()).getAllByText("由管理员维护")).toHaveLength(2);
  expect(within(dialog).getByLabelText("DMS 地址")).toHaveProperty("value", "https://personal.example.test/sse");
  expect(state.loadDms).not.toHaveBeenCalled();
  expect(state.loadSls).not.toHaveBeenCalled();
});

test("admins without the developer role keep their own API key entry but have no SSH Key row", async () => {
  state.user = () => ({ ...admin, role: "product" });
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  expect(within(credentials()).getByRole("button", { name: "编辑共享 API Key" })).toBeTruthy();
  expect(within(credentials()).getByRole("button", { name: "更新我的 API Key" })).toHaveProperty("disabled", false);
  expect(within(credentials()).queryByRole("button", { name: /我的 SSH Key$/ })).toBeNull();
  expect(within(credentials()).queryByRole("rowheader", { name: "SSH Key" })).toBeNull();
});

test("a shared key draft never reaches the personal dialog and entries stay disabled during save", async () => {
  state.load.mockResolvedValue({ ...status, model: { provider: agent.provider, model: agent.model, thinkingLevel: agent.thinkingLevel, codemode: agent.codemode, apiKey: "" } });
  let finish!: () => void;
  state.savePersonal.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ...status, revision: 3 });
      }),
  );
  const shared = await openEntry("编辑共享 API Key");
  await fireEvent.input(within(shared).getByLabelText("API Key"), { target: { value: "shared-draft" } });
  fireEvent.click(within(shared).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(within(credentials()).getByRole("button", { name: "更新我的 API Key" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByLabelText("API Key")).toHaveProperty("value", "");
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(within(credentials()).getByRole("button", { name: "编辑共享 API Key", hidden: true })).toHaveProperty("disabled", true);
  finish();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(state.savePersonal.mock.calls[0]![0].model).not.toHaveProperty("apiKey");
});

for (const group of ["dms", "sls"] as const)
  test(`late shared ${group} save does not overwrite the next admin's status`, async () => {
    const [user, setUser] = createSignal(admin);
    state.user = user;
    const save = group === "dms" ? state.saveDms : state.saveSls;
    let finish!: () => void;
    if (group === "dms")
      state.saveDms.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ configured: true, url: "https://old-response.example.test/sse", authorization: "", revision: 6 });
          }),
      );
    else
      state.saveSls.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ configured: false, accessKeyId: "", accessKeySecret: "", revision: 8 });
          }),
      );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const dialog = await openEntry(group === "dms" ? "编辑共享 DMS" : "编辑共享 SLS");
    fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    state.loadDms.mockResolvedValue({ configured: true, url: "https://bob.example.test/sse", authorization: "", revision: 20 });
    state.loadSls.mockResolvedValue({ configured: true, accessKeyId: "", accessKeySecret: "", revision: 20 });
    setUser({ ...admin, subject: "bob", name: "Bob" });
    await waitFor(() => expect(state.load).toHaveBeenCalledTimes(2));
    await screen.findByText("模型 API Key");
    finish();
    await settle();
    fireEvent.click(within(credentials()).getByRole("button", { name: group === "dms" ? "编辑共享 DMS" : "编辑共享 SLS" }));
    const reopened = await screen.findByRole("dialog");
    expect(within(reopened).queryByLabelText<HTMLInputElement>("DMS 地址")?.value).toBe(group === "dms" ? "https://bob.example.test/sse" : undefined);
    fireEvent.click(within(reopened).getByRole("button", { name: "清除凭证" }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ expectedRevision: 20, mode: "clear" }));
  });

for (const outcome of ["success", "failure"] as const)
  test(`late model save ${outcome} cannot mutate another identity's editor`, async () => {
    const [user, setUser] = createSignal(admin);
    state.user = user;
    let finish!: () => void;
    state.saveAgent.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = outcome === "success" ? () => resolve({ ok: true, revision: 6 }) : () => reject(new Error("old_model_save_failed"));
        }),
    );
    const dialog = await openEntry("编辑共享 API Key");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    setUser({ ...admin, subject: "bob", name: "Bob" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("模型 API Key");
    fireEvent.click(within(credentials()).getByRole("button", { name: "编辑共享 API Key" }));
    const reopened = await screen.findByRole("dialog");
    await fireEvent.input(within(reopened).getByLabelText("API Key"), { target: { value: "bob-draft" } });
    let finishNext!: () => void;
    state.saveAgent.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishNext = () => resolve({ ok: true, revision: 7 });
        }),
    );
    fireEvent.click(within(reopened).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(finishNext).toBeTypeOf("function"));
    finish();
    await settle();
    expect(screen.getByRole("dialog")).toBe(reopened);
    expect(within(reopened).getByLabelText("API Key")).toHaveProperty("value", "bob-draft");
    // Bob's save is still in flight; the old identity's settlement neither finished nor failed it.
    expect(within(reopened).getByRole("button", { name: "清除凭证" })).toHaveProperty("disabled", true);
    expect(within(reopened).queryByRole("alert")).toBeNull();
    finishNext();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

test("an identity change discards the previous admin's shared status", async () => {
  const [user, setUser] = createSignal(admin);
  state.user = user;
  render(() => <PersonalCredentials />);
  await screen.findByText("模型 API Key");
  await waitFor(() => expect(state.loadDms).toHaveBeenCalledTimes(1));
  setUser({ ...admin, subject: "bob", name: "Bob", isAdmin: false });
  await waitFor(() => expect(state.load).toHaveBeenCalledTimes(2));
  expect(state.loadDms).toHaveBeenCalledTimes(1);
});
