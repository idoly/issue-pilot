import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { McpConnection } from "../data/client";

const state = vi.hoisted(() => ({
  user: { subject: "alice", name: "Alice", role: "developer" } as { subject: string; name: string; role: string },
  personal: [] as McpConnection[],
  subject: "alice",
}));
type Client = typeof import("../data/client");
const client = vi.hoisted(() => ({
  loadPersonalMcpConnections: vi.fn<Client["loadPersonalMcpConnections"]>(async () => state.personal),
  currentUserSubject: () => state.subject,
  createPersonalMcpConnection: vi.fn<Client["createPersonalMcpConnection"]>(),
  updatePersonalMcpConnection: vi.fn<Client["updatePersonalMcpConnection"]>(),
  deletePersonalMcpConnection: vi.fn<Client["deletePersonalMcpConnection"]>(),
}));

vi.mock("./ApplicationResources", () => ({
  useApplicationResources: () => ({
    currentUser: user,
  }),
}));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), ...client }));
import { CapabilitiesView } from "./CapabilitiesView";

const [user, setUser] = createSignal(state.user, { name: "testMcpUser" });

const row = (overrides: Partial<McpConnection>): McpConnection => ({
  id: "row",
  name: "dgate",
  url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
  transport: "streamable_http",
  enabled: true,
  credentialConfigured: true,
  authorization: null,
  stdio: null,
  ...overrides,
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  setUser(state.user);
  state.subject = "alice";
  state.personal = [];
  flush();
});

test("lists the person's connections with enable, edit and delete, and no test action", async () => {
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp" })];
  client.updatePersonalMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const list = await screen.findByRole("region", { name: "MCP" });
  await within(list).findByText("mcp.example.test/mcp");
  expect(within(list).queryByRole("button", { name: "测试" })).toBeNull();
  expect(within(list).queryByRole("button", { name: "添加" })).toBeNull();
  fireEvent.click(within(list).getByRole("checkbox"));
  await waitFor(() => expect(client.updatePersonalMcpConnection).toHaveBeenLastCalledWith("docs", expect.objectContaining({ enabled: false, credentialUpdate: { mode: "preserve" } })));
});

test("edits through the paste dialog and keeps the stored credential when no Authorization is given", async () => {
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp", authorization: "Bearer stored-token" })];
  client.updatePersonalMcpConnection.mockResolvedValue(row({}));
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
    expect(client.updatePersonalMcpConnection).toHaveBeenLastCalledWith("docs", {
      name: "docs",
      url: "https://other.example.test/mcp",
      transport: "streamable_http",
      enabled: true,
      credentialUpdate: { mode: "replace", values: { authorization: "Bearer rotated" } },
    }),
  );
  // Re-importing the shown document sends the same header back unchanged.
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  client.updatePersonalMcpConnection.mockClear();
  await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
  fireEvent.click(within(list).getByRole("button", { name: "编辑" }));
  const again = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  fireEvent.click(within(again).getByRole("button", { name: "导入" }));
  await waitFor(() =>
    expect(client.updatePersonalMcpConnection).toHaveBeenLastCalledWith("docs", expect.objectContaining({ credentialUpdate: { mode: "replace", values: { authorization: "Bearer stored-token" } } })),
  );
});

