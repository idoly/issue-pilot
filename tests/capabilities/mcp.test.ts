import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DomainError } from "../../src/domain/errors.ts";
import { connectMcp, createMcpFetch, inspectMcp, type McpConfiguration, type McpTool } from "../../src/mcp/client.ts";

const configuration: McpConfiguration = { id: "service-1", name: "Documents", url: "https://mcp.example.test/mcp", transport: "streamable_http", authorization: "Bearer private-token", enabled: true };
const schema = { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false };
const definitions: McpTool[] = [
  { name: "search", inputSchema: schema, annotations: { readOnlyHint: true } },
  { name: "write", inputSchema: schema, annotations: { destructiveHint: true } },
  { name: "unknown", inputSchema: schema },
];

for (const outcome of ["success", "failure", "cancelled"] as const)
  test(`MCP inspection reports close failures after ${outcome} without exposing private details`, async (context) => {
    const controller = new AbortController();
    const operation = new Error("private query detail"),
      cleanup = new Error("private connection token");
    context.mock.method(AbortSignal, "timeout", () => controller.signal);
    let closes = 0;
    await assert.rejects(
      inspectMcp(configuration, async () => ({
        async list() {
          if (outcome === "cancelled") controller.abort(operation);
          if (outcome !== "success") throw operation;
          return definitions;
        },
        async close() {
          closes++;
          throw cleanup;
        },
      })),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, outcome === "success" ? "mcp_close_failed" : "mcp_operation_cleanup_failed");
        assert.doesNotMatch(error.message, /private/);
        if (outcome === "success") assert.equal(error.cause, cleanup);
        else {
          assert.ok(error.cause instanceof AggregateError);
          assert.deepEqual(error.cause.errors, [operation, cleanup]);
        }
        return true;
      },
    );
    assert.equal(closes, 1);
    context.mock.restoreAll();
    const retry = await inspectMcp(configuration, async () => ({
      async list() {
        return definitions;
      },
      async close() {},
    }));
    assert.equal(retry.length, definitions.length);
  });

test("MCP startup preserves failed connection and cleanup diagnostics", async (context) => {
  const operation = new Error("private startup token"),
    cleanup = new Error("private transport detail");
  context.mock.method(globalThis, "fetch", async () => {
    throw operation;
  });
  let closes = 0;
  context.mock.method(StreamableHTTPClientTransport.prototype, "close", async () => {
    closes++;
    throw cleanup;
  });
  await assert.rejects(connectMcp(configuration, new AbortController().signal), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "mcp_connection_cleanup_failed");
    assert.ok(error.cause instanceof AggregateError);
    assert.ok(error.cause.errors.includes(cleanup));
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(closes, 1);
});

for (const transport of ["streamable_http", "sse"] as const) {
  test(`connects ${transport} with protected headers and tests tools without invoking them`, async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    let calls = 0;
    const methods: string[] = [];
    const request: typeof fetch = async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), configuration.authorization);
      assert.equal(init?.redirect, "error");
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET")
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
              controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const request = JSON.parse(String(init?.body));
      let result: unknown;
      if (request.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
      if (request.method === "tools/list") result = { tools: definitions };
      if (request.method === "tools/call") {
        calls += 1;
        result = { content: [{ type: "text", text: "ok" }] };
      }
      if (!result) return new Response(null, { status: 202 });
      const message = { jsonrpc: "2.0", id: request.id, result };
      if (transport === "sse") {
        stream!.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
        return new Response(null, { status: 202 });
      }
      return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });
    };
    const tools = await inspectMcp({ ...configuration, transport }, (configured, signal) => connectMcp(configured, signal, request));
    assert.deepEqual(tools, [
      { name: "search", readOnly: true },
      { name: "write", readOnly: false },
      { name: "unknown", readOnly: false },
    ]);
    assert.equal(calls, 0);
    assert.ok(methods.includes("POST"));
    if (transport === "sse") assert.ok(methods.includes("GET"));
  });
}

