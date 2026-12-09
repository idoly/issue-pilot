import { isDgateUrl } from "../mcp/dgate.ts";
import { readIssueMessageReceipt } from "./session-reset.ts";
import { randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";

import { stableErrorReason } from "../diagnostics.ts";
import { createPersonalGitEnvironment, type PersonalGitEnvironment } from "../workspace/git-credentials.ts";
import { WorktreeRollbackFailure } from "../workspace/git.ts";
import { applicationParameterBounds, applicationParameters } from "../configuration/parameters.ts";
import { loadIssueDeployments } from "../workspace/issue-services.ts";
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
import { assertIssueRoot, issueRoot, pathExists } from "../workspace/state.ts";
import type { Database } from "../db/client.ts";
import { agentSessions, issueWorkspaces, issues, subjects } from "../db/schema.ts";
import { issueWorkMode, personGitIdentity, requiresDeveloperOwner, type AgentRunState } from "../domain/contracts.ts";
import { DomainError } from "../domain/errors.ts";
import { AgentBusyError, type AgentController, type AgentReservation } from "./contracts.ts";
import { prepareAgentRound } from "./round-preparation.ts";
import { loadRoundInputs } from "./round-inputs.ts";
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
  session?: ManagedPiSession | undefined;
  /** Stops a live session that no work has used for the configured idle time. */
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  personalGit?: PersonalGitEnvironment | undefined;
  /** Developer Issues commit with the credential owner's identity; a sender's identity must not override it. */
  personalIdentity: boolean;
}

export class AgentEngine implements AgentController {
  private readonly issueQueue = new KeyedSerialQueue();
  /** Sends and receipt reads of one Issue, in arrival order. */
  private readonly admissionQueue = new KeyedSerialQueue();
  private readonly sessionQueue = new KeyedSerialQueue();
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
      agent = { activity: 0, rounds: new Set(), reserved: false, scheduledMessages: new Set(), personalIdentity: false };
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
      this.sessionQueue
        .run(issueId, async () => {
          const current = this.agents.get(issueId);
          if (current?.session !== managed || current.activity || current.rounds.size || current.abort || current.reserved || current.scheduledMessages.size) return;
          await this.stopSessionLocked(issueId, managed);
        })
        .catch((error: unknown) => this.reportError(error, issueId));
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

