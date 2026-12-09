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
  authorization: null,
  stdio: null,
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

test("lists the person's connections with enable, edit and delete, and no test action", async () => {
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp" })];
  client.updateMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const list = await screen.findByRole("region", { name: "MCP" });
  await within(list).findByText("mcp.example.test/mcp");
  expect(within(list).queryByRole("button", { name: "测试" })).toBeNull();
  expect(within(list).queryByRole("button", { name: "添加" })).toBeNull();
  fireEvent.click(within(list).getByRole("checkbox"));
  await waitFor(() => expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", expect.objectContaining({ enabled: false, credentialUpdate: { mode: "preserve" } })));
});

test("edits through the paste dialog and keeps the stored credential when no Authorization is given", async () => {
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp", authorization: "Bearer stored-token" })];
  client.updateMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const list = await screen.findByRole("region", { name: "MCP" });
  await within(list).findByText("mcp.example.test/mcp");
  const edit = within(list).getByRole("button", { name: "编辑" });
  await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
  fireEvent.click(edit);
  const dialog = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  const field = within(dialog).getByLabelText("mcpServers JSON") as HTMLTextAreaElement;
  // The stored Authorization is shown as it is, not masked or re-created.
  expect(JSON.parse(field.value)).toEqual({ mcpServers: { docs: { url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer stored-token" } } } });
  fireEvent.input(field, { target: { value: JSON.stringify({ mcpServers: { docs: { url: "https://other.example.test/mcp", headers: { Authorization: "Bearer rotated" } } } }) } });
  flush();
  fireEvent.click(within(dialog).getByRole("button", { name: "导入" }));
  await waitFor(() =>
    expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", {
      name: "docs",
      url: "https://other.example.test/mcp",
      transport: "streamable_http",
      enabled: true,
      credentialUpdate: { mode: "replace", values: { authorization: "Bearer rotated" } },
    }),
  );
  // Re-importing the shown document sends the same header back unchanged.
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  client.updateMcpConnection.mockClear();
  fireEvent.click(within(list).getByRole("button", { name: "编辑" }));
  const again = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  fireEvent.click(within(again).getByRole("button", { name: "导入" }));
  await waitFor(() =>
    expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", expect.objectContaining({ credentialUpdate: { mode: "replace", values: { authorization: "Bearer stored-token" } } })),
  );
});

test("an edited document without headers keeps the stored credential instead of clearing it", async () => {
  // The owner list omits the header when the connection stored none; the dialog then carries no headers.
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp" })];
  client.updateMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const list = await screen.findByRole("region", { name: "MCP" });
  await within(list).findByText("mcp.example.test/mcp");
  fireEvent.click(within(list).getByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  expect(JSON.parse((within(dialog).getByLabelText("mcpServers JSON") as HTMLTextAreaElement).value)).toEqual({ mcpServers: { docs: { url: "https://mcp.example.test/mcp" } } });
  fireEvent.click(within(dialog).getByRole("button", { name: "导入" }));
  await waitFor(() => expect(client.updateMcpConnection).toHaveBeenLastCalledWith(true, "docs", expect.objectContaining({ credentialUpdate: { mode: "preserve" } })));
});

test("pastes a standard mcpServers document to create connections", async () => {
  client.createMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const mine = await screen.findByRole("region", { name: "MCP" });
  await within(mine).findByText(/还没有 MCP/);
  fireEvent.click(within(mine).getByRole("button", { name: "粘贴导入" }));
  const dialog = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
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
  const rejected = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  fireEvent.input(within(rejected).getByLabelText("mcpServers JSON"), { target: { value: '{ "mcpServers": { "local": { "command": "npx" } } }' } });
  flush();
  fireEvent.click(within(rejected).getByRole("button", { name: "导入" }));
  expect((await within(rejected).findByRole("alert")).textContent).toContain("不支持 stdio");
  expect(client.createMcpConnection).toHaveBeenCalledTimes(2);
});
