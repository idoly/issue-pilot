import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({
  user: undefined as unknown as () => { subject: string; name: string; role: string; isAdmin?: boolean },
  load: vi.fn<typeof import("../data/client").loadDgateSwitch>(),
  save: vi.fn<typeof import("../data/client").updateDgateSwitch>(),
}));
vi.mock("./ApplicationResources", () => ({ useApplicationResources: () => ({ currentUser: () => state.user() }) }));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), loadDgateSwitch: state.load, updateDgateSwitch: state.save }));
import { DgateSettings } from "./DgateSettings";
import { settle } from "../test-settle";

const admin = { subject: "alice", name: "Alice", role: "developer", isAdmin: true };
beforeEach(() => {
  state.user = () => admin;
  state.load.mockResolvedValue({ enabled: false });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const toggle = (label: string) => within(screen.getByRole("radiogroup", { name: "Agent 使用 Dgate" })).getByRole("radio", { name: label });

test("administrators see the switch off by default and turn it on", async () => {
  state.save.mockResolvedValue({ enabled: true });
  render(() => <DgateSettings />);
  const section = screen.getByRole("region", { name: "Dgate 数据网关" });
  expect(section.textContent).toContain("默认关闭");
  await waitFor(() => expect(toggle("关闭").getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(toggle("启用"));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith(true));
  await waitFor(() => expect(toggle("启用").getAttribute("aria-checked")).toBe("true"));
});

test("a refused save keeps the stored state and offers a reload", async () => {
  state.save.mockRejectedValue(new Error("admin_role_required"));
  render(() => <DgateSettings />);
  await waitFor(() => expect(toggle("关闭").getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(toggle("启用"));
  expect((await screen.findByRole("alert")).textContent).toContain("此操作需要管理权限");
  expect(toggle("关闭").getAttribute("aria-checked")).toBe("true");
  state.load.mockResolvedValue({ enabled: true });
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  await waitFor(() => expect(toggle("启用").getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("people without administrator access see nothing and read nothing", async () => {
  state.user = () => ({ subject: "bob", name: "Bob", role: "developer" });
  render(() => <DgateSettings />);
  await settle();
  expect(screen.queryByRole("region", { name: "Dgate 数据网关" })).toBeNull();
  expect(state.load).not.toHaveBeenCalled();
});
