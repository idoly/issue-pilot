import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DGATE_ENDPOINTS } from "../../../domain/contracts";
import type { PersonalCredentialStatus } from "../data/client";

const state = vi.hoisted(() => ({
  load: vi.fn<typeof import("../data/client").loadPersonalCredentials>(),
  save: vi.fn<typeof import("../data/client").updatePersonalCredentials>(),
}));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: () => ({ subject: "alice", name: "Alice", role: "product" }),
    configurationLoaded: () => true,
    configuration: () => ({ agent: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "on" }, agentModels: [] }),
  }),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), loadPersonalCredentials: state.load, updatePersonalCredentials: state.save }));
import { PersonalCredentials } from "./PersonalCredentials";
import { settle } from "../test-settle";

const [hangzhou, shanghai] = DGATE_ENDPOINTS.map((endpoint) => endpoint.url);
const token = "fixture-dgate-token";
const empty: PersonalCredentialStatus = { revision: 2, model: null, gitSshConfigured: false, dgateConfigured: false };
const configured: PersonalCredentialStatus = { ...empty, dgateConfigured: true, dgateEndpoint: hangzhou };

beforeEach(() => {
  state.load.mockResolvedValue(empty);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

const openDgate = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog");
};
const region = (dialog: HTMLElement, label: string) => within(within(dialog).getByRole("radiogroup", { name: "Dgate 地域" })).getByRole("radio", { name: label });

test("saves a new group for the chosen region and never shows the token again", async () => {
  state.save.mockResolvedValue({ ...empty, revision: 3, dgateConfigured: true, dgateEndpoint: shanghai });
  render(() => <PersonalCredentials />);
  const row = (await screen.findByText("Dgate")).closest("tr")!;
  expect(within(row).getByText("未配置")).toBeTruthy();
  let dialog = await openDgate("设置我的 Dgate");
  expect(region(dialog, "杭州").getAttribute("aria-checked")).toBe("true");
  await fireEvent.click(region(dialog, "上海"));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("请填写凭证");
  expect(state.save).not.toHaveBeenCalled();

  await fireEvent.input(within(dialog).getByLabelText("新凭证"), { target: { value: token } });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith({ expectedRevision: 2, dgate: { mode: "replace", endpoint: shanghai, token } }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(within(row).getByText("已配置")).toBeTruthy();

  dialog = await openDgate("更新我的 Dgate");
  expect(region(dialog, "上海").getAttribute("aria-checked")).toBe("true");
  const secret = within(dialog).getByLabelText("新凭证") as HTMLInputElement;
  expect(secret.value).toBe("");
  expect(secret.placeholder).toBe("留空保留原值");
  expect(document.body.textContent).not.toContain(token);
});

test("an unchanged group is retained without a request, a new region needs the token again, and clearing is explicit", async () => {
  state.load.mockResolvedValue(configured);
  state.save.mockResolvedValue(empty);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  render(() => <PersonalCredentials />);
  let dialog = await openDgate("更新我的 Dgate");
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await settle();
  expect(state.save).not.toHaveBeenCalled();

  dialog = await openDgate("更新我的 Dgate");
  await fireEvent.click(region(dialog, "北京"));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("更换地域时请填写 Token");
  expect(state.save).not.toHaveBeenCalled();
  expect(region(dialog, "北京").getAttribute("aria-checked")).toBe("true");

  fireEvent.click(within(dialog).getByRole("button", { name: "清除凭证" }));
  expect(confirm).toHaveBeenCalledWith("清除个人 Dgate？清除后以你为凭证所有者的工单不再使用 Dgate。");
  await waitFor(() => expect(state.save).toHaveBeenCalledWith({ expectedRevision: 2, dgate: { mode: "clear" } }));
  const row = (await screen.findByText("Dgate")).closest("tr")!;
  await waitFor(() => expect(within(row).getByText("未配置")).toBeTruthy());
});
