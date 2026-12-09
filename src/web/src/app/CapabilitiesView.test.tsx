import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { McpConnection } from "../data/client";

const state = vi.hoisted(() => ({
  user: { subject: "alice", name: "Alice", role: "developer" } as { subject: string; name: string; role: string },
  personal: [] as McpConnection[],
  service: [] as McpConnection[],
}));
type Client = typeof import("../data/client");
const client = vi.hoisted(() => ({
  loadPersonalMcpConnections: vi.fn<Client["loadPersonalMcpConnections"]>(async () => state.personal),
  loadServiceMcpConnections: vi.fn<Client["loadServiceMcpConnections"]>(async () => state.service),
  createMcpConnection: vi.fn<Client["createMcpConnection"]>(),
  updateMcpConnection: vi.fn<Client["updateMcpConnection"]>(),
  deleteMcpConnection: vi.fn<Client["deleteMcpConnection"]>(),
  testMcpConnection: vi.fn<Client["testMcpConnection"]>(),
  loadApplicationEndpoints: vi.fn<Client["loadApplicationEndpoints"]>(async () => ({ endpoints: [] })),
}));

vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: () => state.user,
    configurationLoaded: () => true,
    refreshConfiguration: async () => undefined,
    configuration: () => ({
      services: [{ key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }, { environmentKey: "test" }] }],
    }),
  }),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), ...client }));
import { CapabilitiesView } from "./CapabilitiesView";

const row = (overrides: Partial<McpConnection>): McpConnection => ({
  id: "row",
  name: "dgate",
  url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
  transport: "streamable_http",
  enabled: true,
  credentialConfigured: true,
  deploymentId: null,
  service: null,
  ...overrides,
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.user = { subject: "alice", name: "Alice", role: "developer" };
  state.personal = [];
  state.service = [];
});

