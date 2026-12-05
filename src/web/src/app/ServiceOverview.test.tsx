import { render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ServiceOverview } from "./ServiceOverview";
import type { Service } from "../data/client";

describe("service description", () => {
  it("shows repository branches in one compact matrix and omits redundant hints and environment counts", () => {
    const service: Service = {
      revision: 0,
      key: "orders",
      name: "Orders",
      description: "**Order service**",
      context: "**Order service**\n\n### 正式环境\n\n- SLS：orders-prod / application\n\n### 开发环境\n\n查询能力继承正式和测试环境。",
      repositories: [{ id: "binding", alias: "order-api", url: "git@example.test:orders.git" }],
      deployments: [
        { environmentKey: "test", repositoryBranches: [{ repositoryId: "binding", repositoryAlias: "order-api", baseBranch: "release/test" }], capabilities: [] },
        { environmentKey: "prod", repositoryBranches: [{ repositoryId: "binding", repositoryAlias: "order-api", baseBranch: "release/prod" }], capabilities: [] },
        { environmentKey: "dev", repositoryBranches: [{ repositoryId: "binding", repositoryAlias: "order-api", baseBranch: "develop" }], capabilities: [] },
      ],
    };
    const view = render(() => (
      <ServiceOverview
        service={service}
        repositories={[{ id: "catalog", revision: 0, name: "订单服务仓库", url: "git@example.test:orders.git", group: "other", createdAt: "", updatedAt: "", services: [] }]}
        environments={[
          { key: "prod", name: "正式" },
          { key: "test", name: "测试" },
          { key: "dev", name: "开发" },
        ]}
      />
    ));
    expect(screen.getByRole("heading", { name: "代码分支" })).toBeTruthy();
    const branches = screen.getByRole("region", { name: "仓库与环境分支" });
    expect(within(branches).getByText("订单服务仓库")).toBeTruthy();
    expect(
      within(branches)
        .getAllByRole("columnheader")
        .map((node) => node.textContent),
    ).toEqual(["仓库", "正式", "测试", "开发"]);
    // This development baseline differs from production, so it is shown rather than summarised.
    expect([...view.container.querySelectorAll(".service-repository-branch")].map((node) => node.textContent)).toEqual(["release/prod", "release/test", "develop"]);
    expect(view.container.querySelector(".service-repository-name")?.getAttribute("title")).toBe("git@example.test:orders.git");
    for (const redundant of ["个关联仓库", "仓库名称和地址由仓库配置统一维护", "部署引用", "个环境", "代码基准分支"]) expect(view.container.textContent).not.toContain(redundant);
    expect(view.container.querySelector(".service-environment-card")).toBeNull();
    expect(view.container.querySelector(".service-description strong")?.textContent).toBe("Order service");
    view.unmount();
  });

  it("summarises development baselines and each environment's query capabilities", () => {
    const branches = [{ repositoryId: "binding", repositoryAlias: "order-api", baseBranch: "master" }];
    const service: Service = {
      revision: 0,
      key: "orders",
      name: "Orders",
      description: "",
      repositories: [{ id: "binding", alias: "order-api", url: "git@example.test:orders.git" }],
      deployments: [
        { environmentKey: "dev", repositoryBranches: branches, capabilities: [] },
        {
          environmentKey: "prod",
          repositoryBranches: branches,
          capabilities: ["dms", "sls"],
          dms: { databases: [1, 2].map((index) => ({ instanceAlias: `db-${index}`, schemaName: "orders", instanceId: "", instanceHost: "", instancePort: "", databaseId: "" })) },
          sls: { region: "cn-hangzhou", project: "order-prod", logstores: ["app", "access", "error"] },
        },
        {
          environmentKey: "test",
          repositoryBranches: [{ ...branches[0]!, baseBranch: "test" }],
          capabilities: [],
          dbhub: [{ type: "mysql", host: "db.test", port: 3306, username: "reader", database: "orders", passwordConfigured: true }],
        },
      ],
    };
    const view = render(() => <ServiceOverview service={service} repositories={[]} environments={[]} />);
    const branchTable = screen.getByRole("region", { name: "仓库与环境分支" });
    expect(within(branchTable).getByText("同正式")).toBeTruthy();
    expect(screen.getByText("开发基线取自正式分支")).toBeTruthy();
    const rows = within(screen.getByRole("region", { name: "查询能力" })).getAllByRole("row");
    expect(rows.map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ["环境", "DMS", "SLS", "MySQL（DBHub）"],
      ["prod", "2 个库", "order-prod · 3 个 logstore", "—"],
      ["test", "—", "—", "1 个目标"],
      ["dev", "继承正式和测试"],
    ]);
    expect(screen.getByText(/暂无描述/)).toBeTruthy();
    view.unmount();
  });
});
