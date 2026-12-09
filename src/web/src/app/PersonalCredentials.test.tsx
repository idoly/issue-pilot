import { cleanup, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { PersonalCredentialStatus } from "../data/client";

const state = vi.hoisted(() => ({ user: undefined as unknown, load: vi.fn<typeof import("../data/client").loadPersonalCredentials>() }));
vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: state.user,
    configurationLoaded: () => true,
    configuration: () => ({ agent: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "on" }, agentModels: [] }),
  }),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), loadPersonalCredentials: state.load }));
import { PersonalCredentials } from "./PersonalCredentials";
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("shows exactly four personal credential groups without revealing secret values or account management", async () => {
  state.user = () => ({ subject: "alice", name: "Alice", role: "developer" });
  state.load.mockResolvedValue({
    revision: 0,
    model: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "on", apiKey: "" },
    gitSshConfigured: true,
    gitPrivateKey: "",
    productionDmsConfigured: true,
    productionDmsUrl: "https://personal.example.test/sse",
    productionDmsAuthorization: "",
    productionSlsConfigured: true,
    productionSlsAccessKeyId: "",
    productionSlsAccessKeySecret: "",
  });
  render(() => <PersonalCredentials />);
  const region = screen.getByRole("region", { name: "我的凭证" });
  await within(region).findByText("模型 API Key");
  for (const label of ["模型 API Key", "SSH Key", "SLS", "DMS"]) expect(within(region).getByText(label)).toBeTruthy();
  expect(within(region).getAllByText("已配置")).toHaveLength(4);
  expect(within(region).queryByText("钉钉")).toBeNull();
  expect(within(region).queryByRole("textbox")).toBeNull();
  expect(within(region).getAllByRole("button", { name: /^更新我的 / })).toHaveLength(4);
  // Dgate moved to 能力 as an ordinary MCP connection.
  expect(within(region).queryByText("Dgate")).toBeNull();
  // Without administrator access the shared groups are described, not editable.
  expect(within(region).queryByRole("button", { name: /^编辑共享 / })).toBeNull();
  expect(screen.queryByRole("region", { name: "用户列表" })).toBeNull();
});

test("ignores a credential response belonging to the previously selected user", async () => {
  const [user, setUser] = createSignal({ subject: "alice", name: "Alice" });
  state.user = user;
  let finish!: (value: PersonalCredentialStatus) => void;
  state.load
    .mockImplementationOnce(
      () =>
        new Promise<PersonalCredentialStatus>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({
      revision: 0,
      model: null,
      gitSshConfigured: false,
      gitPrivateKey: "",
      productionDmsConfigured: false,
      productionDmsUrl: "",
      productionDmsAuthorization: "",
      productionSlsConfigured: false,
      productionSlsAccessKeyId: "",
      productionSlsAccessKeySecret: "",
    });
  render(() => <PersonalCredentials />);
  await waitFor(() => expect(state.load).toHaveBeenCalledOnce());
  setUser({ subject: "bob", name: "Bob" });
  await screen.findByText("模型 API Key");
  finish({
    revision: 0,
    model: { provider: "fixture", model: "model", thinkingLevel: "medium", codemode: "on", apiKey: "" },
    gitSshConfigured: true,
    gitPrivateKey: "",
    productionDmsConfigured: false,
    productionDmsUrl: "",
    productionDmsAuthorization: "",
    productionSlsConfigured: false,
    productionSlsAccessKeyId: "",
    productionSlsAccessKeySecret: "",
  });
  // Bob has no role, so only the three groups anyone may hold are listed, and none is configured.
  await waitFor(() => expect(screen.getAllByRole("button", { name: /^设置我的 / })).toHaveLength(3));
  expect(screen.queryByRole("button", { name: /^更新我的 / })).toBeNull();
  // The SSH Key row is for developers only.
  expect(screen.queryByText("SSH Key")).toBeNull();
});

test("reports credential status failures without showing false configuration state", async () => {
  state.user = () => ({ subject: "alice", name: "Alice" });
  state.load.mockRejectedValue(new Error("credential_status_failed"));
  render(() => <PersonalCredentials />);
  expect((await screen.findByRole("alert")).textContent).toContain("credential_status_failed");
  expect(screen.queryByText("未配置")).toBeNull();
});

test("flags a model the catalog no longer offers in both columns", async () => {
  state.user = () => ({ subject: "alice", name: "Alice", role: "developer" });
  state.load.mockResolvedValue({
    revision: 0,
    model: { provider: "fixture", model: "retired", thinkingLevel: "medium", codemode: "on", apiKey: "" },
    gitSshConfigured: false,
    gitPrivateKey: "",
    productionDmsConfigured: false,
    productionDmsUrl: "",
    productionDmsAuthorization: "",
    productionSlsConfigured: false,
    productionSlsAccessKeyId: "",
    productionSlsAccessKeySecret: "",
  });
  render(() => <PersonalCredentials />);
  const row = (await screen.findByText("模型 API Key")).closest("tr")!;
  // The fixture catalog is empty, so neither the personal "retired" model nor the shared "model" can run.
  expect(within(row).getAllByText("模型不可用")).toHaveLength(2);
  expect(within(row).getAllByText("模型不可用")[0]!.closest("[title]")?.getAttribute("title")).toContain("请更换模型");
});