test("one generic form asks for a name and an address", async () => {
  render(() => <CapabilitiesView />);
  const mine = await screen.findByRole("region", { name: "我的 MCP" });
  await within(mine).findByText(/还没有个人 MCP/);
  fireEvent.click(within(mine).getByRole("button", { name: "添加" }));
  const dialog = await screen.findByRole("dialog", { name: "添加我的 MCP" });
  // One generic form: no connection type, region or vendor token field.
  expect(within(dialog).queryByRole("radio", { name: "自定义" })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("请填写名称和地址");
  fireEvent.input(within(dialog).getByLabelText("MCP 地址"), { target: { value: "https://mcp.example.test/mcp" } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe("请填写名称"));
  expect(client.createMcpConnection).not.toHaveBeenCalled();
});

test("adds a personal connection, sends a bare token as Bearer and never shows credentials back", async () => {
  client.createMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const mine = await screen.findByRole("region", { name: "我的 MCP" });
  await within(mine).findByText(/还没有个人 MCP/);
  fireEvent.click(within(mine).getByRole("button", { name: "添加" }));
  const dialog = await screen.findByRole("dialog", { name: "添加我的 MCP" });
  fireEvent.input(within(dialog).getByLabelText("MCP 名称"), { target: { value: "dgate" } });
  fireEvent.input(within(dialog).getByLabelText("MCP 地址"), { target: { value: "https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate" } });
  fireEvent.input(within(dialog).getByLabelText("MCP 凭证"), { target: { value: "fixture-token" } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(client.createMcpConnection).toHaveBeenCalledWith(true, {
      name: "dgate",
      url: "https://dgate-mcp-cn-shanghai.aliyuncs.com/mcp/dgate",
      transport: "streamable_http",
      enabled: true,
      credentialUpdate: { mode: "replace", values: { authorization: "Bearer fixture-token" } },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(client.loadPersonalMcpConnections).toHaveBeenCalledTimes(2);
});

test("edits keep the stored credential unless the target moves, and the switch saves at once", async () => {
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp" })];
  client.updateMcpConnection.mockResolvedValue(row({}));
  client.testMcpConnection.mockResolvedValue({ tools: [{ name: "search", readOnly: true }] });
  render(() => <CapabilitiesView />);
  const mine = await screen.findByRole("region", { name: "我的 MCP" });
  await within(mine).findByText("mcp.example.test/mcp");
  fireEvent.click(within(mine).getByRole("button", { name: "测试" }));
  expect(await within(mine).findByText("1 个工具：search")).toBeTruthy();
  fireEvent.click(within(mine).getByRole("checkbox"));
  await waitFor(() => expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", expect.objectContaining({ enabled: false, credentialUpdate: { mode: "preserve" } })));
  const edit = within(mine).getByRole("button", { name: "编辑" });
  await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
  fireEvent.click(edit);
  const dialog = await screen.findByRole("dialog", { name: "编辑 MCP 连接" });
  fireEvent.input(within(dialog).getByLabelText("MCP 地址"), { target: { value: "https://other.example.test/mcp" } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("重新填写凭证");
  fireEvent.input(within(dialog).getByLabelText("MCP 地址"), { target: { value: "https://mcp.example.test/mcp" } });
  flush();
  fireEvent.input(within(dialog).getByLabelText("MCP 名称"), { target: { value: "docs2" } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", expect.objectContaining({ name: "docs2", credentialUpdate: { mode: "preserve" } })));
});

test("groups service connections by deployment and lets only developers change them", async () => {
  state.service = [
    row({ id: "svc", name: "Orders Dgate", deploymentId: "d1", service: { serviceKey: "orders", serviceName: "Orders", environmentKey: "prod" } }),
    row({ id: "svc-2", name: "Orders Docs", deploymentId: "d1", service: { serviceKey: "orders", serviceName: "Orders", environmentKey: "prod" } }),
  ];
  state.user = { subject: "bob", name: "Bob", role: "product" };
  render(() => <CapabilitiesView />);
  const services = await screen.findByRole("region", { name: "服务 MCP" });
  await within(services).findByText("Orders · prod");
  expect(within(services).getByText("Orders Dgate")).toBeTruthy();
  expect(within(services).getByText("Orders Docs")).toBeTruthy();
  expect(within(services).queryByRole("button")).toBeNull();
  // Everyone still manages their own connections.
  expect(within(screen.getByRole("region", { name: "我的 MCP" })).getByRole("button", { name: "添加" })).toBeTruthy();
});

test("pastes a standard mcpServers document to create connections in the chosen scope", async () => {
  client.createMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const mine = await screen.findByRole("region", { name: "我的 MCP" });
  await within(mine).findByText(/还没有个人 MCP/);
  fireEvent.click(within(mine).getByRole("button", { name: "粘贴导入" }));
  const dialog = await screen.findByRole("dialog", { name: "粘贴导入到我的 MCP" });
  const document = {
    mcpServers: {
      dgate: { url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate", headers: { Authorization: "Bearer fixture-token" } },
      docs: { url: "https://docs.example.test/mcp" },
    },
  };
  fireEvent.input(within(dialog).getByLabelText("mcpServers JSON"), { target: { value: JSON.stringify(document) } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "导入" }));
  await waitFor(() => expect(client.createMcpConnection).toHaveBeenCalledTimes(2));
  expect(client.createMcpConnection).toHaveBeenNthCalledWith(1, true, {
    name: "dgate",
    url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
    transport: "streamable_http",
    enabled: true,
    credentialUpdate: { mode: "replace", values: { authorization: "Bearer fixture-token" } },
  });
  expect(client.createMcpConnection).toHaveBeenNthCalledWith(2, true, {
    name: "docs",
    url: "https://docs.example.test/mcp",
    transport: "streamable_http",
    enabled: true,
    credentialUpdate: { mode: "clear" },
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // stdio entries are reported, not created.
  fireEvent.click(within(mine).getByRole("button", { name: "粘贴导入" }));
  const rejected = await screen.findByRole("dialog", { name: "粘贴导入到我的 MCP" });
  fireEvent.input(within(rejected).getByLabelText("mcpServers JSON"), { target: { value: '{ "mcpServers": { "local": { "command": "npx" } } }' } });
  flush();
  fireEvent.click(within(rejected).getByRole("button", { name: "导入" }));
  expect((await within(rejected).findByRole("alert")).textContent).toContain("不支持 stdio");
  expect(client.createMcpConnection).toHaveBeenCalledTimes(2);
});
