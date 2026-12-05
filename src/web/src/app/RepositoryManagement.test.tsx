import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Person } from "../data/client";
const state = vi.hoisted(() => ({ user: undefined as unknown, load: vi.fn<typeof import("../data/client").loadRepositories>() }));
vi.mock("./ApplicationResources", () => ({ useApplicationResources: () => ({ currentUser: state.user }) }));
vi.mock("../data/client", async (original) => ({ ...(await original<typeof import("../data/client")>()), loadRepositories: state.load }));
import { RepositoryManagement } from "./RepositoryManagement";
import { settle } from "../test-settle";
const repository = {
  id: "repository",
  revision: 0,
  name: "Example",
  url: "git@example.test:example.git",
  group: "other",
  // The page opens on repositories services use.
  services: [{ key: "orders", name: "Orders" }],
  createdAt: "2026-10-18T00:00:00.000Z",
  updatedAt: "2026-10-18T00:00:00.000Z",
};
beforeEach(() => {
  state.load.mockResolvedValue([repository]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const alice: Person = { subject: "alice", name: "Alice", email: "alice@example.test", role: "developer" };
for (const outcome of ["success", "failure"] as const)
  it(`ignores a previous identity's repository load ${outcome}`, async () => {
    const [user, setUser] = createSignal<Person>(alice);
    state.user = user;
    let finish!: () => void;
    state.load.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = outcome === "success" ? () => resolve([{ ...repository, name: "Stale repository" }]) : () => reject(new Error("old_identity_load_failed"));
        }),
    );
    render(() => <RepositoryManagement />);
    await waitFor(() => expect(state.load).toHaveBeenCalledOnce());
    setUser({ ...alice, subject: "bob", name: "Bob" });
    await screen.findByText("Example");
    finish();
    await settle();
    expect(screen.queryByText("Stale repository")).toBeNull();
    expect(screen.queryByText("old_identity_load_failed")).toBeNull();
  });
it("keeps a large repository directory in a keyboard-focusable list region", async () => {
  state.user = () => alice;
  state.load.mockResolvedValue(Array.from({ length: 300 }, (_, index) => ({ ...repository, id: `repository-${index}`, name: `Repository ${index}`, url: `git@example.test:repo-${index}.git` })));
  render(() => <RepositoryManagement />);
  const list = await screen.findByRole("region", { name: "仓库列表" });
  await within(list).findByText("Repository 299");
  expect(list.getAttribute("tabindex")).toBe("0");
  expect(list.classList.contains("ip-scrollbar")).toBe(true);
  expect(within(list).getAllByRole("row")).toHaveLength(301);
  expect(within(list).queryByRole("button", { name: "登记仓库" })).toBeNull();
});
it("filters by usage and by a name or address search, and says when nothing matches", async () => {
  state.user = () => ({ ...alice, role: "product" });
  state.load.mockResolvedValue([
    { ...repository, id: "used", name: "Used repo", url: "git@example.test:used.git", services: [{ key: "svc", name: "svc" }] },
    { ...repository, id: "idle", name: "Idle repo", url: "git@example.test:idle.git", services: [] },
  ]);
  render(() => <RepositoryManagement />);
  const list = await screen.findByRole("region", { name: "仓库列表" });
  await within(list).findByText("Used repo");
  const usage = screen.getByRole("radiogroup", { name: "使用状态" });
  expect(within(usage).getByRole("radio", { name: "在用 1" }).getAttribute("aria-checked")).toBe("true");
  expect(within(list).getAllByRole("row")).toHaveLength(2);
  expect(within(list).queryByText("Idle repo")).toBeNull();
  fireEvent.click(within(usage).getByRole("radio", { name: "未使用 1" }));
  await waitFor(() => expect(within(list).queryByText("Used repo")).toBeNull());
  expect(within(list).getByText("Idle repo")).toBeTruthy();
  fireEvent.click(within(usage).getByRole("radio", { name: "全部 2" }));
  await waitFor(() => expect(within(list).getAllByRole("row")).toHaveLength(3));
  const search = screen.getByRole("textbox", { name: "搜索仓库" });
  // The address matches as well as the name.
  fireEvent.input(search, { target: { value: "used.git" } });
  await waitFor(() => expect(within(list).queryByText("Idle repo")).toBeNull());
  expect(within(list).getByText("Used repo")).toBeTruthy();
  fireEvent.input(search, { target: { value: "missing" } });
  await waitFor(() => expect(within(list).getByText("没有匹配的仓库")).toBeTruthy());
});
it("retains full long names, addresses and service labels for truncated display", async () => {
  state.user = () => alice;
  const name = "example-docking-a-very-long-repository-name";
  const url = `git@example.test:digital-biz-projects/example/docking-servers/${name}.git`;
  state.load.mockResolvedValue([{ ...repository, name, url, services: [{ key: "ai-platform", name: "ai-platform" }] }]);
  render(() => <RepositoryManagement />);
  const list = await screen.findByRole("region", { name: "仓库列表" });
  expect((await within(list).findByText(name)).getAttribute("title")).toBe(name);
  expect(within(list).getByText(url).getAttribute("title")).toBe(url);
  expect(within(list).getByRole("button", { name: "ai-platform" }).getAttribute("title")).toBe("ai-platform");
});
it("shows repository usage and developer controls while retaining the full address", async () => {
  state.user = () => alice;
  render(() => <RepositoryManagement />);
  const panel = screen.getByRole("region", { name: "仓库管理" });
  const address = await within(panel).findByText(repository.url);
  expect(address.getAttribute("title")).toBe(repository.url);
  expect([...panel.querySelectorAll("th")].map((node) => node.textContent)).toEqual(["名称", "地址", "分组", "使用服务", ""]);
  expect(within(panel).getByRole("button", { name: "登记仓库" })).toBeTruthy();
  expect(within(panel).getByRole("button", { name: "编辑" })).toBeTruthy();
});

