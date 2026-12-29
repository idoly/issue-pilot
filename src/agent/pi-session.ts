import { DmsQueryRound } from "../capabilities/dms.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import path from "node:path";
import { open, readlink, rm, writeFile, type FileHandle } from "node:fs/promises";

import type { ImageContent } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultPackageManager,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type BoundaryResult,
  type BoundaryState,
  type ExtensionAPI,
  type ExtensionContext,
  type JsonAgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { applicationParameters } from "../configuration/parameters.ts";
import type { AgentRuntimeConfiguration, DeploymentConfig } from "../domain/contracts.ts";
import type { McpConfiguration } from "../mcp/client.ts";
import { preserveTeamXhgj, xhgjCodemodeRegistry } from "./xhgj.ts";
import { createIssueCodemodeExtension, mcpResourceTools } from "./codemode-extension.ts";
import { createIssueMcpExtension } from "../mcp/pi-extension.ts";
import { assertIssueLaunchEnvironment, prepareIssueCommand, SandboxCleanupFailure, type PreparedIssueCommand } from "./issue-sandbox.ts";
import { assertIssueHardlinks, issueNativeTools, NativeToolSession } from "./native-tools.ts";
import type { IssueWorkFileStore } from "../workspace/work-files.ts";
import { createPiModelRuntime, type PiModelRuntime } from "./model-runtime.ts";
import { createCapabilityTools, type ServiceToolScope } from "./service-query-tool.ts";
import { sessionToolAllowlist, type AgentSessionContext } from "./context.ts";
import { completedQueries, persistNestedQuery } from "./query-results.ts";

export interface GitCommitIdentity {
  name: string;
  email: string;
}

/** Admitted input a running round takes at a turn boundary; its started marker is already durable. */
export interface PulledInput {
  entryId: string;
  /** The model-facing text, shaped like a prompt. */
  text: string;
}

export interface StartPiSessionOptions {
  signal?: AbortSignal | undefined;
  manager: SessionManager;
  context: AgentSessionContext;
  stateRoot?: string;
  agentDirectory?: string;
  runtime?: AgentRuntimeConfiguration;
  deploymentConfig: DeploymentConfig;
  workspaceRoot: string;
  readRoots?: string[];
  /** SQLite-selected personal or shared key. Every session runtime is keyed by it; Operator auth.json/models.json keys never apply. */
  modelApiKey: string;
  gitIdentity?: GitCommitIdentity;
  serviceScopes?: ServiceToolScope[];
  workspaceTool?: ToolDefinition<any, any, any>;
  nativeTools?: NativeToolSession;
  mcpConfigurations?: McpConfiguration[];
  workFiles?: IssueWorkFileStore;
  systemPrompt: string;
  modelResponseIdleMs?: number;
  modelCompactionTimeoutMs?: number;
  /**
   * Takes admitted input at each completed turn boundary of a running prompt; Pi receives it as hidden custom
   * messages before its next provider request. Pi cannot settle, and so cannot abort, while this runs: it must not
   * wait for work a session stop holds. A rejection fails the prompt.
   */
  pullInput?: () => Promise<PulledInput[]>;
  onEvent: (event: JsonAgentSessionEvent) => void;
}

