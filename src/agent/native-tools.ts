import path from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { formats } from "@earendil-works/pi-schema/formats";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { KeyedSerialQueue } from "../serial.ts";
import { executeLocalCommand } from "../process.ts";
import { assertIssueLaunchEnvironment, SandboxCleanupFailure, type IssueFilesystemPolicy } from "./issue-sandbox.ts";
import { NativeWorker } from "./native-worker.ts";

export const issueLocalCommands = new KeyedSerialQueue();
/** Shared writable inodes would bypass the mount boundary. Inspect before starting a session. */
export async function assertIssueHardlinks(root: string): Promise<void> {
  // One find process instead of a serial readdir/lstat walk: every message restarts prod/test sessions,
  // and large checkouts make the walk dominate session start. Output is streamed because a package store
  // such as pnpm can contain many internal hardlinks; the old byte budget failed the whole session.
  const linked = new Map<string, { seen: number; links: number }>();
  const abort = new AbortController();
  let carry = "";
  let entries = 0;
  let overflow = false;
  const consume = (line: string) => {
    const [device, inode, links] = line.trim().split(" ");
    if (!device || !inode || !links) return;
    if (++entries > issuePilotConfig.limits.process.hardlinkEntries) {
      overflow = true;
      abort.abort();
      return;
    }
    const key = `${device}:${inode}`,
      previous = linked.get(key);
    linked.set(key, { seen: (previous?.seen ?? 0) + 1, links: Number(links) });
  };
  const result = await executeLocalCommand("find", [root, "-xdev", "-type", "f", "-links", "+1", "-printf", "%D %i %n\n"], {
    timeout: issuePilotConfig.limits.process.diskUsageMs,
    signal: abort.signal,
    // Three 64-bit decimal fields plus separators fit in 64 bytes per entry. Keep stderr bounded too.
    maxOutputBytes: 64 * issuePilotConfig.limits.process.hardlinkEntries + issuePilotConfig.limits.process.diskUsageOutputBytes,
    onStdout: (chunk) => {
      if (overflow) return;
      const lines = `${carry}${chunk}`.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (overflow) return;
        consume(line);
      }
    },
  }).catch((error: unknown) => {
    if (overflow) return undefined;
    throw error;
  });
  if (carry && !overflow) consume(carry);
  if (overflow) throw new Error("issue_hardlink_entry_limit_exceeded");
  if (!result || result.killed || result.code !== 0) throw new Error("issue_hardlink_inspection_failed");
  if ([...linked.values()].some((entry) => entry.seen < entry.links)) throw new Error("issue_external_hardlink_requires_inspection");
}
export function issueCommandEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [
    "PATH",
    "HOME",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "TZ",
    "JAVA_HOME",
    "MAVEN_HOME",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_COMPILE_CACHE",
    "NODE_DISABLE_COMPILE_CACHE",
  ])
    if (process.env[name] !== undefined) result[name] = process.env[name]!;
  assertIssueLaunchEnvironment(extra);
  const gitConfigCount = Number(extra.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(gitConfigCount) || gitConfigCount < 0 || gitConfigCount > 128) throw new Error("invalid_issue_git_environment");
  const gitConfig = Array.from({ length: gitConfigCount }, (_, index) => [extra[`GIT_CONFIG_KEY_${index}`], extra[`GIT_CONFIG_VALUE_${index}`]]);
  if (gitConfig.some(([key, value]) => !key || value === undefined)) throw new Error("invalid_issue_git_environment");
  return {
    ...result,
    NODE_PATH: path.resolve(import.meta.dirname, "../../node_modules"),
    ...extra,
    // Reuse the host's compiled SDK without letting tools populate a cache trusted by the service.
    NODE_COMPILE_CACHE_READONLY: "1",
    ...(extra.GIT_SSH_COMMAND ? { ISSUE_PILOT_PERSONAL_GIT_SSH: extra.GIT_SSH_COMMAND } : {}),
    ...(gitConfig.length ? { ISSUE_PILOT_GIT_CONFIG: JSON.stringify(gitConfig) } : {}),
  };
}
type NativeRound = {
  controller: AbortController;
  worker?: NativeWorker;
  cleanupFailure?: Error;
};