test("MCP discovery observes each cursor and validates a later page's tool output without replay", async () => {
  let pages = 0,
    calls = 0;
  const upstream: typeof fetch = async (_input, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    if (message.method === "tools/list") {
      assert.equal(message.params?.cursor, pages ? String(pages) : undefined);
      const name = "page_" + ++pages;
      const tools = [{ name, inputSchema: { type: "object" }, outputSchema: schema }];
      return reply(pages === 65 ? { tools } : { tools, nextCursor: String(pages) });
    }
    if (message.method === "tools/call") {
      calls++;
      return reply({ content: [], structuredContent: { query: calls === 1 ? 42 : "valid" } });
    }
    return new Response(null, { status: 202 });
  };
  const session = await connectMcp(configuration, AbortSignal.timeout(5_000), upstream);
  try {
    assert.equal((await session.list()).length, 65);
    await assert.rejects(session.call!("page_65", {}), /output schema/i);
    assert.equal(calls, 1);
    await session.call!("page_65", {});
    assert.equal(calls, 2);
    assert.equal(pages, 65);
  } finally {
    await session.close();
  }
});

for (const [scenario, code, expected] of [
  ["long", "mcp_invalid_cursor", 1],
  ["loop", "mcp_invalid_cursor", 2],
  ["over", "mcp_too_many_tools", 1],
  ["duplicate", "mcp_duplicate_tool_names", 2],
] as const)
  test(`MCP stops discovery at the first invalid page: ${scenario}`, async () => {
    let pages = 0;
    const upstream: typeof fetch = async (_input, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(String(init.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
      if (message.method !== "tools/list") return new Response(null, { status: 202 });
      pages++;
      assert.ok(pages <= expected);
      const tools = Array.from({ length: scenario === "over" ? 201 : 1 }, (_, index) => ({ name: "page_" + index, inputSchema: { type: "object" } }));
      return reply({ tools, nextCursor: scenario === "long" ? "x".repeat(1025) : scenario === "duplicate" ? String(pages) : "loop" });
    };
    await assert.rejects(
      inspectMcp(configuration, (config, signal) => connectMcp(config, signal, upstream)),
      { message: code },
    );
    assert.equal(pages, expected);
  });

test("guarded fetch preserves Request cancellation and RequestInit signal overrides", async () => {
  const requests: RequestInit[] = [];
  const upstream: typeof fetch = async (input, init) => {
    assert.ok(input instanceof Request);
    assert.ok(init);
    requests.push(init);
    return new Response("ok");
  };
  for (const override of [undefined, null, new AbortController().signal]) {
    const lifetime = new AbortController();
    const caller = new AbortController();
    const request = new Request(configuration.url, { signal: caller.signal });
    await createMcpFetch(configuration, lifetime.signal, upstream)(request, override === undefined ? undefined : { signal: override });
    const forwarded = requests.at(-1)?.signal;
    assert.ok(forwarded);
    const reason = new Error("caller_cancelled");
    caller.abort(reason);
    assert.equal(forwarded.aborted, override === undefined);
    if (override === undefined) assert.equal(forwarded.reason, reason);
    else {
      lifetime.abort(reason);
      assert.equal(forwarded.aborted, true);
      assert.equal(forwarded.reason, reason);
    }
  }
  const lifetime = new AbortController();
  const caller = new AbortController();
  await createMcpFetch(configuration, lifetime.signal, upstream)(new Request(configuration.url), { signal: caller.signal });
  caller.abort();
  assert.equal(requests.at(-1)?.signal?.aborted, true);
});

test("rejects redirects and cross-origin SSE targets without leaking remote errors", async () => {
  const failing: typeof fetch = async () => {
    throw new Error("private-token");
  };
  await assert.rejects(connectMcp(configuration, AbortSignal.timeout(100), failing), { message: "mcp_connection_failed" });
  let posted = false;
  const crossOrigin: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") !== "GET") {
      posted = true;
      throw new Error("cross-origin request attempted");
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: https://other.example.test/messages\n\n"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  await assert.rejects(connectMcp({ ...configuration, transport: "sse" }, AbortSignal.timeout(200), crossOrigin), /mcp_connection_failed|mcp_timeout_or_aborted/);
  assert.equal(posted, false);
  await assert.rejects(
    inspectMcp(configuration, async () => {
      throw new Error("private-token");
    }),
    { message: "mcp_operation_failed" },
  );
});

test("MCP owner failures are upstream DomainErrors whose message is the stable code", async () => {
  await assert.rejects(
    inspectMcp(configuration, async () => {
      throw new Error("private-token");
    }),
    (error) => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.category, "upstream");
      assert.equal(error.code, "mcp_operation_failed");
      assert.equal(error.message, error.code);
      return true;
    },
  );
});