  async send(issueId: string, message: string, gitIdentity?: GitCommitIdentity, images: ImageContent[] = [], authorize?: () => Promise<unknown>, request?: AgentMessageRequest): Promise<void> {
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
          await assertIssueRoot(this.stateRoot, issue.key);
          const agent = this.agents.get(issueId);
          if (gitIdentity && !agent?.personalIdentity) agent?.session?.setGitIdentity(gitIdentity);
        };
        // Every input waits in the durable queue. A running round may take it at a turn boundary (pullInput); its own
        // round then finds it started and does nothing. Otherwise that round delivers it, reusing a live session only
        // while that session still matches the round inputs, which is checked when the round runs.
        const managed = this.agents.get(issueId)?.session;
        await this.scheduleUserMessage(
          messageIssue,
          message,
          images,
          (entryId) =>
            managed && this.isReusableSession(issueId, managed) ? this.promptExisting(issueId, managed, message, images, entryId) : this.run(issueId, message, gitIdentity, images, entryId),
          prepareAdmission,
          request,
        );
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
  async abort(issueId: string, authorize?: () => Promise<unknown>): Promise<void> {
    this.assertOpen();
    await authorize?.();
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
          const manager = await this.sessionManagerLocked(issue, issueRoot(this.stateRoot, issue.key));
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
    await this.waitForIdle();
    const failures: unknown[] = [];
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
        if (controller.signal.aborted && error instanceof WorktreeRollbackFailure) {
          // A stop request does not settle a failed Git rollback. Fail the workspace and the waiting caller.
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
          const failed = this.database.transaction((transaction) => {
            const failedIssue = transitionIssue(transaction, issueId, { from: ["open", "in_progress", "pending"], to: "open" });
            if (!failedIssue) return false;
            const [failedWorkspace] = transaction
              .update(issueWorkspaces)
              .set({
                status: "failed",
                releasedAt: null,
                lastError: stableErrorReason(error, "agent_run_failed"),
                updatedAt: new Date(),
              })
              .where(eq(issueWorkspaces.issueId, issueId))
              .returning({ issueId: issueWorkspaces.issueId })
              .all();
            if (!failedWorkspace) throw new Error("issue_workspace_missing");
            return true;
          });
          if (failed) this.publishStatus(issueId, "error");
        } catch (reportingError) {
          cleanupFailures.push(reportingError);
        }
        this.reportError(cleanupFailures.length ? new AggregateError([error, ...cleanupFailures], "agent_failure_cleanup_failed") : error, issueId);
      } finally {
        // Keep execution and failure cleanup in the same per-Issue serialized round.
        agent.executing = undefined;
        agent.rounds.delete(controller);
        this.endActivity(issueId, "running");
        release();
      }
    });
    void round.catch((error: unknown) => this.reportError(error, issueId));
  }

  private async run(issueId: string, latestMessage?: string, requestedGitIdentity?: GitCommitIdentity, images: ImageContent[] = [], messageEntryId?: string): Promise<void> {
    const [issue] = await this.database.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    if (!issue) throw new Error("issue_not_found");
    this.agent(issueId).key = issue.key;
    if (issue.status === "resolved") throw new DomainError("resolved_issue_cannot_run_agent", "conflict");
    let currentMessage = latestMessage?.trim() || undefined;
    if (messageEntryId || latestMessage === undefined) {
      const selected = await this.sessionQueue.run(issueId, async () => {
        const manager = await this.sessionManagerLocked(issue, await assertIssueRoot(this.stateRoot, issue.key));
        return selectAgentMessage(manager, issue, messageEntryId);
      });
      if (messageEntryId && !selected) return;
      if (selected) {
        if (selected.id !== messageEntryId) requestedGitIdentity = undefined;
        messageEntryId = selected.id;
        currentMessage = selected.message;
        images = selected.images;
      }
    }
    const gitIdentity = requestedGitIdentity ?? (await this.gitIdentity(issue.reporterSubject));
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
    let personalGit: PersonalGitEnvironment | undefined;
    if (owner.user.role === "developer") {
      const deployment = loadIssueDeployments(this.database, inputs.issue);
      personalGit = await createPersonalGitEnvironment(
        owner.credentials,
        deployment.repositories.map(({ repository }) => repository.url),
      );
      const agent = this.agent(issue.id);
      agent.personalGit = personalGit;
      agent.personalIdentity = true;
    }

    const prepared = await prepareAgentRound({
      database: this.database,
      stateRoot: this.stateRoot,
      projectManager: this.projectManager,
      inputs,
      gitIdentity,
      ...(personalGit ? { personalGit } : {}),
      signal: () => this.roundSignal(issue.id),
      onScopeChanged: () => {
        const current = this.agents.get(issue.id)?.session;
        if (current) current.scopeChanged = true;
      },
    });
    const { workDirectory, agentConfiguration, context, deploymentConfig, serviceScopes, mcpConfigurations, workspaceTool, commitIdentity, sharedRepositories } = prepared;
    const { managed, hadMessages } = await this.sessionQueue.run(issue.id, async () => {
      // Reopen after preparation: admissions made meanwhile appended to the file through another manager.
      const manager = await this.sessionManagerLocked(issue, workDirectory);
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
        // Service MCP connections in scope, then the credential owner's personal connections.
        mcpConfigurations,
        manager,
        get readRoots() {
          return prepared.readRoots();
        },
        gitIdentity: commitIdentity,
        modelApiKey: model.apiKey,
        workFiles: new IssueWorkFileStore(this.stateRoot, issue.key),
        systemPrompt: agentSystemPrompt(context, {
          environmentKind,
          mcpTools: mcpConfigurations.length > 0,
          dgateTools: mcpConfigurations.some((configuration) => configuration.transport !== "stdio" && isDgateUrl(configuration.url)),
          workMode: issueWorkMode(environmentKind, issue.type),
        }),
        pullInput: async () => (owner ? this.pullInput(issue.id, owner) : []),
        onEvent: (event) => this.publishPiEvent(issue.id, event),
      });
      owner = managed;
      managed.retireAfterRound = sharedRepositories;
      managed.inputKey = inputs.key;
      this.agent(issue.id).session = managed;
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
    const { version } = inputs;
    const prompt = hadMessages
      ? continuationPrompt(issue.key, repositoryContexts, workDirectory, currentMessage, undefined, prepared.project.relatedIssueKeys, prepared.project.runtimeRoot, version)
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
          ...(version ? { version } : {}),
        });
    await this.promptRound(issue.id, managed, prompt, images, currentMessage?.startsWith("/") ? currentMessage : undefined);
  }

  private async gitIdentity(subject: string): Promise<GitCommitIdentity> {
    const [person] = await this.database.select().from(subjects).where(eq(subjects.subject, subject)).limit(1);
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
        const manager = await this.sessionManagerLocked({ id: issueId, key }, await assertIssueRoot(this.stateRoot, key));
        return pendingAgentMessages(manager).some((message) => message.id === entryId);
      });
    } catch {
      return true;
    }
  }

  private async sessionManagerLocked(issue: { id: string; key: string }, workDirectory: string): Promise<SessionManager> {
    const sessionDirectory = await assertIssueRoot(this.stateRoot, issue.key);
    const active = this.agents.get(issue.id)?.session?.session.sessionManager;
    if (active) return active;
    await Promise.all([chmod(path.dirname(sessionDirectory), 0o700), chmod(sessionDirectory, 0o700)]);
    const [binding] = await this.database.select().from(agentSessions).where(eq(agentSessions.issueId, issue.id)).limit(1);
    if (binding) assertBoundSessionPath(binding.sessionFile, sessionDirectory);
    const existingFile = binding && (await pathExists(binding.sessionFile));
    if (binding && !existingFile) throw new Error("agent_session_file_missing");
    if (existingFile) return openBoundSession(binding.sessionFile, sessionDirectory, workDirectory);
    const manager = await createPrivateSessionManager(workDirectory, sessionDirectory);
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
    return manager;
  }

  private async scheduleUserMessage(
    issue: AgentMessageScope & { id: string; key: string },
    message: string,
    images: ImageContent[],
    operation: (entryId: string) => Promise<void>,
    prepareAdmission: () => Promise<void>,
    request?: AgentMessageRequest,
  ): Promise<void> {
    await this.sessionQueue.run(issue.id, async () => {
      await prepareAdmission();
      const current = this.agents.get(issue.id)?.session?.session.sessionManager;
      const manager = current ?? (await this.sessionManagerLocked(issue, await assertIssueRoot(this.stateRoot, issue.key)));
      let entryId: string;
      try {
        entryId = await this.recordUserMessage(issue.id, manager, message, images, issue, request);
      } catch (error) {
        try {
          await this.stopSessionLocked(issue.id);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "agent_message_record_failed");
        }
        throw error;
      }
      this.schedule(issue.id, () => operation(entryId), entryId);
    });
  }

  private async recordUserMessage(issueId: string, manager: SessionManager, message: string, images: ImageContent[], scope: AgentMessageScope, request?: AgentMessageRequest): Promise<string> {
    const file = manager.getSessionFile();
    if (!file) throw new Error("agent_session_file_missing");
    const entryId = appendAgentMessage(manager, scope, message, images, request);
    await flushSessionEntries(file);
    this.publishEvent({ id: entryId, issueId, createdAt: new Date().toISOString(), event: { type: "issue_user", message, ...(images.length ? { images } : {}), delivery: "queued" } });
    return entryId;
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
  private async pullInput(issueId: string, managed: ManagedPiSession): Promise<PulledInput[]> {
    const [scope] = await this.database.select({ serviceId: issues.serviceId, environmentId: issues.environmentId }).from(issues).where(eq(issues.id, issueId)).limit(1);
    if (!scope) throw new Error("issue_not_found");
    // From these checks to the appends nothing waits (the round-input key is read synchronously), so no admission, abort
    // or session stop interleaves, and the pull needs no session queue: a stop holds that queue while Pi, which waits
    // for this boundary, aborts. A session that is no longer reusable, for example because its round inputs changed
    // during this round, takes nothing; that input stays queued for a round that prepares from the current inputs.
    const agent = this.agents.get(issueId);
    if (!agent || agent.abort || agent.reserved || !agent.executing || agent.executing.aborted || !this.isReusableSession(issueId, managed)) return [];
    const manager = managed.session.sessionManager;
    const file = manager.getSessionFile();
    if (!file) throw new Error("agent_session_file_missing");
    const taken = startLeadingAgentMessages(manager, scope, (input) => !input.images.length && !input.message.startsWith("/"));
    if (!taken.length) return [];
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
      startAgentMessage(manager, entryId, issue);
      await flushSessionEntries(file);
      this.publishDelivery(issue.id, entryId, "started");
      const next = pendingAgentMessages(managed.session.sessionManager)[0];
      if (next) this.schedule(issue.id, () => this.run(issue.id, next.message, undefined, next.images, next.id), next.id);
    });
  }

  private async promptExisting(issueId: string, managed: ManagedPiSession, message: string, images: ImageContent[] = [], messageEntryId?: string): Promise<void> {
    let scope: (AgentMessageScope & { key: string }) | undefined;
    if (messageEntryId) {
      const [issue] = await this.database.select().from(issues).where(eq(issues.id, issueId)).limit(1);
      if (!issue) throw new Error("issue_not_found");
      this.agent(issueId).key = issue.key;
      const selected = await this.sessionQueue.run(issueId, async () => {
        this.assertCurrentSession(issueId, managed);
        return selectAgentMessage(managed.session.sessionManager, issue, messageEntryId);
      });
      if (!selected) return;
      scope = issue;
      messageEntryId = selected.id;
      message = selected.message;
      images = selected.images;
    }
    this.roundSignal(issueId);
    await this.markRunning(issueId);
    this.assertCurrentSession(issueId, managed);
    if (messageEntryId && scope) await this.startQueuedMessage({ id: issueId, ...scope }, managed, messageEntryId);
    await this.promptRound(issueId, managed, promptWithRuntimeTime(message), images, message.startsWith("/") ? message : undefined);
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
    const key = this.roundInputKey(issueId);
    return key !== undefined && key === managed.inputKey;
  }

  /** Inputs that no longer load (an inactive owner, a removed deployment) match no session; the fresh round reports why. */
  private roundInputKey(issueId: string): string | undefined {
    try {
      return loadRoundInputs(this.database, issueId).key;
    } catch {
      return undefined;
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
    agent.personalIdentity = false;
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

  private publishStatus(issueId: string, status: "complete" | "error" | "cancelled"): void {
    this.publishEvent({ id: randomUUID(), issueId, createdAt: new Date().toISOString(), event: { type: "issue_status", status } });
  }
}

function assertAgentConcurrency(value: number): void {
  const { minimum, maximum } = applicationParameterBounds.numbers.maxConcurrentIssues;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("invalid_agent_concurrency");
}