/** Caller holds issueLocalCommands. A failed cleanup must still fail the prompt even if Pi catches the tool error. */
async function retire(round: NativeRound, toolFailure?: unknown): Promise<void> {
  if (round.cleanupFailure) throw round.cleanupFailure;
  const worker = round.worker;
  delete round.worker;
  try {
    await worker?.close();
  } catch (error) {
    if (!(error instanceof SandboxCleanupFailure) && error === toolFailure) return;
    round.cleanupFailure = error instanceof SandboxCleanupFailure ? error : new SandboxCleanupFailure([error], "issue_tool_cleanup_failed");
    throw round.cleanupFailure;
  }
}

/** A retained dev session gets a new generation at each prompt. Queue entries capture it before waiting. */
export class NativeToolSession {
  private round: NativeRound | undefined;
  private closing: Promise<void> | undefined;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  begin(): void {
    if (this.round || this.closing) throw new Error("native_round_already_running");
    this.round = { controller: new AbortController() };
  }

  active(root: string): NativeRound {
    if (!this.round || root !== this.root) throw new Error("native_round_not_running");
    return this.round;
  }

  /** Already inside the root queue. Do not enqueue another operation behind ourselves. */
  async beforeMutation(): Promise<void> {
    if (this.closing) throw new Error("native_round_closed");
    if (this.round) {
      const round = this.round;
      await retire(round);
      round.controller.signal.throwIfAborted();
    }
  }

  close(): Promise<void> {
    if (!this.round) return this.closing ?? Promise.resolve();
    const current = this.round;
    this.round = undefined;
    this.closing = issueLocalCommands
      .run(this.root, () => retire(current))
      .finally(() => {
        this.closing = undefined;
      });
    current.controller.abort(new Error("native_round_closed"));
    return this.closing;
  }
}

export function issueNativeTools(policy: IssueFilesystemPolicy, getEnvironment: () => Record<string, string> = () => ({}), session?: NativeToolSession): ToolDefinition<any, any, any>[] {
  const root = policy.writeRoot;
  const launch = () => {
    const env = issueCommandEnvironment(getEnvironment());
    // Compare values, not identities: arrays and settings may change in place.
    const { readRoots, networkDomains, ...fixed } = policy;
    const snapshot = { ...fixed, readRoots: [...(readRoots ?? [])], networkDomains: [...(networkDomains ?? [])] };
    return { env, snapshot, key: JSON.stringify([snapshot, env]) };
  };
  return [
    createReadToolDefinition(root),
    createBashToolDefinition(root),
    createEditToolDefinition(root),
    createWriteToolDefinition(root),
    createGrepToolDefinition(root),
    createFindToolDefinition(root),
    createLsToolDefinition(root),
  ].map((tool) => {
    const validate = compile(structuredClone(tool.parameters), { formats });
    const { renderCall: _renderCall, renderResult: _renderResult, ...metadata } = tool;
    return {
      ...metadata,
      execute: async (_id: string, input: unknown, signal: AbortSignal | undefined, update: ((value: any) => void) | undefined) => {
        const round: NativeRound = session?.active(root) ?? { controller: new AbortController() };
        const cancellation = signal ? AbortSignal.any([round.controller.signal, signal]) : round.controller.signal;
        return issueLocalCommands.run(root, async () => {
          cancellation.throwIfAborted();
          if (round.cleanupFailure) throw round.cleanupFailure;
          if (!validate.check(input)) throw new Error(`invalid_issue_${tool.name}_input`);
          try {
            const { env, snapshot, key } = launch();
            const single = !session || tool.name === "bash";
            if (round.worker && (single || round.worker.key !== key)) await retire(round);
            if (!round.worker) {
              cancellation.throwIfAborted();
              round.worker = await NativeWorker.start(snapshot, env, key, cancellation, single ? tool.name : undefined);
              if (launch().key !== key) throw new Error("issue_tool_scope_changed");
            }
            const result = await round.worker.execute(tool.name, input, cancellation, update);
            // An exited shell can leave background descendants. Never retain its namespace.
            if (single) await retire(round);
            cancellation.throwIfAborted();
            return result;
          } catch (error) {
            if (error instanceof SandboxCleanupFailure) round.cleanupFailure = error;
            if (round.worker) await retire(round, error);
            throw error;
          }
        });
      },
    };
  });
}