it("defaults to all and filters by saved groups independently of repository addresses and service bindings", async () => {
  state.user = () => ({ ...alice, role: "product" });
  state.load.mockResolvedValue(
    [
      ["Mall front", "git@example.test:digital-biz-projects/mdm/fronts/mall-front.git", "mall"],
      ["Mall server", "https://example.test/digital-biz-projects/XHGJ-MALL/servers/mall-server.git", "mall"],
      ["MDM docking", "ssh://git@example.test:2222/digital-biz-projects/mdm/docking-servers/mdm-docking.git", "integration"],
      ["Other namespace", "git@example.test:digital-ai-projects/mdm/app.git", "other"],
      ["Other repository", "git@example.test:digital-biz-projects/crm.git", "other"],
    ].map(([name, url, group]) => ({ ...repository, id: name, name, url, group, services: [{ key: "crm", name: "crm" }] })),
  );
  render(() => <RepositoryManagement />);
  const list = await screen.findByRole("region", { name: "仓库列表" });
  const filter = screen.getByRole("combobox", { name: "仓库分组" });
  const choose = async (name: string) => {
    fireEvent.click(filter);
    fireEvent.click(await screen.findByRole("option", { name }));
    await waitFor(() => expect(filter.textContent).toBe(name));
  };
  await within(list).findByText("Mall front");
  expect(filter.textContent).toBe("全部");
  expect(list.tabIndex).toBe(0);
  expect(within(list).getAllByRole("row")).toHaveLength(6);
  expect(screen.queryByRole("button", { name: "登记仓库" })).toBeNull();
  fireEvent.click(filter);
  expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["全部", "integration", "mall", "其他"]);
  fireEvent.click(screen.getByRole("option", { name: "mall" }));
  await waitFor(() => expect(filter.textContent).toBe("mall"));
  expect(within(list).getAllByRole("row")).toHaveLength(3);
  expect(within(list).getByText("Mall front")).toBeTruthy();
  expect(within(list).getByText("Mall server")).toBeTruthy();
  await choose("integration");
  expect(within(list).getAllByRole("row")).toHaveLength(2);
  expect(within(list).getByText("MDM docking")).toBeTruthy();
  await choose("其他");
  expect(within(list).getByText("Other namespace")).toBeTruthy();
  expect(within(list).getByText("Other repository")).toBeTruthy();
  await choose("全部");
  expect(within(list).getAllByRole("row")).toHaveLength(6);
  expect(state.load).toHaveBeenCalledOnce();
});
