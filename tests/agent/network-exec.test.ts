import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeLocalCommand } from "../../src/process.ts";

const entry = path.join(import.meta.dirname, "../../src/agent/network-exec.ts");

/** Runs the entry outside SRT with a stand-in proxychains4 that runs the command, which connects to the proxy port. */
async function runThroughProxy(port: number) {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-network-exec-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "proxychains4"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o700 });
  const connect = `require('node:net').connect(${port},'127.0.0.1').on('connect',function(){process.stdout.write('connected');this.end()}).on('error',()=>{process.exitCode=9})`;
  try {
    return await executeLocalCommand(process.execPath, [entry, root, path.join(root, `.runtime-proxy-${randomUUID()}.conf`), process.execPath, "-e", connect], {
      cwd: root,
      timeout: 15_000,
      environment: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HTTP_PROXY: `http://user:secret@localhost:${port}`, HTTPS_PROXY: `http://user:secret@localhost:${port}` },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

test("the command starts only after a slow proxy relay is listening", { timeout: 20_000 }, async () => {
  const port = await freePort();
  let server: Server | undefined;
  const late = setTimeout(() => {
    server = createServer((socket) => socket.end()).listen(port, "127.0.0.1");
  }, 1_000);
  try {
    const result = await runThroughProxy(port);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "connected");
  } finally {
    clearTimeout(late);
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
  }
});

test("a relay that never listens fails with a stable code instead of starting the command", { timeout: 20_000 }, async () => {
  const result = await runThroughProxy(await freePort());
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "issue_network_proxy_unavailable\n");
});
