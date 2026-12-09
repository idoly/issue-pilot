import { describe, expect, it } from "vitest";
import { parseMcpServers } from "./mcp-import";

describe("mcpServers import", () => {
  it("reads one server from the standard shape and keeps the Authorization value as pasted", () => {
    const { servers, errors } = parseMcpServers(
      JSON.stringify({
        mcpServers: {
          dgate: { url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate", headers: { Authorization: "Bearer d_sk_fixture" } },
          docs: { type: "sse", url: "https://docs.example.test/mcp", headers: { authorization: "Bearer existing" } },
          public: { url: "https://public.example.test/mcp" },
          bare: { url: "https://bare.example.test/mcp", headers: { Authorization: "d_sk_bare" } },
        },
      }),
    );
    expect(errors).toEqual([]);
    expect(servers).toEqual([
      { name: "dgate", url: "https://dgate-mcp-cn-hangzhou.aliyuncs.com/mcp/dgate", transport: "streamable_http", authorization: "Bearer d_sk_fixture" },
      { name: "docs", url: "https://docs.example.test/mcp", transport: "sse", authorization: "Bearer existing" },
      { name: "public", url: "https://public.example.test/mcp", transport: "streamable_http", authorization: "" },
      // No scheme is added: the stored header is exactly the pasted text.
      { name: "bare", url: "https://bare.example.test/mcp", transport: "streamable_http", authorization: "d_sk_bare" },
    ]);
  });

  it("reports every rejected entry and creates none of them", () => {
    const { servers, errors } = parseMcpServers(
      JSON.stringify({
        mcpServers: {
          local: { command: "npx", args: ["-y", "server"] },
          insecure: { url: "http://mcp.example.test/mcp" },
          extra: { url: "https://extra.example.test/mcp", headers: { "X-Api-Key": "k" } },
          gitlab: { url: "https://gitlab.example.test/api/v4/mcp" },
          GITLAB: { url: "https://gitlab.example.test/api/v4/mcp" },
        },
      }),
    );
    expect(servers).toEqual([{ name: "gitlab", url: "https://gitlab.example.test/api/v4/mcp", transport: "streamable_http", authorization: "" }]);
    expect(errors).toEqual(["local：只支持远程 HTTPS MCP，不支持 stdio（command）", "insecure：只支持 HTTPS 地址", "extra：只支持 Authorization 头（发现 X-Api-Key）", "GITLAB：名称重复"]);
  });

  it("detects duplicates after trimming the stored name", () => {
    const { servers, errors } = parseMcpServers('{"mcpServers":{"docs":{"url":"https://docs.example.test"}," docs ":{"url":"https://another.example.test"}}}');
    expect(servers.map((server) => server.name)).toEqual(["docs"]);
    expect(errors).toEqual(["docs：名称重复"]);
  });

  it("accepts a bare map and explains malformed input", () => {
    expect(parseMcpServers('{ "docs": { "url": "https://docs.example.test/mcp" } }').servers).toEqual([
      { name: "docs", url: "https://docs.example.test/mcp", transport: "streamable_http", authorization: "" },
    ]);
    expect(parseMcpServers("not json").errors).toEqual(["不是有效的 JSON"]);
    expect(parseMcpServers("[]").errors).toEqual(["需要 JSON 对象"]);
    expect(parseMcpServers('{ "mcpServers": { "x": { "url": "https://x.example.test/mcp", "type": "stdio" } } }').errors).toEqual(['x：不支持的传输方式 "stdio"']);
    expect(parseMcpServers('{ "mcpServers": {} }').errors).toEqual(["没有找到服务器配置"]);
  });
});
