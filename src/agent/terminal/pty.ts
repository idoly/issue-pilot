import { mkdtempSync, realpathSync, rmdirSync, writeSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { spawn, type IPty } from "@lydell/node-pty";
import { issuePilotConfig } from "../../../issue-pilot.config.ts";

export interface PiPty {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  send(message: unknown): void;
  sendReplay(messages: Iterable<object>): void;
  close(): Promise<void>;
}

interface Options {
  signal?: AbortSignal;
  cols: number;
  rows: number;
  onOutput: (text: string) => void;
  onMessage: (data: unknown) => void;
  onExit: (error: Error) => void;
}

const terminal = "/app/src/agent/terminal";
const environment = { HOME: "/home/pi", PATH: "/usr/bin", TERM: "xterm-256color", COLORTERM: "truecolor", PI_OFFLINE: "1", LANG: "C.UTF-8" };

function sandbox(socket: string) {
  const args = ["--die-with-parent", "--unshare-all", "--clearenv", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", environment.HOME, "--chdir", environment.HOME];
  for (const [name, value] of Object.entries(environment)) args.push("--setenv", name, value);
  const root = resolve(import.meta.dirname, "../../..");
  for (const [source, destination] of [
    [`${root}/node_modules`, "/app/node_modules"],
    [`${root}/package.json`, "/app/package.json"],
    [import.meta.dirname, terminal],
    [socket, "/run/issue-pilot.sock"],
  ] as const) {
    if (realpathSync(source) !== source) throw new Error("pi_pty_redirected_mount");
    args.push("--ro-bind", source, destination);
  }
  args.push("--ro-bind", process.execPath, "/usr/bin/node", "--ro-bind", "/usr/bin/rg", "/usr/bin/rg", "--ro-bind", realpathSync("/usr/bin/fdfind"), "/usr/bin/fd");
  // Debian's dynamic loader and only the runtime dependencies of Node, rg and fd.
  const loader = process.arch === "arm64" ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2";
  const lib = process.arch === "arm64" ? "/lib/aarch64-linux-gnu" : "/lib/x86_64-linux-gnu";
  args.push("--ro-bind", realpathSync(loader), loader);
  for (const name of ["libatomic.so.1", "libdl.so.2", "libm.so.6", "libstdc++.so.6", "libgcc_s.so.1", "libpthread.so.0", "libc.so.6", "libpcre2-8.so.0"]) {
    args.push("--ro-bind", realpathSync(`${lib}/${name}`), `${lib}/${name}`);
  }
  return [...args, "--remount-ro", "/", "--", "/usr/bin/node", `${terminal}/cli.ts`];
}

function dimensions(cols: number, rows: number) {
  if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535)) throw new Error("pi_pty_invalid_size");
}

// IPty.write has no drain notification. Use the Unix implementation's nonblocking
// master fd getter (not declared on cross-platform IPty), never its private queue.
function keyboard(pty: IPty, fail: (reason: string) => void) {
  if (!("fd" in pty) || typeof pty.fd !== "number" || !("on" in pty) || typeof pty.on !== "function") throw new Error("pi_pty_input_failed");
  const fd = pty.fd;
  const size = 64 * 1024;
  const chunks: Buffer[] = [Buffer.allocUnsafe(size)];
  let offset = 0;
  let bytes = 0;
  let retry: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let closed = false;

  function close() {
    closed = true;
    clearTimeout(retry);
    clearTimeout(deadline);
    chunks.length = 0;
  }
  // The master can close before the process exit notification. Never retry a recycled fd.
  pty.on("close", close);

  function flush() {
    if (closed) return;
    const chunk = chunks[0]!;
    let written = 0;
    try {
      written = writeSync(fd, chunk, offset, Math.min(bytes, chunk.length - offset));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) return fail("input_failed");
    }
    if (written) {
      bytes -= written;
      offset += written;
      if (!bytes || offset === chunk.length) {
        if (bytes) chunks.shift();
        offset = 0;
      }
      clearTimeout(deadline);
      deadline = undefined;
    }
    if (bytes) {
      deadline ??= setTimeout(() => fail("input_timeout"), 10_000);
      retry = setTimeout(flush, written ? 0 : 10);
    }
  }

  function write(data: string) {
    if (closed || !data) return;
    if (bytes + Buffer.byteLength(data) > issuePilotConfig.http.sseQueuedBytes) return fail("input_overflow");
    const input = Buffer.from(data);
    const idle = bytes === 0;
    // Pack small keystrokes together so queue metadata is bounded too.
    for (let start = 0; start < input.length;) {
      const tail = (offset + bytes) % size;
      if (bytes && !tail) chunks.push(Buffer.allocUnsafe(size));
      const copied = input.copy(chunks.at(-1)!, tail, start);
      bytes += copied;
      start += copied;
    }
    if (idle) flush();
  }
  return { write, close };
}

