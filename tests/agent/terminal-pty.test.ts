import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import type { openPiPty } from "../../src/agent/terminal/pty.ts";

async function fixture(t: TestContext, body: string, signal?: AbortSignal) {
  const directory = await mkdtemp(join(import.meta.dirname, "pty-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFile(new URL("../../src/agent/terminal/pty.ts", import.meta.url), join(directory, "pty.ts"));
  await writeFile(
    join(directory, "cli.ts"),
    `
    import { connect } from 'node:net';
    import { once } from 'node:events';
    import { accessSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import { createInterface } from 'node:readline';
    const socket = connect('/run/issue-pilot.sock');
    await once(socket, 'connect');
    const send = data => socket.write(JSON.stringify(data) + '\\n');
    ${body}
  `,
  );
  const open: typeof openPiPty = (await import(join(directory, "pty.ts"))).openPiPty;
  const messages: unknown[] = [];
  const exits: Error[] = [];
  let output = "";
  const pty = await open({
    ...(signal && { signal }),
    cols: 80,
    rows: 24,
    onMessage: (data) => messages.push(data),
    onOutput: (text) => {
      output += text;
    },
    onExit: (error) => exits.push(error),
  });
  t.after(() => pty.close());
  return { pty, messages, exits, output: () => output };
}

function reaped(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("Pi PTY isolates the display, gates output and separates keystrokes from JSON lines", { timeout: 20000 }, async (t) => {
  const { pty, messages, output, exits } = await fixture(
    t,
    `
    await import('@earendil-works/pi-coding-agent');
    process.stdout.write('before-ready');
    process.stdin.setRawMode(true);
    process.stdin.on('data', data => process.stdout.write('typed:' + data));
    const home = readdirSync('.');
    writeFileSync('scratch', 'ok');
    const hidden = ['/app/data', '/app/issue-pilot.config.ts', '/app/src/agent/engine.ts', '/bin/sh', '/usr/bin/bash', '/etc/passwd', '/proc/1/root', '/root'];
    const readonly = ['/app/package.json', '/app/src/agent/terminal/cli.ts', '/app/node_modules'].every(path => {
      try { accessSync(path, 2); return false; } catch { return existsSync(path); }
    });
    const tools = ['rg', 'fd'].map(name => spawnSync(name, ['--version']).status);
    const lines = createInterface({input:socket});
    lines.on('line', line => send({type:'size', length:JSON.parse(line).text.length, cols:process.stdout.columns, rows:process.stdout.rows}));
    socket.write('{"type":"rea');
    setTimeout(() => {
      socket.write('dy"}\\n');
      send({type:'probe', home, cwd:process.cwd(), env:process.env, hidden:hidden.every(path => !existsSync(path)), readonly, tools, tty:process.stdout.isTTY});
      const line = Buffer.from('{"type":"draft","text":"中"}\\n{"type":"interrupt"}\\n');
      const split = line.indexOf('中') + 1;
      socket.write(line.subarray(0,split));
      setTimeout(() => socket.write(line.subarray(split)), 10);
    }, 50);
  `,
  );
  await t.waitFor(() => assert.equal(messages.length, 3));
  assert.deepEqual(messages, [
    {
      type: "probe",
      home: [],
      cwd: "/home/pi",
      env: { HOME: "/home/pi", PATH: "/usr/bin", TERM: "xterm-256color", COLORTERM: "truecolor", PI_OFFLINE: "1", LANG: "C.UTF-8", PWD: "/home/pi" },
      hidden: true,
      readonly: true,
      tools: [0, 0],
      tty: true,
    },
    { type: "draft", text: "中" },
    { type: "interrupt" },
  ]);
  pty.resize(100, 30);
  pty.write("hello");
  const length = issuePilotConfig.http.sseQueuedBytes + 1;
  pty.send({ text: "a".repeat(length) });
  pty.send({ text: "ok" });
  await t.waitFor(() => assert.ok(messages.length === 5 && output().includes("hello")));
  assert.equal(output(), "typed:hello");
  assert.deepEqual(
    messages.slice(3),
    [length, 2].map((length) => ({ type: "size", length, cols: 100, rows: 30 })),
  );
  await Promise.all([pty.close(), pty.close()]);
  reaped(pty.pid);
  assert.deepEqual(exits, []);
});

for (const [name, body] of Object.entries({
  exit: "process.exit(1)",
  malformed: "socket.write('sensitive-content\\n')",
  premature: "send({type:'submit', text:'sensitive-content'})",
  oversized: "socket.write('a'.repeat(1024*1024 + 1))",
  stalled: "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
})) {
  test(`Pi PTY rejects ${name} startup without reflecting child text`, { timeout: 16000 }, async (t) => {
    await assert.rejects(fixture(t, body), { message: name === "stalled" ? /^pi_pty_startup_timeout$/ : /^pi_pty_(exited|disconnected|invalid_message|invalid_handshake|message_too_large)$/ });
  });
}

test("Pi PTY reaps a blocked child on queue overflow and reports just once", async (t) => {
  const { pty, exits } = await fixture(t, `send({type:'ready'}); while(true) {}`);
  const text = "x".repeat(issuePilotConfig.http.sseQueuedBytes);
  pty.send({ text });
  pty.send({ text });
  await t.waitFor(() => assert.ok(exits.length));
  reaped(pty.pid);
  await pty.close();
  assert.deepEqual(
    exits.map((error) => error.message),
    ["pi_pty_queue_overflow"],
  );
});

test("Pi PTY delivers a large raw paste and subsequent keys byte-for-byte after a temporary stall", async (t) => {
  const paste = "中🙂\x1b[A".repeat(16000);
  const expected = paste.repeat(3) + "end";
  const { pty, messages, exits } = await fixture(
    t,
    `
    process.stdin.setRawMode(true);
    send({type:'ready'});
    setTimeout(() => {
      const chunks = [];
      let length = 0;
      process.stdin.on('data', chunk => {
        chunks.push(chunk);
        length += chunk.length;
        if (length >= ${Buffer.byteLength(expected)}) send({type:'paste', text:Buffer.concat(chunks).toString()});
      });
    }, 100);
  `,
  );
  for (let i = 0; i < 3; i++) pty.write(paste);
  pty.write("");
  pty.write("end");
  await t.waitFor(() => assert.equal(messages.length, 1), { timeout: 5000 });
  assert.deepEqual(messages, [{ type: "paste", text: expected }]);
  assert.deepEqual(exits, []);
});

const stalledInput = "process.stdin.setRawMode(true); send({type:'ready'}); setInterval(() => {}, 1000)";

test("Pi PTY bounds queued keyboard bytes and reaps a stalled reader once", async (t) => {
  const { pty, exits } = await fixture(t, stalledInput);
  const paste = "中".repeat(100_000);
  for (let i = 0; i < 32; i++) pty.write(paste);
  await t.waitFor(() => assert.equal(exits.length, 1));
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_input_overflow");
});

test("Pi PTY times out stalled keyboard input even without further writes", { timeout: 16000 }, async (t) => {
  const { pty, exits } = await fixture(t, stalledInput);
  pty.write("x".repeat(131072));
  await t.waitFor(() => assert.equal(exits.length, 1), { timeout: 14000 });
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_input_timeout");
});

test("Pi PTY rejects pre-abort and reaps before rejecting an interrupted startup", { timeout: 5000 }, async (t) => {
  const pre = AbortSignal.abort();
  await assert.rejects(fixture(t, stalledInput, pre), { name: "AbortError" });
  const controller = new AbortController();
  const children = () => readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/).map(Number);
  const before = children();
  const opening = fixture(t, "setInterval(() => {}, 1000)", controller.signal);
  let pid: number | undefined;
  await t.waitFor(() => {
    pid = children().find((child) => child > 0 && !before.includes(child));
    assert.ok(pid);
  });
  controller.abort();
  await assert.rejects(opening, { name: "AbortError" });
  reaped(pid!);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("Pi PTY abort after ready retires stalled input and releases the replay iterator", async (t) => {
  const controller = new AbortController();
  const { pty, exits } = await fixture(t, stalledInput, controller.signal);
  let released = false;
  function* frames() {
    try {
      yield { type: "history", entries: ["x".repeat(1024 * 1024)] };
      assert.fail("replay resumed after abort");
    } finally {
      released = true;
    }
  }
  pty.write("x".repeat(131072));
  pty.sendReplay(frames());
  controller.abort();
  await t.waitFor(() => reaped(pty.pid));
  await pty.close();
  assert.ok(released);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.deepEqual(exits, []);
});

test("Pi PTY lazily streams history beyond the waiting budget before mount and live traffic", async (t) => {
  const { pty, messages, exits } = await fixture(
    t,
    `
    createInterface({input:socket}).on('line', line => {
      const {type, index} = JSON.parse(line);
      send({type, index});
    });
    send({type:'ready'});
  `,
  );
  const text = "x".repeat(1024 * 1024);
  const count = Math.ceil(issuePilotConfig.http.sseQueuedBytes / text.length) + 1;
  let pulled = 0;
  function* frames() {
    while (pulled < count) yield { type: "history", index: pulled++, entries: [text] };
    yield { type: "mount" };
  }
  pty.sendReplay(frames());
  assert.equal(pulled, 1);
  pty.send({ type: "live", index: 1 });
  pty.send({ type: "live", index: 2 });
  await t.waitFor(() => assert.equal(messages.length, count + 3), { timeout: 5000 });
  assert.deepEqual(messages, [...Array.from({ length: count }, (_, index) => ({ type: "history", index })), { type: "mount" }, { type: "live", index: 1 }, { type: "live", index: 2 }]);
  assert.deepEqual(exits, []);
});

test("Pi PTY enforces live waiting bytes during replay", async (t) => {
  const { pty, exits } = await fixture(t, stalledInput);
  pty.sendReplay([{ type: "history", entries: ["x".repeat(1024 * 1024)] }]);
  pty.send({ text: "x".repeat(issuePilotConfig.http.sseQueuedBytes) });
  await t.waitFor(() => assert.equal(exits.length, 1));
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_queue_overflow");
});

test("Pi PTY stops on a malformed replay frame before delivering queued traffic", async (t) => {
  const controller = new AbortController();
  const { pty, exits } = await fixture(t, stalledInput, controller.signal);
  pty.sendReplay([{ type: "history" }, [], { type: "mount" }]);
  pty.send({ type: "live" });
  await t.waitFor(() => assert.equal(exits.length, 1));
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_invalid_message");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("Pi PTY escalates when the supervisor cannot handle SIGTERM", async (t) => {
  const { pty, exits } = await fixture(t, `send({type:'ready'}); setInterval(() => {}, 1000)`);
  process.kill(pty.pid, "SIGSTOP");
  await pty.close();
  reaped(pty.pid);
  assert.deepEqual(exits, []);
});

test("Pi PTY rejects malformed live messages without delivering later lines", async (t) => {
  const { pty, messages, exits } = await fixture(t, `send({type:'ready'}); send({type:'draft', text:42}); send({type:'interrupt'})`);
  await t.waitFor(() => assert.ok(exits.length));
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_invalid_message");
  assert.deepEqual(messages, []);
});

test("Pi PTY disconnect closes a still running child", async (t) => {
  const { pty, exits } = await fixture(t, `send({type:'ready'}); setInterval(() => {}, 1000); socket.end()`);
  await t.waitFor(() => assert.ok(exits.length));
  reaped(pty.pid);
  assert.equal(exits[0]?.message, "pi_pty_disconnected");
});
