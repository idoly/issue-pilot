import { access, lstat, mkdir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { isManagedIssueFile } from "../workspace/work-files.ts";

const [mode, root] = process.argv.slice(2);
let id = 0;
const send = (type: string, data: unknown) => process.stdout.write(JSON.stringify({ id, type, data }) + "\n");
try {
  if (!root || !path.isAbsolute(root)) throw new Error("invalid_issue_tool_root");
  const own = async (file: string) => {
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("issue_write_outside_directory");
    if (isManagedIssueFile(relative) || relative.split(path.sep).some((part) => part.toLowerCase() === ".git")) throw new Error("managed_issue_file_private");
    const inside = (value: string) => {
      const relative = path.relative(root, value);
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    let ancestor = file;
    while (true) {
      const metadata = await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (metadata?.isSymbolicLink() && !inside(path.resolve(path.dirname(ancestor), await readlink(ancestor)))) throw new Error("issue_write_outside_directory");
      try {
        const actual = await realpath(ancestor);
        if (!inside(actual)) throw new Error("issue_write_outside_directory");
        const target = path.relative(root, actual);
        if (isManagedIssueFile(target) || target.split(path.sep).some((part) => part.toLowerCase() === ".git")) throw new Error("managed_issue_file_private");
        break;
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
        ancestor = path.dirname(ancestor);
      }
    }
  };
  const save = async (file: string, content: string) => {
    await own(file);
    const temporary = path.join(path.dirname(file), `.edit-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  };
  const factories = {
    read: () => createReadToolDefinition(root, { autoResizeImages: process.env.ISSUE_PILOT_IMAGE_AUTO_RESIZE !== "false" }),
    bash: () =>
      createBashToolDefinition(root, {
        ...(process.env.ISSUE_PILOT_SHELL_PATH ? { shellPath: process.env.ISSUE_PILOT_SHELL_PATH } : {}),
        ...(process.env.ISSUE_PILOT_SHELL_PREFIX ? { commandPrefix: process.env.ISSUE_PILOT_SHELL_PREFIX } : {}),
      }),
    grep: () => createGrepToolDefinition(root),
    find: () => createFindToolDefinition(root),
    ls: () => createLsToolDefinition(root),
    write: () =>
      createWriteToolDefinition(root, {
        operations: {
          mkdir: async (directory) => {
            await own(directory);
            await mkdir(directory, { recursive: true, mode: 0o700 });
          },
          writeFile: save,
        },
      }),
    edit: () =>
      createEditToolDefinition(root, {
        operations: {
          access: async (file) => {
            await own(file);
            await access(file);
          },
          readFile: async (file) => {
            await own(file);
            return readFile(file);
          },
          writeFile: save,
        },
      }),
  };
  const signal = new AbortController();
  process.once("SIGTERM", () => signal.abort(new Error("issue_tool_cancelled")));
  const context = {
    cwd: root,
    sessionManager: { getSessionId: () => process.env.PI_SESSION_ID ?? "", getSessionFile: () => process.env.PI_SESSION_FILE },
    model: {
      provider: process.env.PI_PROVIDER ?? "",
      id: process.env.PI_MODEL ?? "",
      input: JSON.parse(process.env.PI_MODEL_INPUT ?? '["text","image"]'),
      inputLimits: { images: { resize: JSON.parse(process.env.PI_MODEL_IMAGE_RESIZE ?? "null") ?? undefined } },
    },
    thinkingLevel: process.env.PI_REASONING_LEVEL,
  };
  const prepare = (name: keyof typeof factories) => {
    const tool = factories[name]();
    return { tool, validate: compile(tool.parameters, { formats }).check };
  };
  const tools = new Map<string, ReturnType<typeof prepare>>();
  const lines = mode === "--files" ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : [(await buffer(process.stdin)).toString("utf8")];
  for await (const line of lines) {
    signal.signal.throwIfAborted();
    // Named commands keep their one-shot JSON input (also used by processes already serving requests).
    const data: unknown = JSON.parse(line);
    const packet = mode === "--files" ? data : { id: 1, name: mode, input: data };
    if (!packet || typeof packet !== "object" || !("id" in packet) || packet.id !== ++id || !("name" in packet) || !("input" in packet)) throw new Error("invalid_issue_tool_request");
    const { name, input } = packet;
    if (typeof name !== "string" || !Object.hasOwn(factories, name) || (name === "bash" && mode === "--files")) throw new Error("invalid_issue_tool_name");
    let entry = tools.get(name);
    if (!entry) {
      entry = prepare(name as keyof typeof factories);
      tools.set(name, entry);
    }
    const { tool, validate } = entry;
    if (!validate(input)) throw new Error("invalid_issue_tool_input");
    const result = await tool.execute(String(id), input as never, signal.signal, (value) => send("update", value), context as never);
    send("result", result);
    // Do not retain arbitrary shell descendants or accept another request after Bash.
    if (mode !== "--files") break;
  }
} catch (error) {
  send("error", error instanceof Error ? error.message : "issue_native_tool_failed");
  process.exitCode = 1;
}