export async function openPiPty({ cols, rows, onOutput, onMessage, onExit, signal }: Options): Promise<PiPty> {
  signal?.throwIfAborted();
  dimensions(cols, rows);
  const opening = Promise.withResolvers<PiPty>();
  const stopped = Promise.withResolvers<void>();
  const server = createServer();
  let directory: string | undefined;
  let child: IPty | undefined;
  let peer: Socket | undefined;
  let input: ReturnType<typeof keyboard> | undefined;
  let ready = false;
  let closing = false;
  let cleanupFailed = false;
  let killTimer: NodeJS.Timeout | undefined;
  let reapTimer: NodeJS.Timeout | undefined;
  let writeTimer: NodeJS.Timeout | undefined;
  const startup = setTimeout(() => fail("startup_timeout"), 10_000);
  const queue: string[] = [];
  let replay: Iterator<object> | undefined;
  let queuedBytes = 0;

  function stopListening() {
    if (server.listening) server.close(); // Unlinks the socket; the accepted connection stays open.
    if (directory) rmdirSync(directory);
    directory = undefined;
  }

  function close() {
    if (closing) return stopped.promise;
    closing = true;
    signal?.removeEventListener("abort", abort);
    input?.close();
    try {
      replay?.return?.();
    } catch {
      cleanupFailed = true;
    }
    replay = undefined;
    clearTimeout(startup);
    clearTimeout(writeTimer);
    queue.length = 0;
    peer?.destroy();
    try {
      stopListening();
    } catch {
      cleanupFailed = true;
    }
    if (child) {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child?.kill("SIGKILL"), 500);
      reapTimer = setTimeout(() => stopped.reject(new Error("pi_pty_reap_timeout")), 3000);
    } else finish();
    return stopped.promise;
  }

  function finish() {
    clearTimeout(killTimer);
    clearTimeout(reapTimer);
    if (cleanupFailed) stopped.reject(new Error("pi_pty_cleanup_failed"));
    else stopped.resolve();
  }

  function abort() {
    if (ready) void close().catch(onExit);
    else void close().then(() => opening.reject(signal?.reason), opening.reject);
  }

  function fail(reason: string) {
    if (closing) return;
    const report = (error: Error) => (ready ? onExit(error) : opening.reject(error));
    void close().then(() => report(new Error(`pi_pty_${reason}`)), report);
  }

  function encode(message: unknown) {
    const json = JSON.stringify(message);
    if (!json?.startsWith("{")) return fail("invalid_message");
    return json + "\n";
  }

  // Account for queue slots even for tiny JSON objects.
  function waitingBytes(line: string) {
    return Math.max(64, Buffer.byteLength(line));
  }

  // Pull one frame per completed write. Live frames wait behind the whole mount.
  function pump() {
    if (closing || writeTimer) return;
    try {
      let line: string | void;
      const next = replay?.next();
      if (next && !next.done) {
        line = encode(next.value);
        if (!line) return;
      } else {
        replay = undefined;
        line = queue.shift();
        if (!line) return;
        queuedBytes -= waitingBytes(line);
      }
      writeTimer = setTimeout(() => fail("write_timeout"), 10_000);
      peer!.write(line, (error) => {
        clearTimeout(writeTimer);
        writeTimer = undefined;
        if (error) fail("write_failed");
        else pump();
      });
    } catch {
      fail("write_failed");
    }
  }

  function sendReplay(messages: Iterable<object>) {
    if (closing) return;
    if (replay) return fail("invalid_message");
    try {
      replay = messages[Symbol.iterator]();
      pump();
    } catch {
      fail("write_failed");
    }
  }

  function send(message: unknown) {
    if (closing) return;
    try {
      const line = encode(message);
      if (!line) return;
      queuedBytes += waitingBytes(line);
      if ((writeTimer || replay) && queuedBytes > issuePilotConfig.http.sseQueuedBytes) return fail("queue_overflow");
      queue.push(line);
      pump();
    } catch {
      fail("write_failed");
    }
  }

  function receive(data: unknown) {
    if (!data || typeof data !== "object" || !("type" in data) || typeof data.type !== "string") return fail("invalid_message");
    if (ready) {
      if (!data.type || data.type === "ready") return fail("invalid_message");
      if ((data.type === "draft" || data.type === "submit") && (!("text" in data) || typeof data.text !== "string")) return fail("invalid_message");
      onMessage(data);
      return;
    }
    if (data.type !== "ready" || Object.keys(data).length !== 1 || !child) return fail("invalid_handshake");
    clearTimeout(startup);
    ready = true;
    const pty = child;
    opening.resolve({
      pid: pty.pid,
      close,
      send,
      sendReplay,
      write: input!.write,
      resize(cols, rows) {
        dimensions(cols, rows);
        if (closing) return;
        try {
          pty.resize(cols, rows);
        } catch {
          fail("resize_failed");
        }
      },
    });
  }

  server.on("error", () => fail("listen_failed"));
  server.on("connection", (socket) => {
    if (closing || peer) return socket.destroy();
    peer = socket;
    socket.on("error", () => fail("ipc_error"));
    socket.on("end", () => fail("disconnected"));
    socket.on("close", () => fail("disconnected"));
    try {
      stopListening();
    } catch {
      return fail("cleanup_failed");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const line = Buffer.allocUnsafe(1024 * 1024);
    let length = 0;
    socket.on("data", (chunk: Buffer) => {
      try {
        let start = 0;
        while (!closing && start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline < 0 ? chunk.length : newline;
          if (length + end - start > line.length) return fail("message_too_large");
          length += chunk.copy(line, length, start, end);
          if (newline < 0) break;
          receive(JSON.parse(decoder.decode(line.subarray(0, length))));
          length = 0;
          start = end + 1;
        }
      } catch {
        fail("invalid_message");
      }
    });
  });

  try {
    signal?.addEventListener("abort", abort, { once: true });
    directory = mkdtempSync("/tmp/issue-pilot-pty-");
    const path = `${directory}/ipc`;
    server.listen(path, () => {
      if (closing) return;
      try {
        child = spawn("/usr/bin/bwrap", sandbox(path), { cols, rows, cwd: "/", env: {}, name: environment.TERM });
        child.onExit(() => {
          child = undefined;
          if (closing) finish();
          else fail("exited");
        });
        input = keyboard(child, fail);
        child.onData((text) => {
          if (!ready || closing) return;
          try {
            onOutput(text);
          } catch {
            fail("output_failed");
          }
        });
      } catch {
        fail("spawn_failed");
      }
    });
  } catch {
    fail("listen_failed");
  }
  return opening.promise;
}