test("an edited document without headers keeps the stored credential instead of clearing it", async () => {
  // The owner list omits the header when the connection stored none; the dialog then carries no headers.
  state.personal = [row({ id: "docs", name: "docs", url: "https://mcp.example.test/mcp" })];
  client.updatePersonalMcpConnection.mockResolvedValue(row({}));
  render(() => <CapabilitiesView />);
  const list = await screen.findByRole("region", { name: "MCP" });
  await within(list).findByText("mcp.example.test/mcp");
  fireEvent.click(within(list).getByRole("button", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  expect(JSON.parse((within(dialog).getByLabelText("mcpServers JSON") as HTMLTextAreaElement).value)).toEqual({ mcpServers: { docs: { url: "https://mcp.example.test/mcp" } } });
  fireEvent.click(within(dialog).getByRole("button", { name: "导入" }));
  await waitFor(() => expect(client.updatePersonalMcpConnection).toHaveBeenLastCalledWith("docs", expect.objectContaining({ credentialUpdate: { mode: "preserve" } })));
});

test("pastes a standard mcpServers document to create connections", async () => {
  client.createPersonalMcpConnection.mockResolvedValue(row({}));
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
  await waitFor(() => expect(client.createPersonalMcpConnection).toHaveBeenCalledTimes(2));
  expect(client.createPersonalMcpConnection).toHaveBeenNthCalledWith(1, {
    name: "dgate",
    url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate",
    transport: "streamable_http",
    enabled: true,
    credentialUpdate: { mode: "replace", values: { authorization: "Bearer fixture-token" } },
  });
  expect(client.createPersonalMcpConnection).toHaveBeenNthCalledWith(2, {
    name: "docs",
    url: "https://docs.example.test/mcp",
    transport: "streamable_http",
    enabled: true,
    credentialUpdate: { mode: "clear" },
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // stdio entries are reported, not created.
  const importButton = within(mine).getByRole("button", { name: "粘贴导入" });
  await waitFor(() => expect(importButton.hasAttribute("disabled")).toBe(false));
  fireEvent.click(importButton);
  const rejected = await screen.findByRole("dialog", { name: "粘贴导入 MCP" });
  fireEvent.input(within(rejected).getByLabelText("mcpServers JSON"), { target: { value: '{ "mcpServers": { "local": { "command": "npx" } } }' } });
  flush();
  fireEvent.click(within(rejected).getByRole("button", { name: "导入" }));
  expect((await within(rejected).findByRole("alert")).textContent).toContain("不支持 stdio");
  expect(client.createPersonalMcpConnection).toHaveBeenCalledTimes(2);
});

test("stops unsent imports and ignores old results after switching accounts", async () => {
  let rejectFirst!: (cause: Error) => void;
  client.createPersonalMcpConnection.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectFirst = reject;
    }),
  );
  render(() => <CapabilitiesView />);
  await screen.findByText(/还没有 MCP/);
  fireEvent.click(screen.getByRole("button", { name: "粘贴导入" }));
  const aliceDialog = await screen.findByRole("dialog");
  fireEvent.input(within(aliceDialog).getByLabelText("mcpServers JSON"), {
    target: {
      value: JSON.stringify({ mcpServers: { first: { url: "https://first.example.test" }, second: { url: "https://second.example.test", headers: { Authorization: "Bearer alice-only" } } } }),
    },
  });
  flush();
  fireEvent.click(within(aliceDialog).getByRole("button", { name: "导入" }));
  await waitFor(() => expect(client.createPersonalMcpConnection).toHaveBeenCalledTimes(1));

  state.subject = "bob";
  state.personal = [row({ name: "Bob's connection", url: "https://bob.example.test/mcp?token=bob-private" })];
  setUser({ subject: "bob", name: "Bob", role: "developer" });
  flush();
  const address = await screen.findByText("bob.example.test/mcp");
  expect(address.getAttribute("title")).toBe("bob.example.test/mcp");
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const bobDialog = await screen.findByRole("dialog");
  const field = within(bobDialog).getByLabelText("mcpServers JSON") as HTMLTextAreaElement;
  const bobDraft = field.value;
  expect(bobDraft).toContain("bob-private");
  rejectFirst(new Error("old_import_error"));
  await Promise.resolve();
  await Promise.resolve();
  flush();
  expect(client.createPersonalMcpConnection).toHaveBeenCalledTimes(1);
  expect(client.loadPersonalMcpConnections).toHaveBeenCalledTimes(2);
  expect(field.value).toBe(bobDraft);
  expect(within(bobDialog).queryByRole("alert")).toBeNull();
});
