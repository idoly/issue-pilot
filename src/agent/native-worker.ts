import { PassThrough } from "node:stream";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { executeLocalCommand } from "../process.ts";
import { prepareIssueCommand, SandboxCleanupFailure, type IssueFilesystemPolicy, type PreparedIssueCommand } from "./issue-sandbox.ts";

type Result = AgentToolResult<unknown>;
type Update = ((value: Result) => void) | undefined;

/** A single SRT command. The Issue queue owns serialization: never pipeline, reconnect or replay. */
export class NativeWorker {
  private readonly input = new PassThrough();
  private readonly termination = new AbortController();
  private readonly closed: Promise<void>;
  private failure: unknown;
  private cleanupFailure: SandboxCleanupFailure | undefined;
  private pending: (PromiseWithResolvers<Result> & { update: Update }) | undefined;
  private id = 0;
  private buffer = "";
  private readonly single: boolean;
  readonly key: string;

  static async start(policy: IssueFilesystemPolicy, environment: Record<string, string>, key: string, signal: AbortSignal, singleTool?: string): Promise<NativeWorker> {
    const prepared = await prepareIssueCommand(policy, [process.execPath, path.join(import.meta.dirname, "native-tool-executor.ts"), singleTool ?? "--files", policy.writeRoot]);
    if (signal.aborted) {
      try {
        await prepared.cleanup();
      } catch (cleanup) {
        throw new SandboxCleanupFailure([signal.reason, cleanup], "issue_sandbox_prepare_cleanup_failed");
      }
      signal.throwIfAborted();
    }
    return new NativeWorker(key, prepared, policy.writeRoot, environment, !!singleTool);
  }

  private constructor(key: string, prepared: PreparedIssueCommand, cwd: string, environment: Record<string, string>, single: boolean) {
    this.single = single;
    this.key = key;
    const [command, ...args] = prepared.argv;
    this.closed = (async () => {
      try {
        const result = await executeLocalCommand(command!, args, {
          cwd,
          environment,
          input: this.input,
          signal: this.termination.signal,
          maxOutputBytes: null,
          strictStdoutUtf8: true,
          ignoreStderr: true,
          onStdout: (chunk) => this.receive(chunk),
        });
        if (this.buffer || this.pending || result.code !== 0 || !this.input.writableEnded) throw new Error("issue_native_tool_failed");
      } catch (error) {
        this.failure ??= this.termination.signal.aborted ? this.termination.signal.reason : error;
      } finally {
        this.input.destroy();
        this.pending?.reject(this.failure);
        this.pending = undefined;
        // A child can die between calls. Release its grants immediately and surface any error to its owner.
        try {
          await prepared.cleanup();
        } catch (error) {
          this.cleanupFailure = new SandboxCleanupFailure(this.failure === undefined ? [error] : [this.failure, error], "issue_tool_cleanup_failed");
        }
      }
    })();
  }

  private receive(chunk: string): void {
    if (!this.pending) throw new Error("invalid_issue_tool_response");
    this.buffer += chunk;
    // Do not rescan a large partial image after each pipe chunk.
    if (!chunk.includes("\n")) return;
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      let packet: unknown;
      try {
        packet = JSON.parse(this.buffer.slice(0, end));
      } catch {
        throw new Error("invalid_issue_tool_response");
      }
      this.buffer = this.buffer.slice(end + 1);
      const pending = this.pending;
      if (!pending || !packet || typeof packet !== "object" || !("id" in packet) || packet.id !== this.id || !("type" in packet) || !("data" in packet)) throw new Error("invalid_issue_tool_response");
      const { type, data } = packet;
      if (type !== "update" && this.buffer.length) throw new Error("invalid_issue_tool_response");
      if (type === "error" && typeof data === "string") {
        this.failure = this.termination.signal.aborted ? this.termination.signal.reason : new Error(data);
        this.pending = undefined;
        pending.reject(this.failure);
        continue;
      }
      if (!data || typeof data !== "object" || !("content" in data) || !Array.isArray(data.content)) throw new Error("invalid_issue_tool_response");
      if (type === "update") pending.update?.(data as Result);
      else if (type === "result") {
        this.pending = undefined;
        pending.resolve(data as Result);
      } else throw new Error("invalid_issue_tool_response");
    }
  }

  async execute(name: string, input: unknown, signal: AbortSignal, update: Update): Promise<Result> {
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    if (this.pending || this.input.destroyed || this.input.writableEnded) throw new Error("issue_native_tool_failed");
    const id = ++this.id;
    const request = this.single ? JSON.stringify(input) : JSON.stringify({ id, name, input }) + "\n";
    const reply = Promise.withResolvers<Result>();
    this.pending = { ...reply, update };
    const abort = () => this.termination.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (this.single) this.input.end(request);
      else this.input.write(request);
      const result = await reply.promise;
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async close(): Promise<void> {
    if (!this.input.writableEnded) this.input.end();
    const timer = setTimeout(() => this.termination.abort(new Error("issue_native_tool_shutdown_timeout")), issuePilotConfig.limits.process.terminationGraceMs);
    try {
      await this.closed;
      if (this.cleanupFailure) throw this.cleanupFailure;
      if (this.failure) throw this.failure;
    } finally {
      clearTimeout(timer);
    }
  }
}
