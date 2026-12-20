import { readIssueMessageReceipt } from "./session-reset.ts";
import { randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";

import { stableErrorReason } from "../diagnostics.ts";
import { createPersonalGitEnvironment, needsPersonalSsh, type PersonalGitEnvironment } from "../workspace/git-credentials.ts";
import { WorktreeRollbackFailure } from "../workspace/git.ts";
import { SandboxCleanupFailure } from "./issue-sandbox.ts";
import { applicationParameterBounds, applicationParameters } from "../configuration/parameters.ts";
import { issueCredentialOwner } from "../configuration/user-credentials.ts";
import { currentIssueScope } from "../workspace/issue-services.ts";
import { IssueWorkFileStore } from "../workspace/work-files.ts";
import { KeyedSerialQueue } from "../serial.ts";
import {
  cancelPendingAgentMessages,
  type AgentMessageRequest,
  appendAgentMessage,
  pendingAgentMessages,
  selectAgentMessage,
  startAgentMessage,
  startLeadingAgentMessages,
  type AgentMessageScope,
} from "./message-delivery.ts";
import type { RunEvent } from "./events.ts";
import { createPrivateSessionManager, flushSessionEntries, PiSessionRuntime, type GitCommitIdentity, type KeyedModelRuntimeFactory, type ManagedPiSession, type PulledInput } from "./pi-session.ts";
import { IssueProjectManager } from "../workspace/project.ts";
import { assertIssueRoot, pathExists } from "../workspace/state.ts";
import type { Database } from "../db/client.ts";
import { agentSessions, issueWorkspaces, issues, subjects } from "../db/schema.ts";
import { issueWorkMode, personGitIdentity, requiresDeveloperOwner, type AgentRunState } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { AgentBusyError, type AgentController, type AgentReservation } from "./contracts.ts";
import { prepareAgentRound } from "./round-preparation.ts";
import { loadRoundInputs } from "./round-inputs.ts";
import { sessionBindingVersion } from "../issues/edit-command.ts";
import { transitionIssue } from "../issues/status.ts";
import { assertBoundSessionPath, openBoundSession } from "./session-file.ts";
import { agentSystemPrompt, continuationPrompt, initialPrompt, promptWithRuntimeTime } from "./prompts.ts";

/** Operator log context for background Agent failures; never sent to clients. */
export interface AgentErrorContext {
  issueId: string;
  issueKey?: string;
}

/** Everything the engine holds for one Issue. It exists only while the Issue has activity or live resources. */
interface IssueAgent {
  /** Names the Issue in background failure logs while it has activity. */
  key?: string | undefined;
  /** Admissions and rounds in progress; any of them makes the Issue queued or running. */
  activity: number;
  /** Controllers of queued and running rounds. */
  rounds: Set<AbortController>;
  /** Signal of the round that holds an execution slot. */
  executing?: AbortSignal | undefined;
  /** An abort in progress: repeated aborts share it, and its failures fail the waiting caller. */
  abort?: { done: Promise<void>; failures: unknown[] } | undefined;
  reserved: boolean;
  /** Admitted entries whose round is still queued; a continuation must not schedule a second one. */
  scheduledMessages: Set<string>;
  /** The session queue admits one entry at a time. Boundaries can see it before sync and publication. */
  admitting?: string | undefined;
  session?: ManagedPiSession | undefined;
  /** Stops a live session that no work has used for the configured idle time. */
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  personalGit?: PersonalGitEnvironment | undefined;
  /** Only a round driven exclusively by this sender may use their SSH key for a push. */
  pushSubject?: string | undefined;
}

export class AgentEngine implements AgentController {
  private readonly issueQueue = new KeyedSerialQueue();
  /** Sends and receipt reads of one Issue, in arrival order. */
  private readonly admissionQueue = new KeyedSerialQueue();
  private readonly sessionQueue = new KeyedSerialQueue();
  private readonly idleRetirements = new Set<Promise<void>>();
  private readonly agents = new Map<string, IssueAgent>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly projectManager: IssueProjectManager;
  private readonly stateRoot: string;
  private readonly database: Database;
  private readonly publish: ((event: RunEvent) => void) | undefined;
  private readonly onError: (error: unknown, context?: AgentErrorContext) => void;
  private readonly piRuntime: PiSessionRuntime;
  private closePromise: Promise<void> | undefined;
  private closing = false;
  private activeSlots = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private maxConcurrentIssues: number;

  constructor(
    database: Database,
    stateRoot: string,
    publish?: (event: RunEvent) => void,
    onError: (error: unknown, context?: AgentErrorContext) => void = () => undefined,
    createKeyedRuntime?: KeyedModelRuntimeFactory,
    maxConcurrentIssues: number = applicationParameters().maxConcurrentIssues,
  ) {
    assertAgentConcurrency(maxConcurrentIssues);
    this.maxConcurrentIssues = maxConcurrentIssues;
    this.database = database;
    this.stateRoot = path.resolve(stateRoot);
    this.projectManager = new IssueProjectManager(this.database, this.stateRoot);
    this.publish = publish;
    this.onError = onError;
    this.piRuntime = new PiSessionRuntime(createKeyedRuntime);
  }

  private agent(issueId: string): IssueAgent {
    let agent = this.agents.get(issueId);
    if (!agent) {
      agent = { activity: 0, rounds: new Set(), reserved: false, scheduledMessages: new Set() };
      this.agents.set(issueId, agent);
    }
    return agent;
  }

  /** Drop an Issue's record once nothing refers to it; a live session left idle restarts its idle timer. */
  private release(issueId: string): void {
    const agent = this.agents.get(issueId);
    if (!agent) return;
    clearTimeout(agent.idleTimer);
    agent.idleTimer = undefined;
    if (agent.activity || agent.rounds.size || agent.abort || agent.reserved || agent.scheduledMessages.size) return;
    if (agent.session) {
      if (!this.closing) this.armIdleRetirement(issueId, agent, agent.session);
    } else if (!agent.personalGit) this.agents.delete(issueId);
  }

  /**
   * A kept session holds its stdio MCP processes, keyed model runtime and personal SSH material. Stop it after the idle
   * time; the next round reopens the session file and prepares afresh. Work that began since the timer was armed
   * decides about the session itself, and the check and detach run in one step of the session queue.
   */
  private armIdleRetirement(issueId: string, agent: IssueAgent, managed: ManagedPiSession): void {
    agent.idleTimer = setTimeout(() => {
      agent.idleTimer = undefined;
      const retirement = this.sessionQueue.run(issueId, async () => {
        const current = this.agents.get(issueId);
        if (current?.session !== managed || current.activity || current.rounds.size || current.abort || current.reserved || current.scheduledMessages.size) return;
        await this.stopSessionLocked(issueId, managed);
      });
      this.idleRetirements.add(retirement);
      void retirement.catch((error: unknown) => this.reportError(error, issueId)).finally(() => this.idleRetirements.delete(retirement));
    }, applicationParameters().sessionIdleMs);
    agent.idleTimer.unref();
  }

  enqueue(issueId: string, latestMessage?: string): void {
    this.assertOpen();
    this.assertNotReserved(issueId);
    this.schedule(issueId, () => this.run(issueId, latestMessage));
  }

  /** Raising the limit admits queued rounds now; lowering it never interrupts running rounds, it only withholds freed slots. */
  setMaxConcurrentIssues(maxConcurrentIssues: number): void {
    assertAgentConcurrency(maxConcurrentIssues);
    this.maxConcurrentIssues = maxConcurrentIssues;
    this.grantSlots();
  }

  isRunning(issueId: string): boolean {
    return Boolean(this.agents.get(issueId)?.activity);
  }

  getRunState(issueId: string): AgentRunState {
    return this.agents.get(issueId)?.executing ? "running" : this.isRunning(issueId) ? "queued" : "idle";
  }

  activityCounts(): { running: number; queued: number } {
    let running = 0;
    let queued = 0;
    // The same classification as getRunState, counted over every Issue the engine holds.
    for (const agent of this.agents.values()) {
      if (agent.executing) running++;
      else if (agent.activity) queued++;
    }
    return { running, queued };
  }

  async runExclusive<T>(issueIds: string[], operation: (reservation: AgentReservation) => Promise<T>): Promise<T> {
    this.assertOpen();
    const reserved = [...new Set(issueIds)].sort();
    const reservedSet = new Set(reserved);
    if (reserved.some((issueId) => this.isRunning(issueId) || this.admissionQueue.has(issueId) || this.agents.get(issueId)?.reserved || this.agents.get(issueId)?.abort)) throw new AgentBusyError();
    for (const issueId of reserved) this.agent(issueId).reserved = true;
    let active = true;
    const assertReserved = (issueId: string) => {
      if (!active || !reservedSet.has(issueId)) throw new Error("issue_not_reserved");
    };
    try {
      return await operation({
        enqueue: (issueId, message) => {
          assertReserved(issueId);
          this.schedule(issueId, () => this.run(issueId, message));
        },
        closeSession: async (issueId) => {
          assertReserved(issueId);
          await this.stopSession(issueId);
        },
      });
    } finally {
      active = false;
      for (const issueId of reserved) {
        this.agent(issueId).reserved = false;
        this.release(issueId);
      }
      this.notifyIdle();
    }
  }

  async send(
    issueId: string,
    message: string,
    gitIdentity?: GitCommitIdentity,
    images: ImageContent[] = [],
    authorize?: () => Promise<unknown>,
    request?: AgentMessageRequest,
    expectedSessionVersion?: string,
  ): Promise<void> {
    this.assertOpen();
    this.assertNotReserved(issueId);
    this.beginActivity(issueId);
    try {
      await this.admissionQueue.run(issueId, async () => {
        const [issue] = await this.database
          .select({ key: issues.key, status: issues.status, serviceId: issues.serviceId, environmentId: issues.environmentId })
          .from(issues)
          .where(eq(issues.id, issueId))
          .limit(1);
        if (!issue) throw new Error("issue_not_found");
        this.agent(issueId).key = issue.key;
        await authorize?.();
        if (request) {
          const receipt = await this.findMessageReceipt({ id: issueId, key: issue.key }, request, true);
          if (receipt) {
            await authorize?.();
            if (receipt.message !== message || JSON.stringify(receipt.images) !== JSON.stringify(images)) throw new DomainError("agent_message_id_conflict", "conflict");
            return;
          }
        }
        if (issue.status === "resolved") throw new DomainError("resolved_issue_cannot_run_agent", "conflict");
        const messageIssue = { id: issueId, key: issue.key, serviceId: issue.serviceId, environmentId: issue.environmentId };
        // The sender may own no Issues, so their deactivation need not reserve this Issue.
        // Reauthorize after admission waits, before changing the session or persisting input.
        const prepareAdmission = async () => {
          await authorize?.();
          this.assertNotReserved(issueId);
          this.assertSessionVersion(issueId, expectedSessionVersion);
        };
        // Every input waits in the durable queue. A running round may take it at a turn boundary (pullInput); its own
        // round then finds it started and does nothing. Otherwise that round delivers it, reusing a live session only
        // while that session still matches the round inputs, which is checked when the round runs.
        await this.scheduleUserMessage(messageIssue, message, images, gitIdentity, prepareAdmission, request);
      });
    } finally {
      this.endActivity(issueId);
    }
  }

  private findMessageReceipt(issue: { id: string; key: string }, request: AgentMessageRequest, forAdmission = false) {
    return readIssueMessageReceipt(this.database, this.stateRoot, issue, request, this.agents.get(issue.id)?.session?.session.sessionManager, { forAdmission });
  }

  async messageReceipt(issue: { id: string; key: string }, request: AgentMessageRequest, authorize: () => Promise<unknown>) {
    this.assertOpen();
    this.assertNotReserved(issue.id);
    try {
      return await this.admissionQueue.run(issue.id, async () => {
        await authorize();
        const receipt = await this.findMessageReceipt(issue, request);
        return { state: receipt?.state ?? "unknown" };
      });
    } finally {
      this.notifyIdle();
    }
  }

  /** Cancellation bypasses the round queue, then waits for serialized cleanup before accepting new work. */
  async abort(issueId: string, authorize?: () => Promise<unknown>, expectedSessionVersion?: string): Promise<void> {
    this.assertOpen();
    await authorize?.();
    // No await between checking the binding and joining or signalling an abort. Abort drains both queues itself.
    this.assertSessionVersion(issueId, expectedSessionVersion);
    const existing = this.agents.get(issueId)?.abort;
    if (existing) return existing.done;
    this.assertNotReserved(issueId);
    const agent = this.agent(issueId);
    const failures: unknown[] = [];
    const done = this.abortIssue(issueId, failures);
    agent.abort = { done, failures };
    try {
      await done;
    } finally {
      agent.abort = undefined;
      this.release(issueId);
      this.notifyIdle();
    }
  }

  private assertSessionVersion(issueId: string, expected: string | undefined): void {
    if (expected === undefined) return;
    const binding = this.database.select().from(agentSessions).where(eq(agentSessions.issueId, issueId)).get();
    const current = binding ? sessionBindingVersion(issueId, binding.sessionFile) : "unbound";
    if (expected !== current) throw new DomainError("agent_session_changed", "conflict");
  }

  private async abortIssue(issueId: string, failures: unknown[]): Promise<void> {
    for (const round of this.agents.get(issueId)?.rounds ?? []) round.abort();
    // Admission and input pulls check the stopping flag after their waits. Drain them before cancelling durable inputs.
    await this.admissionQueue.run(issueId, async () => undefined);
    await this.sessionQueue.run(issueId, async () => undefined);
    try {
      await this.agents.get(issueId)?.session?.session.abort();
    } catch (error) {
      failures.push(error);
    }
    await this.issueQueue.run(issueId, async () => undefined);
    try {
      await this.sessionQueue.run(issueId, async () => {
        const [issue] = await this.database.select().from(issues).where(eq(issues.id, issueId)).limit(1);
        if (!issue) throw new Error("issue_not_found");
        const [binding] = await this.database.select().from(agentSessions).where(eq(agentSessions.issueId, issueId)).limit(1);
        if (binding) {
          const manager = await this.sessionManagerLocked(issue);
          for (const entryId of cancelPendingAgentMessages(manager)) this.publishDelivery(issueId, entryId, "rejected");
        }
      });
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "agent_abort_failed");
  }

  private roundSignal(issueId: string): AbortSignal | undefined {
    const signal = this.agents.get(issueId)?.executing;
    signal?.throwIfAborted();
    return signal;
  }

  async close(): Promise<void> {
    this.closePromise ??= this.closeLocked();
    return this.closePromise;
  }

  private async closeLocked(): Promise<void> {
    this.closing = true;
    for (const agent of this.agents.values()) {
      clearTimeout(agent.idleTimer);
      agent.idleTimer = undefined;
    }
    // Idle stops detach before awaiting Pi and Git cleanup, so the agents map alone cannot drain them.
    const failures: unknown[] = [];
    for (const result of await Promise.allSettled(this.idleRetirements)) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    await this.waitForIdle();
    for (const [issueId] of [...this.agents].filter(([, agent]) => agent.session || agent.personalGit)) {
      try {
        await this.stopSession(issueId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "agent_close_failed");
  }

  private assertOpen(): void {
    if (this.closing) throw new Error("agent_engine_closing");
  }

  private assertNotReserved(issueId: string): void {
    const agent = this.agents.get(issueId);
    if (agent?.reserved || agent?.abort) throw new AgentBusyError();
  }

  private publishRunState(issueId: string, previous: AgentRunState): void {
    const state = this.getRunState(issueId);
    if (state !== previous) this.publishEvent({ id: randomUUID(), issueId, createdAt: new Date().toISOString(), event: { type: "issue_run_state", state } });
  }

  private beginActivity(issueId: string): void {
    const previous = this.getRunState(issueId);
    this.agent(issueId).activity++;
    this.publishRunState(issueId, previous);
  }

  private endActivity(issueId: string, previous = this.getRunState(issueId)): void {
    // Every end follows its own begin on the same round; a missing count would mean broken accounting.
    const agent = this.agents.get(issueId);
    if (!agent?.activity) throw new Error("agent_activity_not_started");
    if (!--agent.activity) agent.key = undefined;
    this.release(issueId);
    this.publishRunState(issueId, previous);
    this.notifyIdle();
  }

  private async waitForIdle(): Promise<void> {
    if (!this.hasPendingWork()) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  private hasPendingWork(): boolean {
    return this.admissionQueue.size > 0 || [...this.agents.values()].some((agent) => agent.activity || agent.reserved || agent.abort);
  }

  private notifyIdle(): void {
    if (this.hasPendingWork()) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private async acquireSlot(signal: AbortSignal): Promise<(() => void) | undefined> {
    if (signal.aborted) return undefined;
    // A resolved waiter already owns the slot counted by grantSlots.
    if (this.activeSlots < this.maxConcurrentIssues) this.activeSlots++;
    else {
      const acquired = await new Promise<boolean>((resolve) => {
        const grant = () => {
          signal.removeEventListener("abort", cancel);
          resolve(true);
        };
        const cancel = () => {
          const index = this.slotWaiters.indexOf(grant);
          if (index >= 0) this.slotWaiters.splice(index, 1);
          resolve(false);
        };
        this.slotWaiters.push(grant);
        signal.addEventListener("abort", cancel, { once: true });
      });
      if (!acquired) return undefined;
    }
    return () => {
      this.activeSlots--;
      this.grantSlots();
    };
  }

  private grantSlots(): void {
    while (this.activeSlots < this.maxConcurrentIssues && this.slotWaiters.length) {
      this.activeSlots++;
      this.slotWaiters.shift()!();
    }
  }

  private schedule(issueId: string, operation: () => Promise<void>, entryId?: string): void {
    // Pi entry IDs are session-local. Only rounds still waiting in the Issue queue own a claim:
    // once running, this round may select an older input and need a continuation for its original ID.
    const agent = this.agent(issueId);
    if (entryId && agent.scheduledMessages.has(entryId)) return;
    if (entryId) agent.scheduledMessages.add(entryId);
    const controller = new AbortController();
    agent.rounds.add(controller);
    if (agent.abort) controller.abort();
    this.beginActivity(issueId);
    // Queued rounds and claims keep this record alive until the round below settles.
    const round = this.issueQueue.run(issueId, async () => {
      if (entryId) agent.scheduledMessages.delete(entryId);
      // A running round may have taken this input at a turn boundary; then there is nothing to deliver and no slot to take.
      if (entryId && !controller.signal.aborted && !(await this.awaitsDelivery(issueId, entryId))) {
        agent.rounds.delete(controller);
        this.endActivity(issueId);
        return;
      }
      const release = await this.acquireSlot(controller.signal);
      if (!release) {
        agent.rounds.delete(controller);
        this.endActivity(issueId);
        return;
      }
      const previous = this.getRunState(issueId);
      agent.executing = controller.signal;
      this.publishRunState(issueId, previous);
      try {
        controller.signal.throwIfAborted();
        await operation();
      } catch (error) {
        if (controller.signal.aborted && (error instanceof WorktreeRollbackFailure || error instanceof SandboxCleanupFailure)) {
          // A stop does not settle an incomplete rollback or sandbox drain. Fail the workspace and the waiting caller.
          agent.abort?.failures.push(error);
        } else if (controller.signal.aborted) {
          // Cancellation is not a successful conclusion or a failed workspace; preserve a reusable dev session.
          if (error !== controller.signal.reason) this.reportError(error, issueId);
          try {
            const managed = agent.session;
            if (managed) {
              if (managed.retireAfterRound || !this.isReusableSession(issueId, managed)) await this.stopSession(issueId, managed);
            } else if (agent.personalGit) {
              // Cancelled during preparation: release the personal SSH material now.
              await this.stopSession(issueId);
            }
            this.database.transaction((transaction) => {
              transitionIssue(transaction, issueId, { from: ["open", "in_progress", "pending"], to: "open" });
              transaction.update(issueWorkspaces).set({ status: "ready", releasedAt: null, lastError: null, updatedAt: new Date() }).where(eq(issueWorkspaces.issueId, issueId)).run();
            });
            this.publishStatus(issueId, "cancelled");
          } catch (stateError) {
            agent.abort?.failures.push(stateError);
            this.reportError(stateError, issueId);
          }
          return;
        }
        const cleanupFailures: unknown[] = [];
        try {
          await this.stopSession(issueId);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        try {
          const lastError = stableErrorReason(error, "agent_run_failed");
          const failed = this.database.transaction((transaction) => {
            const failedIssue = transitionIssue(transaction, issueId, { from: ["open", "in_progress", "pending"], to: "open" });
            if (!failedIssue) return false;
            const [failedWorkspace] = transaction
              .update(issueWorkspaces)
              .set({
                status: "failed",
                releasedAt: null,
                lastError,
                updatedAt: new Date(),
              })
              .where(eq(issueWorkspaces.issueId, issueId))
              .returning({ issueId: issueWorkspaces.issueId })
              .all();
            if (!failedWorkspace) throw new Error("issue_workspace_missing");
            return true;
          });
          if (failed) this.publishStatus(issueId, "error", lastError);
        } catch (reportingError) {
          cleanupFailures.push(reportingError);
        }
        this.reportError(cleanupFailures.length ? new AggregateError([error, ...cleanupFailures], "agent_failure_cleanup_failed") : error, issueId);
      } finally {
        // Keep execution and failure cleanup in the same per-Issue serialized round.
        agent.pushSubject = undefined;
        agent.executing = undefined;
        agent.rounds.delete(controller);
        this.endActivity(issueId, "running");
        release();
      }
    });
    void round.catch((error: unknown) => this.reportError(error, issueId));
  }

  /** Keep only the durable ID in the execution queue, never the request closure, text or image payloads. */
  private scheduleEntry(issueId: string, entryId: string, gitIdentity?: GitCommitIdentity): void {
    this.schedule(issueId, () => this.run(issueId, { entryId, gitIdentity }), entryId);
  }

  private async run(issueId: string, input?: string | { entryId: string; gitIdentity: GitCommitIdentity | undefined }): Promise<void> {
    const [issue] = await this.database.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    if (!issue) throw new Error("issue_not_found");
    this.agent(issueId).key = issue.key;
    if (issue.status === "resolved") throw new DomainError("resolved_issue_cannot_run_agent", "conflict");
    const queued = typeof input === "object" ? input : undefined;
    let currentMessage = typeof input === "string" ? input.trim() || undefined : undefined;
    let images: ImageContent[] = [];
    let messageEntryId: string | undefined;
    if (typeof input !== "string") {
      const selected = await this.sessionQueue.run(issueId, async () => {
        const manager = await this.sessionManagerLocked(issue);
        return selectAgentMessage(manager, issue, queued?.entryId);
      });
      if (queued && !selected) return;
      if (selected) {
        // Only development sessions survive a round. Their Git identity is fixed at preparation,
        // and the owner's role and attribution are part of the reuse key.
        const managed = this.agents.get(issueId)?.session;
        if (queued && managed && this.isReusableSession(issueId, managed)) {
          this.roundSignal(issueId);
          await this.markRunning(issueId);
          await this.startQueuedMessage(issue, managed, selected.id);
          const { message, images } = selected;
          return this.promptRound(issueId, managed, promptWithRuntimeTime(message), images, message.startsWith("/") ? message : undefined);
        }
        messageEntryId = selected.id;
        currentMessage = selected.message;
        images = selected.images;
      }
    }
    const [preparingWorkspace] = await this.database
      .update(issueWorkspaces)
      .set({ status: "preparing", runtimeReady: false, releasedAt: null, lastError: null, updatedAt: new Date() })
      .where(eq(issueWorkspaces.issueId, issue.id))
      .returning({ issueId: issueWorkspaces.issueId });
    if (!preparingWorkspace) throw new Error("issue_workspace_missing");

    await this.stopSession(issue.id);
    // One snapshot of what this round reads from SQLite. Its key is stored on the session started below; a later round
    // reuses that session only while the same inputs still produce it.
    const inputs = loadRoundInputs(this.database, issue.id);
    const { service, owner, model } = inputs;
    const environmentKind = service.environmentKind;
    if (requiresDeveloperOwner(environmentKind) && owner.user.role !== "developer") throw new Error("issue_developer_owner_required");
    if (!model.apiKey) throw new Error("model_api_key_not_configured");
    const agent = this.agent(issue.id);
    // The session owns the temporary key, not the whole service catalog. A later include may be
    // the first operation that actually needs SSH. Never silently rotate its identity mid-session.
    const assertGitOwner = () => {
      const current = issueCredentialOwner(this.database, currentIssueScope(this.database, issue));
      if (current.user.subject !== owner.user.subject || current.user.role !== "developer" || current.credentials?.revision !== owner.credentials?.revision) throw new Error("issue_scope_changed");
    };

    // A round can recover an earlier pending entry. Never lend it a later sender's attribution.
    const sender = queued?.entryId === messageEntryId ? queued?.gitIdentity : undefined;
    const gitIdentity = owner.user.role === "developer" ? personGitIdentity(owner.user) : (sender ?? this.gitIdentity(issue.reporterSubject));
    const prepared = await prepareAgentRound({
      database: this.database,
      stateRoot: this.stateRoot,
      projectManager: this.projectManager,
      inputs,
      gitIdentity,
      async personalGit(urls) {
        if (owner.user.role !== "developer" || !needsPersonalSsh(urls)) return undefined;
        assertGitOwner();
        agent.personalGit ??= await createPersonalGitEnvironment(owner.credentials, urls);
        assertGitOwner();
        return agent.personalGit;
      },
      authorizePush() {
        if (!agent.executing || agent.executing.aborted || agent.pushSubject !== owner.user.subject) throw new Error("workspace_git_push_owner_required");
        assertGitOwner();
      },
      signal: () => this.roundSignal(issue.id),
      onScopeChanged: () => {
        const current = this.agents.get(issue.id)?.session;
        if (current) current.scopeChanged = true;
      },
    });
    const { workDirectory, agentConfiguration, context, deploymentConfig, serviceScopes, mcpConfigurations, workspaceTool, sharedRepositories } = prepared;
    const { managed, hadMessages } = await this.sessionQueue.run(issue.id, async () => {
      // Reopen after preparation: admissions made meanwhile appended to the file through another manager.
      const manager = await this.sessionManagerLocked(issue);
      this.roundSignal(issue.id);
      const hadMessages = manager.buildSessionContext().messages.length > 0;
      // Pulls name the session they belong to; it exists once start returns, before any prompt can pull.
      let owner: ManagedPiSession | undefined;
      const managed = await this.piRuntime.start({
        runtime: agentConfiguration.runtime,
        stateRoot: this.stateRoot,
        workspaceRoot: workDirectory,
        context,
        deploymentConfig,
        serviceScopes,
        workspaceTool,
        nativeTools: prepared.nativeTools,
        // Service MCP connections in scope, then the credential owner's personal connections.
        mcpConfigurations,
        manager,
        get readRoots() {
          return prepared.readRoots();
        },
        gitIdentity,
        modelApiKey: model.apiKey,
        workFiles: new IssueWorkFileStore(this.stateRoot, issue.key),
        systemPrompt: agentSystemPrompt(context, {
          environmentKind,
          mcpTools: mcpConfigurations.length > 0,
          workMode: issueWorkMode(environmentKind, issue.type),
        }),
        pullInput: async () => (owner ? this.pullInput(issue, owner) : []),
        onEvent: (event) => this.publishPiEvent(issue.id, event),
      });
      owner = managed;
      managed.retireAfterRound = sharedRepositories;
      managed.inputKey = inputs.key;
      agent.session = managed;
      // sessionManagerLocked created or opened this file and is its sole binder; this round must not rebind it.
      if (!manager.getSessionFile()) throw new Error("failed_to_initialize_agent_session");
      return { managed, hadMessages };
    });
    this.roundSignal(issue.id);
    await this.markRunning(issue.id, prepared.project.runtimeReady);
    this.assertCurrentSession(issue.id, managed);
    if (messageEntryId) await this.startQueuedMessage(issue, managed, messageEntryId);

    const repositoryContexts = prepared.project.repositories.map((repository) => ({
      branch: repository.workingBranch ?? repository.baseBranch,
      baseBranch: repository.baseBranch,
      baseCommit: repository.baseCommit,
      path: repository.workspacePath,
      readOnly: repository.access === "read",
    }));
    const prompt = hadMessages
      ? continuationPrompt(issue.key, repositoryContexts, workDirectory, currentMessage, undefined, prepared.project.relatedIssueKeys, prepared.project.runtimeRoot)
      : initialPrompt({
          issueKey: issue.key,
          title: issue.title,
          description: issue.description,
          issueType: issue.type,
          repositories: repositoryContexts,
          service,
          attachmentPath: workDirectory,
          relatedIssueKeys: prepared.project.relatedIssueKeys,
          relatedRoot: prepared.project.runtimeRoot,
          ...(currentMessage !== undefined ? { latestUpdate: currentMessage } : {}),
        });
    await this.promptRound(issue.id, managed, prompt, images, currentMessage?.startsWith("/") ? currentMessage : undefined);
  }

  private gitIdentity(subject: string): GitCommitIdentity {
    const person = this.database.select().from(subjects).where(eq(subjects.subject, subject)).get();
    if (!person) throw new Error("issue_reporter_not_found");
    return personGitIdentity(person);
  }

  private reportError(error: unknown, issueId?: string): void {
    try {
      if (issueId === undefined) this.onError(error);
      else {
        const issueKey = this.agents.get(issueId)?.key;
        this.onError(error, { issueId, ...(issueKey ? { issueKey } : {}) });
      }
    } catch {
      // Logging failures cannot create an unhandled background rejection.
    }
  }

  private publishEvent(event: RunEvent): void {
    try {
      this.publish?.(event);
    } catch (error) {
      this.reportError(error, event.issueId);
    }
  }

  private publishPiEvent(issueId: string, event: JsonAgentSessionEvent): void {
    this.publishEvent({ id: randomUUID(), issueId, createdAt: new Date().toISOString(), event });
  }

  /** Whether an admitted input still waits for delivery. An unreadable state lets the round itself report it. */
  private async awaitsDelivery(issueId: string, entryId: string): Promise<boolean> {
    const key = this.agents.get(issueId)?.key;
    if (!key) return true;
    try {
      return await this.sessionQueue.run(issueId, async () => {
        const manager = await this.sessionManagerLocked({ id: issueId, key });
        return pendingAgentMessages(manager).some((message) => message.id === entryId);
      });
    } catch {
      return true;
    }
  }

  private async sessionManagerLocked(issue: { id: string; key: string }): Promise<SessionManager> {
    const sessionDirectory = await assertIssueRoot(this.stateRoot, issue.key);
    const active = this.agents.get(issue.id)?.session?.session.sessionManager;
    if (active) return active;
    await Promise.all([chmod(path.dirname(sessionDirectory), 0o700), chmod(sessionDirectory, 0o700)]);
    const [binding] = await this.database.select().from(agentSessions).where(eq(agentSessions.issueId, issue.id)).limit(1);
    if (binding) assertBoundSessionPath(binding.sessionFile, sessionDirectory);
    const existingFile = binding && (await pathExists(binding.sessionFile));
    if (binding && !existingFile) throw new Error("agent_session_file_missing");
    if (existingFile) return openBoundSession(binding.sessionFile, sessionDirectory);
    const manager = await createPrivateSessionManager(sessionDirectory, sessionDirectory);
    const sessionFile = manager.getSessionFile();
    if (!sessionFile) throw new Error("failed_to_initialize_agent_session");
    try {
      // No binding existed above; a concurrent binding must fail here rather than be silently replaced.
      await this.database.insert(agentSessions).values({ issueId: issue.id, sessionFile });
    } catch (error) {
      try {
        await unlink(sessionFile);
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "agent_session_binding_cleanup_failed");
      }
      throw error;
    }
    // Preparation may take a long time without producing another event. Publish only after commit, outside file rollback.
    this.publishEvent({ id: randomUUID(), issueId: issue.id, createdAt: new Date().toISOString(), event: { type: "session_bound", sessionVersion: sessionBindingVersion(issue.id, sessionFile) } });
    return manager;
  }

  private async scheduleUserMessage(
    issue: AgentMessageScope & { id: string; key: string },
    message: string,
    images: ImageContent[],
    gitIdentity: GitCommitIdentity | undefined,
    prepareAdmission: () => Promise<void>,
    request?: AgentMessageRequest,
  ): Promise<void> {
    await this.sessionQueue.run(issue.id, async () => {
      await prepareAdmission();
      const agent = this.agent(issue.id);
      const manager = await this.sessionManagerLocked(issue);
      let entryId: string;
      try {
        const file = manager.getSessionFile();
        if (!file) throw new Error("agent_session_file_missing");
        entryId = appendAgentMessage(manager, issue, message, images, request);
        agent.admitting = entryId;
        await flushSessionEntries(file);
        this.publishEvent({ id: entryId, issueId: issue.id, createdAt: new Date().toISOString(), event: { type: "issue_user", message, ...(images.length ? { images } : {}), delivery: "queued" } });
      } catch (error) {
        try {
          // A standalone writer does not own SSH resources held by a concurrently preparing round.
          if (agent.session) await this.stopSessionLocked(issue.id);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "agent_message_record_failed");
        }
        throw error;
      } finally {
        agent.admitting = undefined;
      }
      this.scheduleEntry(issue.id, entryId, gitIdentity);
    });
  }

  /** Tells open conversations that an admitted input left the queue; the transcript replays the same state. */
  private publishDelivery(issueId: string, entryId: string, state: "started" | "rejected"): void {
    this.publishEvent({ id: randomUUID(), issueId, createdAt: new Date().toISOString(), event: { type: "issue_user_delivery", entryId, state } });
  }

  /**
   * A running round takes admitted input at Pi turn boundaries, so Pi never holds undelivered application input.
   * Only the oldest pending inputs Pi can take as text are taken: images need the prompt path's resizing and "/"
   * commands need prompt dispatch, so the first such input and every later one wait for their own rounds in order.
   * Taken inputs are synced as started before Pi sees them; the rounds scheduled at their admission then do nothing.
   */
  private async pullInput(scope: AgentMessageScope & { id: string }, managed: ManagedPiSession): Promise<PulledInput[]> {
    // Stop may hold the session queue while Pi waits for this boundary. Do not await it here.
    const issueId = scope.id;
    const agent = this.agents.get(issueId);
    if (!agent || agent.session !== managed || agent.abort || agent.reserved || !agent.executing || agent.executing.aborted) return [];
    const manager = managed.session.sessionManager;
    const file = manager.getSessionFile();
    if (!file) throw new Error("agent_session_file_missing");
    // One synchronous check covers this whole prefix, including the session's service and environment.
    // Empty boundaries, commands, images and an unsynced admission need no configuration read.
    let reusable: boolean | undefined;
    const taken = startLeadingAgentMessages(manager, scope, (input) => {
      if (input.id === agent.admitting || input.images.length || input.message.startsWith("/")) return false;
      return (reusable ??= this.isReusableSession(issueId, managed));
    });
    if (!taken.length) return [];
    if (taken.some((input) => input.subject !== agent.pushSubject)) agent.pushSubject = undefined;
    await flushSessionEntries(file);
    for (const input of taken) this.publishDelivery(issueId, input.id, "started");
    return taken.map((input) => ({ entryId: input.id, text: promptWithRuntimeTime(input.message) }));
  }

  private async startQueuedMessage(issue: AgentMessageScope & { id: string; key: string }, managed: ManagedPiSession, entryId: string): Promise<void> {
    await this.sessionQueue.run(issue.id, async () => {
      this.assertCurrentSession(issue.id, managed);
      await assertIssueRoot(this.stateRoot, issue.key);
      const manager = managed.session.sessionManager;
      const file = manager.getSessionFile();
      if (!file) throw new Error("agent_session_file_missing");
      const { subject, nextId } = startAgentMessage(manager, entryId, issue);
      this.agent(issue.id).pushSubject = subject;
      await flushSessionEntries(file);
      this.publishDelivery(issue.id, entryId, "started");
      if (nextId) this.scheduleEntry(issue.id, nextId);
    });
  }

  /** One round protocol for both a prepared session and a live session: prompt, verify, retire, finalize. */
  private async promptRound(issueId: string, managed: ManagedPiSession, prompt: string, images: ImageContent[], command: string | undefined): Promise<void> {
    await managed.prompt(prompt, images, command, this.roundSignal(issueId));
    this.roundSignal(issueId);
    // A failure path elsewhere may have stopped this session mid-round; an aborted prompt is not a completed round.
    this.assertCurrentSession(issueId, managed);
    // The round finished with the inputs it started with. A session no later round may reuse releases its resources now.
    if (managed.retireAfterRound || !this.isReusableSession(issueId, managed)) await this.stopSession(issueId, managed);
    await this.finalizeRun(issueId);
  }

  private isCurrentSession(issueId: string, managed: ManagedPiSession): boolean {
    return this.agents.get(issueId)?.session === managed;
  }

  /**
   * A live session is a cache of one round's preparation. A new round, or a pull at a turn boundary, may use it only
   * while it is current, its own workspace tool has not re-scoped it, and SQLite still yields the round-input key it
   * was prepared from. Otherwise the round prepares afresh; a running round keeps the inputs it started with.
   */
  private isReusableSession(issueId: string, managed: ManagedPiSession): boolean {
    if (managed.scopeChanged || !this.isCurrentSession(issueId, managed)) return false;
    try {
      return loadRoundInputs(this.database, issueId).key === managed.inputKey;
    } catch {
      // Inactive owner or removed deployment: a fresh round reports the specific error.
      return false;
    }
  }

  private assertCurrentSession(issueId: string, managed: ManagedPiSession): void {
    if (!this.isCurrentSession(issueId, managed)) throw new Error("agent_session_changed");
  }

  private async markRunning(issueId: string, runtimeReady?: boolean): Promise<void> {
    this.database.transaction((transaction) => {
      const runningIssue = transitionIssue(transaction, issueId, { from: ["open", "pending"], to: "in_progress", resolvedAt: null });
      if (!runningIssue) throw new Error("issue_not_runnable");
      const [runningWorkspace] = transaction
        .update(issueWorkspaces)
        .set({
          status: "running",
          ...(runtimeReady !== undefined ? { runtimeReady } : {}),
          releasedAt: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(issueWorkspaces.issueId, issueId))
        .returning({ issueId: issueWorkspaces.issueId })
        .all();
      if (!runningWorkspace) throw new Error("issue_workspace_missing");
    });
  }

  private async finalizeRun(issueId: string): Promise<void> {
    this.database.transaction((transaction) => {
      const [readyWorkspace] = transaction
        .update(issueWorkspaces)
        .set({ status: "ready", releasedAt: null, lastError: null, updatedAt: new Date() })
        .where(eq(issueWorkspaces.issueId, issueId))
        .returning({ issueId: issueWorkspaces.issueId })
        .all();
      if (!readyWorkspace) throw new Error("issue_workspace_missing");
      const completedIssue = transitionIssue(transaction, issueId, { from: ["in_progress"], to: "pending" });
      if (!completedIssue) throw new Error("issue_not_running");
    });
    this.publishStatus(issueId, "complete");
  }

  private stopSession(issueId: string, expected?: ManagedPiSession): Promise<void> {
    return this.sessionQueue.run(issueId, () => this.stopSessionLocked(issueId, expected));
  }

  private async stopSessionLocked(issueId: string, expected?: ManagedPiSession): Promise<void> {
    const agent = this.agents.get(issueId);
    const managed = agent?.session;
    if (!agent || (expected && managed !== expected)) return;
    const { personalGit } = agent;
    agent.session = undefined;
    agent.personalGit = undefined;
    this.release(issueId);
    const failures: unknown[] = [];
    try {
      await managed?.stop();
    } catch (error) {
      failures.push(error);
    }
    try {
      await personalGit?.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "agent_session_close_failed");
  }

  private publishStatus(issueId: string, status: "complete" | "error" | "cancelled", lastError?: string): void {
    this.publishEvent({ id: randomUUID(), issueId, createdAt: new Date().toISOString(), event: { type: "issue_status", status, ...(lastError ? { lastError } : {}) } });
  }
}

function assertAgentConcurrency(value: number): void {
  const { minimum, maximum } = applicationParameterBounds.numbers.maxConcurrentIssues;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("invalid_agent_concurrency");
}