export interface ManagedPiSession {
  readonly session: AgentSession;
  readonly streaming: boolean;
  /** Set when this round's workspace tool changed the Issue's service scope; never reused, retired when the round ends. */
  scopeChanged?: boolean;
  /** Read-only rounds restore from durable history; retire the instance when its round completes or is cancelled. */
  retireAfterRound?: boolean;
  /** Key of the round inputs this session was prepared from (see round-inputs.ts); the engine reuses it only while they match. */
  inputKey?: string;
  prompt(message: string, images?: ImageContent[], command?: string, signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

export function isIssueSessionPath(file: string, root: string): boolean {
  return path.dirname(file) === root && path.basename(file).startsWith(".session-");
}

/**
 * SQLite binds a session file with FULL sync, so the file and its directory entry must be durable first.
 * Otherwise a power loss can leave the committed binding pointing at a truncated or missing transcript.
 * Session creation and reset sync both; admission needs only the existing file.
 */
export async function syncSessionFile(file: string): Promise<void> {
  await flushSessionEntries(file);
  const directory = await open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function createPrivateSessionManager(cwd: string, sessionDirectory: string): Promise<SessionManager> {
  const manager = SessionManager.create(cwd, sessionDirectory);
  const generatedFile = manager.getSessionFile();
  const sessionFile = generatedFile ? path.join(sessionDirectory, `.session-${path.basename(generatedFile)}`) : undefined;
  const header = manager.getHeader();
  if (!sessionFile || !header) throw new Error("failed_to_initialize_agent_session");

  await writeFile(sessionFile, `${JSON.stringify(header)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    await syncSessionFile(sessionFile);
    manager.setSessionFile(sessionFile);
  } catch (error) {
    try {
      await rm(sessionFile, { force: true });
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "agent_session_file_cleanup_failed");
    }
    throw error;
  }
  return manager;
}

/**
 * A bound session is one nonempty regular file of complete JSONL records whose first record is the session header.
 * Pi skips malformed lines and replaces a session without a header, so both are refused here instead.
 * Validated bytes are remembered per file: appends are the only normal way a session grows, so each open
 * only parses the new tail instead of re-reading a transcript that can reach tens of megabytes.
 */
const validatedSessions = new Map<string, { dev: number; ino: number; size: number; mtimeMs: number; sessionId: string; head: string; tail: string }>();
const validatedSessionsLimit = 256;

const sampleByteLimit = 4096;
/** Digest the first and last few KiB of a prefix; cheap evidence that an appended file was not rewritten. */
async function sampleBytes(descriptor: FileHandle, size: number): Promise<{ head: string; tail: string }> {
  const readAt = async (position: number) => {
    const buffer = Buffer.alloc(Math.min(sampleByteLimit, size));
    const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, position);
    return buffer.subarray(0, bytesRead);
  };
  return {
    head: createHash("sha256")
      .update(await readAt(0))
      .digest("hex"),
    tail: createHash("sha256")
      .update(await readAt(Math.max(0, size - sampleByteLimit)))
      .digest("hex"),
  };
}

/** Read line 1 only; an appended session must still carry the header this process validated. */
async function headerMatches(descriptor: FileHandle, sessionId: string): Promise<boolean> {
  const buffer = Buffer.alloc(4096);
  const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0);
  const line = buffer
    .subarray(0, bytesRead)
    .toString("utf8")
    .split("\n", 1)[0]!
    .replace(/^\uFEFF/, "");
  try {
    const header = JSON.parse(line) as { type?: unknown; id?: unknown };
    return header.type === "session" && header.id === sessionId;
  } catch {
    return false;
  }
}

/** Summary and transcript readers share the same regular-file boundary. The caller owns the returned handle. */
export async function openRegularSessionFile(file: string) {
  // NOFOLLOW refuses redirected files; NONBLOCK lets us reject a FIFO without hanging the scope queue.
  const descriptor = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") throw new Error("agent_session_file_incomplete", { cause: error });
    throw error;
  });
  try {
    const metadata = await descriptor.stat();
    if (!metadata.isFile() || !metadata.size) throw new Error("agent_session_file_incomplete");
    // NOFOLLOW protects only the last component; check where the opened file actually lives.
    if ((await readlink(`/proc/self/fd/${descriptor.fd}`)) !== path.resolve(file)) throw new Error("agent_session_file_incomplete");
    return { descriptor, metadata };
  } catch (error) {
    try {
      await descriptor.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "agent_session_file_close_failed");
    }
    throw error;
  }
}

export async function flushSessionEntries(file: string): Promise<void> {
  const { descriptor } = await openRegularSessionFile(file);
  try {
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

export async function assertSessionFileComplete(file: string): Promise<void> {
  const { descriptor, metadata: current } = await openRegularSessionFile(file);
  try {
    const cached = validatedSessions.get(file);
    const unchanged = cached && cached.dev === current.dev && cached.ino === current.ino && cached.size === current.size && cached.mtimeMs === current.mtimeMs;
    if (unchanged) return;
    // Only reuse a validated prefix when its samples still match on this same opened file.
    const growing = cached && cached.dev === current.dev && cached.ino === current.ino && current.size > cached.size;
    const prefix = growing ? await sampleBytes(descriptor, cached.size) : undefined;
    const incremental = prefix && prefix.head === cached!.head && prefix.tail === cached!.tail;
    const start = incremental ? cached!.size : 0;
    const tail = Buffer.alloc(1);
    await descriptor.read(tail, 0, 1, current.size - 1);
    if (tail[0] !== 0x0a) throw new Error("agent_session_file_incomplete");
    // A larger file on the same inode could still have been rewritten: the header must remain this session's.
    if (incremental && !(await headerMatches(descriptor, cached!.sessionId))) throw new Error("agent_session_file_incomplete");
    let first = start === 0;
    let sessionId = cached?.sessionId ?? "";
    for await (const raw of descriptor.readLines({ encoding: "utf8", autoClose: false, start })) {
      // Pi trims a leading UTF-8 BOM; accept the same files it accepts.
      const line = first ? raw.replace(/^\uFEFF/, "") : raw;
      if (!line.trim()) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        throw new Error("agent_session_file_incomplete");
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("agent_session_file_incomplete");
      if (first) {
        const header = record as { type?: unknown; id?: unknown };
        if (header.type !== "session" || typeof header.id !== "string") throw new Error("agent_session_file_incomplete");
        sessionId = header.id;
      }
      first = false;
    }
    if (first) throw new Error("agent_session_file_incomplete");
    // A rewritten file must not swap in another session's transcript under the same binding.
    if (cached && cached.dev === current.dev && cached.ino === current.ino && sessionId !== cached.sessionId) throw new Error("agent_session_file_incomplete");
    const sample = await sampleBytes(descriptor, current.size);
    // Failed validation must retain the last known session identity, including on subsequent retries.
    validatedSessions.delete(file);
    validatedSessions.set(file, { dev: current.dev, ino: current.ino, size: current.size, mtimeMs: current.mtimeMs, sessionId, ...sample });
    if (validatedSessions.size > validatedSessionsLimit) {
      const oldest = validatedSessions.keys().next().value;
      if (oldest !== undefined) validatedSessions.delete(oldest);
    }
  } finally {
    await descriptor.close();
  }
}

const applicationExtensionPaths = new Set(["<inline:issue-pilot-codemode>", "<inline:issue-pilot-mcp>", "<inline:issue-pilot-input>"]);
const protectedToolNames = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "codemode", "service_query", "workspace", "output"];

/** Operator extensions may add tools but never take application tool names, MCP names or each other's names. */
function assertExtensionToolNames(extensions: ReadonlyArray<{ path: string; tools: ReadonlyMap<string, { definition: { name: string } }> }>): void {
  const reserved = new Set(protectedToolNames);
  for (const extension of extensions) {
    if (applicationExtensionPaths.has(extension.path)) continue;
    for (const { definition } of extension.tools.values()) {
      if (reserved.has(definition.name) || definition.name.startsWith("mcp__") || mcpResourceTools.includes(definition.name)) throw new Error("agent_extension_tool_conflict");
      reserved.add(definition.name);
    }
  }
}

type JsonMessageUpdateEvent = Extract<JsonAgentSessionEvent, { type: "message_update" }>;

type WatchdogTimeout = "model_response_idle_timeout" | "model_compaction_timeout";

export class AgentResponseWatchdog {
  private phase: "stopped" | "response" | "compaction" = "stopped";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly activeTools = new Set<string>();
  private readonly idleMs: () => number;
  private readonly onTimeout: (code: WatchdogTimeout) => void;
  private readonly compactionMs: number | undefined;

  /** A function is read on every arm so a changed application parameter reaches existing sessions. */
  constructor(idleMs: number | (() => number), onTimeout: (code: WatchdogTimeout) => void, compactionMs?: number) {
    if (typeof idleMs === "number" && (!Number.isSafeInteger(idleMs) || idleMs <= 0)) throw new Error("invalid_model_response_idle_timeout");
    if (compactionMs !== undefined && (!Number.isSafeInteger(compactionMs) || compactionMs <= 0)) throw new Error("invalid_model_compaction_timeout");
    this.compactionMs = compactionMs;
    this.idleMs = typeof idleMs === "number" ? () => idleMs : idleMs;
    this.onTimeout = onTimeout;
  }

  start(): void {
    this.phase = "response";
    this.armResponse();
  }

  observe(event: JsonAgentSessionEvent): void {
    if (this.phase === "stopped") return;
    if (event.type === "tool_execution_start") this.activeTools.add(event.toolCallId);
    else if (event.type === "tool_execution_end") this.activeTools.delete(event.toolCallId);

    if (this.phase === "compaction") {
      // Summary retries (including split-turn summaries) share one deadline, not a fresh idle window.
      if (event.type === "compaction_end") {
        this.phase = "response";
        this.armResponse();
      }
      return;
    }
    if (event.type === "compaction_start") {
      this.phase = "compaction";
      this.arm(this.compactionMs ?? applicationParameters().modelCompactionTimeoutMs, "model_compaction_timeout");
    } else if (
      event.type === "agent_start" ||
      // A turn that continues after a final answer (pulled input) starts no agent_start before its request.
      event.type === "turn_start" ||
      event.type === "message_update" ||
      (event.type === "message_start" && event.message.role === "assistant") ||
      event.type === "tool_execution_end"
    ) {
      this.armResponse();
    } else if ((event.type === "message_end" && event.message.role === "assistant") || event.type === "tool_execution_start") this.clear();
    else if (event.type === "agent_end" || event.type === "agent_settled") {
      // Pi may compact after agent_end, still inside the same managed prompt.
      this.activeTools.clear();
      this.clear();
    }
  }

  stop(): void {
    this.phase = "stopped";
    this.activeTools.clear();
    this.clear();
  }

  private armResponse(): void {
    if (this.activeTools.size) this.clear();
    else this.arm(this.idleMs(), "model_response_idle_timeout");
  }

  private arm(ms: number, code: WatchdogTimeout): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.stop();
      this.onTimeout(code);
    }, ms);
    this.timer.unref?.();
  }

  private clear(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

function toWireEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
  if (event.type !== "message_update") return event as JsonAgentSessionEvent;
  if (event.message.role !== "assistant") throw new Error("invalid_assistant_update_event");
  const assistantMessageEvent = { ...event.assistantMessageEvent };
  delete (assistantMessageEvent as { partial?: unknown }).partial;
  return {
    type: "message_update",
    usage: event.message.usage,
    assistantMessageEvent: assistantMessageEvent as JsonMessageUpdateEvent["assistantMessageEvent"],
  };
}

export function gitIdentityEnvironment(identity?: GitCommitIdentity): Record<string, string> {
  if (!identity) return {};
  const name = identity.name.trim();
  const email = identity.email.trim();
  if (!name || !email || name.includes("\0") || email.includes("\0")) throw new Error("invalid_git_commit_identity");
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
}

function sessionTools(
  options: StartPiSessionOptions,
  settings: SettingsManager,
  model: AgentSession["model"],
  dms: Pick<DmsQueryRound, "query">,
  nativeTools: NativeToolSession,
): ToolDefinition<any, any, any>[] {
  const { context, deploymentConfig, workspaceRoot, workFiles, serviceScopes } = options;
  const identityEnvironment = gitIdentityEnvironment(options.gitIdentity);
  const tools = createCapabilityTools(context, deploymentConfig, { workFiles, serviceScopes, dms });
  tools.unshift(
    ...issueNativeTools(
      {
        writeRoot: workspaceRoot,
        ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
        get readRoots() {
          return options.readRoots ?? [];
        },
        agentDirectory: options.agentDirectory ?? getAgentDir(),
        networkDomains: options.runtime?.networkAllowedDomains ?? [],
      },
      () => ({
        AI_AGENT: "pi",
        PI_CODING_AGENT: "true",
        GIT_OPTIONAL_LOCKS: "0",
        ISSUE_PILOT_IMAGE_AUTO_RESIZE: String(settings.getImageAutoResize()),
        PI_MODEL_IMAGE_RESIZE: JSON.stringify(model?.inputLimits?.images?.resize ?? null),
        PI_MODEL_INPUT: JSON.stringify(model?.input ?? ["text", "image"]),
        PI_SESSION_ID: options.manager.getSessionId(),
        PI_SESSION_FILE: options.manager.getSessionFile() ?? "",
        PI_PROVIDER: context.model.provider,
        PI_MODEL: context.model.modelId,
        PI_REASONING_LEVEL: context.model.thinkingLevel,
        ...(settings.getShellPath() ? { ISSUE_PILOT_SHELL_PATH: settings.getShellPath()! } : {}),
        ...(settings.getShellCommandPrefix() ? { ISSUE_PILOT_SHELL_PREFIX: settings.getShellCommandPrefix()! } : {}),
        ...identityEnvironment,
      }),
      nativeTools,
    ),
  );
  return tools;
}

/**
 * Pi records the model and thinking level only when it creates a session. A resumed session would keep
 * describing its previous selection after a configuration change, so record the one this round uses.
 */
function recordResumedSelection(manager: SessionManager, model: NonNullable<AgentSession["model"]>, thinkingLevel: AgentSessionContext["model"]["thinkingLevel"]): void {
  let recordedModel: { provider: string; modelId: string } | undefined;
  let recordedThinking: string | undefined;
  for (const entry of manager.getBranch()) {
    if (entry.type === "model_change") recordedModel = { provider: entry.provider, modelId: entry.modelId };
    else if (entry.type === "message" && entry.message.role === "assistant") recordedModel = { provider: entry.message.provider, modelId: entry.message.model };
    else if (entry.type === "thinking_level_change") recordedThinking = entry.thinkingLevel;
  }
  if (recordedModel?.provider !== model.provider || recordedModel.modelId !== model.id) manager.appendModelChange(model.provider, model.id);
  if (recordedThinking !== thinkingLevel) manager.appendThinkingLevelChange(thinkingLevel);
}

function assertSessionState(session: AgentSession, context: AgentSessionContext, expectedSessionId: string, expectedTools: string[]) {
  const model = session.model;
  if (session.sessionId !== expectedSessionId) throw new Error("pi_session_id_mismatch");
  if (!model || model.provider !== context.model.provider || model.id !== context.model.modelId) throw new Error("pi_session_model_mismatch");
  if (session.thinkingLevel !== context.model.thinkingLevel) throw new Error("pi_session_thinking_level_mismatch");
  const active = [...session.getActiveToolNames()].sort();
  const expected = [...expectedTools].sort();
  if (active.length !== expected.length || active.some((name, index) => name !== expected[index])) throw new Error("pi_session_tools_mismatch");
}

async function abortAndDispose(session: AgentSession): Promise<void> {
  const failures: unknown[] = [];
  try {
    if (!session.isIdle) await session.abort();
  } catch (error) {
    failures.push(error);
  }
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } catch (error) {
    failures.push(error);
  }
  try {
    session.dispose();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "pi_session_stop_failed");
}

/** Creates a private model runtime bound to one provider key; the session owns and closes it. */
export type KeyedModelRuntimeFactory = (provider: string, apiKey: string, agentDirectory: string) => PiModelRuntime;

export class PiSessionRuntime {
  readonly #createKeyedRuntime: KeyedModelRuntimeFactory;

  /** Tests inject a fake factory; the key still selects every runtime, so there is no unkeyed path. */
  constructor(createKeyedRuntime: KeyedModelRuntimeFactory = (provider, apiKey, agentDirectory) => createPiModelRuntime(agentDirectory, { provider, apiKey })) {
    this.#createKeyedRuntime = createKeyedRuntime;
  }

  async start(options: StartPiSessionOptions): Promise<ManagedPiSession> {
    if (!options.modelApiKey) throw new Error("model_api_key_not_configured");
    const commands: PreparedIssueCommand[] = [];
    const keyed = this.#createKeyedRuntime(options.context.model.provider, options.modelApiKey, options.agentDirectory ?? getAgentDir());
    const cleanup = async () => {
      const failures: unknown[] = [];
      for (const command of commands)
        try {
          await command.cleanup();
        } catch (error) {
          failures.push(error);
        }
      try {
        await keyed.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) throw new AggregateError(failures, "pi_runtime_cleanup_failed");
    };
    try {
      return await this.startWithRuntime(options, keyed, commands, cleanup);
    } catch (error) {
      try {
        await cleanup();
      } catch (failure) {
        throw new AggregateError([error, failure], "pi_runtime_start_cleanup_failed");
      }
      throw error;
    }
  }

  private async startWithRuntime(options: StartPiSessionOptions, runtime: PiModelRuntime, commands: PreparedIssueCommand[], closeRuntime: () => Promise<void>): Promise<ManagedPiSession> {
    const { context, workspaceRoot, runtime: configuration = {} } = options;
    await assertIssueHardlinks(workspaceRoot);
    const modelRuntime = await runtime.load(options.signal);
    await modelRuntime.refresh({ providers: [context.model.provider], allowNetwork: false });
    const model = modelRuntime.getModel(context.model.provider, context.model.modelId);
    // The code reaches the Issue as its failure reason; the model stays in the logged cause.
    if (!model) throw new Error("configured_model_not_found", { cause: new Error(`${context.model.provider}/${context.model.modelId}`) });
    if (!modelRuntime.getAvailableSnapshot().some((candidate) => candidate.provider === model.provider && candidate.id === model.id)) {
      throw new Error("configured_model_unavailable", { cause: new Error(`${model.provider}/${model.id}`) });
    }

    const agentDirectory = options.agentDirectory ?? getAgentDir();
    const globalSettings = SettingsManager.create(agentDirectory, agentDirectory, { projectTrusted: false }).getSettings();
    const settingsManager = SettingsManager.inMemory(
      {
        // Keep idle cache requests opt-in; Pi 1.5.1 enables them by default.
        cacheWarming: "streaming",
        ...globalSettings,
        ...configuration.settings,
        codemode: { ...globalSettings.codemode, ...configuration.settings?.codemode, mode: context.codemode === "only" ? "only" : "on" },
      },
      { projectTrusted: false },
    );
    // Refuse packages that currently need an install before starting the SDK loader. Operator package
    // maintenance must not race the loader; offline Pi skips missing packages without an install.
    if (settingsManager.getPackages().length) {
      await new DefaultPackageManager({ cwd: agentDirectory, agentDir: agentDirectory, settingsManager }).resolve(async () => {
        throw new Error("agent_package_source_missing");
      });
    }
    const mcpConfigurations: McpConfiguration[] = [];
    for (const configuration of options.mcpConfigurations ?? []) {
      if (!configuration.enabled || configuration.transport !== "stdio" || !configuration.stdio) {
        mcpConfigurations.push(configuration);
        continue;
      }
      assertIssueLaunchEnvironment(configuration.stdio.env ?? {});
      const cwd = path.resolve(workspaceRoot, configuration.stdio.cwd ?? ".");
      const prepared = await prepareIssueCommand(
        {
          writeRoot: workspaceRoot,
          ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
          readRoots: options.readRoots ?? [],
          agentDirectory,
          networkDomains: options.runtime?.networkAllowedDomains ?? [],
        },
        [configuration.stdio.command, ...configuration.stdio.args],
        cwd,
      );
      commands.push(prepared);
      mcpConfigurations.push({
        ...configuration,
        stdio: {
          ...configuration.stdio,
          command: prepared.argv[0]!,
          args: prepared.argv.slice(1),
          cwd,
          env: { ...configuration.stdio.env, NPM_CONFIG_CACHE: path.join(workspaceRoot, ".npm-cache"), TMPDIR: workspaceRoot },
        },
      });
    }
    let activeSession: AgentSession | undefined;
    let rejectPrompt: ((error: Error) => void) | undefined;
    /** Whether the running prompt still takes input: false once it ends, aborts or its session stops. */
    let acceptingInput = false;
    const { pullInput } = options;
    // Inline extensions run after Operator extensions, so these entries follow every other boundary entry.
    const pullBoundaryInput = async (event: BoundaryState, extension: ExtensionContext): Promise<BoundaryResult | undefined> => {
      // Only a completed boundary of a live prompt takes input; aborted or failed turns leave it queued.
      if (!pullInput || !acceptingInput || extension.signal?.aborted || event.outcome !== "completed") return undefined;
      let inputs: PulledInput[];
      try {
        inputs = await pullInput();
      } catch (cause) {
        // Pi only logs handler errors and keeps running; fail the round through its normal failure path instead.
        rejectPrompt?.(new Error("agent_input_pull_failed", { cause }));
        void activeSession?.abort().catch(() => undefined);
        return undefined;
      }
      if (!inputs.length) return undefined;
      // Pi replaces the boundary's entries with a handler's result, so keep the entries earlier handlers added.
      return {
        entries: [
          ...event.entries,
          ...inputs.map(({ entryId, text }) => ({
            type: "custom_message" as const,
            customType: "issue-pilot-input",
            content: [{ type: "text" as const, text }],
            display: false,
            details: { entryId },
          })),
        ],
        continue: true,
      };
    };
    const resourceLoader = new DefaultResourceLoader({
      cwd: agentDirectory,
      agentDir: agentDirectory,
      settingsManager,
      extensionFactories: [
        ...(context.codemode === "off" ? [] : [{ name: "issue-pilot-codemode", factory: createIssueCodemodeExtension(workspaceRoot, xhgjCodemodeRegistry(modelRuntime, model.provider)) }]),
        { name: "issue-pilot-mcp", factory: createIssueMcpExtension(mcpConfigurations, context.codemode, workspaceRoot) },
        ...(pullInput
          ? [
              {
                name: "issue-pilot-input",
                factory: (pi: ExtensionAPI) => {
                  pi.on("turn_end", pullBoundaryInput);
                  pi.on("agent_before_settle", pullBoundaryInput);
                },
              },
            ]
          : []),
      ],
      noThemes: true,
      appendSystemPromptOverride: (base) => [...base, options.systemPrompt],
    });
    await resourceLoader.reload();
    const extensions = resourceLoader.getExtensions();
    if (extensions.errors.length) throw new Error("agent_extension_load_failed");
    preserveTeamXhgj(modelRuntime, model.provider, extensions);
    if (resourceLoader.getSkills().diagnostics.some((diagnostic) => diagnostic.type === "error")) throw new Error("agent_skill_load_failed");
    if (resourceLoader.getPrompts().diagnostics.some((diagnostic) => diagnostic.type === "error")) throw new Error("agent_prompt_load_failed");
    const extensionTools = extensions.extensions
      .filter((extension) => extension.path !== "<inline:issue-pilot-codemode>")
      .flatMap((extension) => [...extension.tools.values()].map((tool) => tool.definition));
    assertExtensionToolNames(extensions.extensions);

    const nativeTools = options.nativeTools ?? new NativeToolSession(workspaceRoot);
    let dmsRound: DmsQueryRound | undefined;
    const dms: Pick<DmsQueryRound, "query"> = {
      query: (...args) => {
        if (!dmsRound) throw new Error("dms_round_not_running");
        return dmsRound.query(...args);
      },
    };
    try {
      const requiredTools = [...sessionToolAllowlist(context), ...(options.workspaceTool ? [options.workspaceTool.name] : [])];
      const expectedTools = [
        ...requiredTools,
        ...extensionTools.filter((tool) => tool.defaultActive !== false && (!tool.exposure || tool.exposure === "direct" || tool.exposure === "model-only")).map((tool) => tool.name),
      ];
      const allowedTools = [...requiredTools, ...extensionTools.filter((tool) => tool.exposure !== "hidden").map((tool) => tool.name), "mcp__*", ...mcpResourceTools];
      const { session } = await createAgentSession({
        cwd: workspaceRoot,
        agentDir: agentDirectory,
        modelRuntime,
        model,
        thinkingLevel: context.model.thinkingLevel,
        tools: allowedTools,
        customTools: [...sessionTools(options, settingsManager, model, dms, nativeTools), ...(options.workspaceTool ? [options.workspaceTool] : [])],
        sessionManager: options.manager,
        settingsManager,
        resourceLoader,
      });
      activeSession = session;
      recordResumedSelection(options.manager, model, context.model.thinkingLevel);
      session.setActiveToolsByName(expectedTools);
      assertSessionState(session, context, options.manager.getSessionId(), expectedTools);
      await session.bindExtensions({});
      // Extensions may register tools while binding (for example in session_start); recheck protected names.
      assertExtensionToolNames(resourceLoader.getExtensions().extensions);
      let modelResponseFailed = false;
      const watchdog = new AgentResponseWatchdog(
        options.modelResponseIdleMs ?? (() => applicationParameters().modelResponseIdleMs),
        (code) => {
          rejectPrompt?.(new Error(code));
          void session.abort().catch(() => undefined);
        },
        options.modelCompactionTimeoutMs,
      );
      const unsubscribe = session.subscribe((event) => {
        const wireEvent = toWireEvent(event);
        if (wireEvent.type === "message_end" && wireEvent.message.role === "assistant") modelResponseFailed = wireEvent.message.stopReason === "error";
        else if (wireEvent.type === "agent_settled" && wireEvent.aborted) modelResponseFailed = false;
        watchdog.observe(wireEvent);
        if (wireEvent.type === "tool_execution_end" && wireEvent.parentToolCallId) {
          let saved;
          try {
            saved = persistNestedQuery(options.manager, wireEvent);
          } catch (cause) {
            const failure = new Error("agent_query_result_persist_failed", { cause });
            rejectPrompt?.(failure);
            void session.abort().catch(() => undefined);
            throw failure;
          }
          if (saved) options.onEvent(saved);
        } else if (wireEvent.type === "turn_end") {
          for (const saved of completedQueries(options.manager, wireEvent)) options.onEvent(saved);
        }
        options.onEvent(wireEvent);
      });
      let stop: Promise<void> | undefined,
        stopped = false;
      return {
        session,
        scopeChanged: false,
        get streaming() {
          return session.isStreaming;
        },
        prompt: async (message, images = [], command, signal) => {
          signal?.throwIfAborted();
          if (stop) throw new Error("pi_session_stopped");
          nativeTools.begin();
          modelResponseFailed = false;
          const abort = () => {
            acceptingInput = false;
            watchdog.stop();
            void session.abort().catch((error: unknown) => rejectPrompt?.(error instanceof Error ? error : new Error("agent_abort_failed")));
          };
          const queries = new DmsQueryRound();
          let failure: unknown;
          try {
            if (command) await session.sendCustomMessage({ customType: "issue-context", content: message, display: false }, { triggerTurn: false });
            signal?.throwIfAborted();
            if (stop) throw new Error("pi_session_stopped");
            const promptFailure = new Promise<never>((_resolve, reject) => {
              rejectPrompt = reject;
            });
            acceptingInput = true;
            signal?.addEventListener("abort", abort, { once: true });
            watchdog.start();
            dmsRound = queries;
            await Promise.race([session.prompt(command ?? message, images.length ? { images } : undefined), promptFailure]);
            // Pi resolves after its retry policy settles, including terminal model errors.
            if (modelResponseFailed) throw new Error("model_response_failed");
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            signal?.removeEventListener("abort", abort);
            acceptingInput = false;
            rejectPrompt = undefined;
            watchdog.stop();
            dmsRound = undefined;
            const results = await Promise.allSettled([nativeTools.close(), queries.close()]);
            const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
            if (errors.length) {
              if (failure !== undefined) errors.unshift(failure);
              // oxlint-disable-next-line no-unsafe-finally -- cancellation must not conceal incomplete sandbox cleanup.
              if (results[0].status === "rejected") throw new SandboxCleanupFailure(errors, "issue_tool_cleanup_failed");
              // oxlint-disable-next-line no-unsafe-finally -- retain both the prompt and cleanup failures.
              throw new Error("dms_mcp_connection_cleanup_failed", { cause: new AggregateError(errors) });
            }
          }
        },
        stop: () =>
          stopped
            ? Promise.resolve()
            : (stop ??= (async () => {
                const failures: unknown[] = [];
                // A stopping session takes no further input; what stays queued goes to a later round.
                acceptingInput = false;
                try {
                  try {
                    watchdog.stop();
                    unsubscribe();
                    await abortAndDispose(session);
                  } catch (error) {
                    failures.push(error);
                  }
                  try {
                    await nativeTools.close();
                  } catch (error) {
                    failures.push(error);
                  }
                  try {
                    await closeRuntime();
                  } catch (error) {
                    failures.push(error);
                  }
                  if (failures.length === 1) throw failures[0];
                  if (failures.length) throw new AggregateError(failures, "pi_runtime_stop_failed");
                } finally {
                  stopped = true;
                }
              })()),
      };
    } catch (error) {
      if (activeSession) {
        try {
          await abortAndDispose(activeSession);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "pi_session_start_cleanup_failed");
        }
      }
      throw error;
    }
  }
}
