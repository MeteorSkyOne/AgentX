import type { Disposer, PluginEngine } from "@agentx/core";
import type {
  BackgroundTask,
  BackgroundTurnOfferOptions,
  ConversationType,
  Message,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { BackgroundTurnCoordinator } from "./orchestrator-background.ts";
import {
  BackgroundTaskCoordinator,
  type BackgroundTaskDeps,
} from "./orchestrator-background-tasks.ts";
import { dispatchIncomingMessage, launchManagedRun } from "./orchestrator-events.ts";
import {
  type ActiveRun,
  type ActiveRunView,
  buildActiveRunViews,
  buildPendingInputRequestViews,
  cancelRunTargets,
  type DispatchedAgentRunResult,
  type DispatchedMessageHandle,
  isAgentEnabled,
  type PendingInputRequestView,
  type PendingQuestion,
  runKey,
  runTrackedAgentExecution,
  type SendMessageInput,
  submitInputRequestAnswer,
} from "./orchestrator-helpers.ts";
import {
  PromptQueueManager,
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
  type QueuedPromptView,
  type RunDispatchExtra,
} from "./orchestrator-queue.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import {
  isMessageSteerable,
  isQueuedPromptSteerable,
  performDeleteQueuedPrompt,
  runTrackedSteerQueuedPrompt,
} from "./orchestrator-steer.ts";
import { TeamCoordinator } from "./orchestrator-team-coordinator.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export {
  type ActiveRunView,
  type DispatchedAgentRunResult,
  type DispatchedMessageHandle,
  type PendingInputRequestView,
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
  type QueuedPromptView,
  type SendMessageInput,
};

export class OrchestratorService {
  private readonly engine: PluginEngine;
  private readonly chat: ChatService;
  private readonly runtimes: RuntimeRegistry;
  private readonly commands: CommandRegistry;

  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly queue: PromptQueueManager;
  private readonly lastTerminalStatus = new Map<string, "completed" | "canceled" | "failed">();
  private readonly inFlightSteers = new Map<string, number>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly teamCoordinator = new TeamCoordinator();
  private readonly backgroundCoordinator = new BackgroundTurnCoordinator();
  private readonly backgroundTaskCoordinator = new BackgroundTaskCoordinator();
  private readonly shutdownAbort = new AbortController();
  private readonly steerTimeoutMs: number;
  private readonly steerGraceAfterRunEndMs: number;
  private readonly backgroundTurnReserveTimeoutMs: number;
  private readonly backgroundTaskOpTimeoutMs: number;
  private backgroundHandlerDisposer?: Disposer;
  private backgroundTasksDisposer?: Disposer;
  private shuttingDown = false;
  private dbClosed = false;

  constructor(deps: {
    engine: PluginEngine;
    chat: ChatService;
    runtimes: RuntimeRegistry;
    commands: CommandRegistry;
    steerTimeoutMs?: number;
    steerGraceAfterRunEndMs?: number;
    backgroundTurnReserveTimeoutMs?: number;
    backgroundTaskOpTimeoutMs?: number;
  }) {
    this.engine = deps.engine;
    this.chat = deps.chat;
    this.runtimes = deps.runtimes;
    this.commands = deps.commands;
    this.steerTimeoutMs = deps.steerTimeoutMs ?? 10_000;
    this.steerGraceAfterRunEndMs = deps.steerGraceAfterRunEndMs ?? 500;
    this.backgroundTurnReserveTimeoutMs = deps.backgroundTurnReserveTimeoutMs ?? 10_000;
    this.backgroundTaskOpTimeoutMs = deps.backgroundTaskOpTimeoutMs ?? 5_000;
    this.queue = new PromptQueueManager(deps.engine);
    this.backgroundHandlerDisposer = this.runtimes.setBackgroundTurnHandler((k, kind, opts) =>
      this.handleBackgroundTurnOffer(k, kind, opts),
    );
    this.backgroundTasksDisposer = this.runtimes.setBackgroundTasksHandler(
      (k, kind, tasks) => this.backgroundTaskCoordinator.report(this.bgTaskDeps(), k, kind, tasks),
      (kind) => this.backgroundTaskCoordinator.clearRuntime(this.bgTaskDeps(), kind),
    );
  }

  markDatabaseClosed(): void {
    this.dbClosed = true;
  }

  quiesce(): void {
    this.shuttingDown = true;
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("Orchestrator shutting down"));
    }
    this.lastTerminalStatus.clear();
    this.backgroundHandlerDisposer?.();
    this.backgroundHandlerDisposer = undefined;
    this.backgroundTasksDisposer?.();
    this.backgroundTasksDisposer = undefined;
    this.backgroundTaskCoordinator.clearAll();
    this.backgroundCoordinator.abortAll();
    this.teamCoordinator.abortAll();
    this.queue.clearAll("canceled");
  }

  async cancelAllRuns(timeoutMs = 300): Promise<number> {
    this.quiesce();
    return cancelRunTargets(
      Array.from(this.activeRuns.values()),
      "Kernel shutting down",
      timeoutMs,
    );
  }

  sendMessage(input: SendMessageInput): Promise<Message> {
    return this.dispatchMessage(input).then((handle) => handle.message);
  }

  dispatchMessage(input: SendMessageInput): Promise<DispatchedMessageHandle> {
    return dispatchIncomingMessage({
      engine: this.engine,
      chat: this.chat,
      commands: this.commands,
      teamCoordinator: this.teamCoordinator,
      inFlightPromises: this.inFlightPromises,
      shutdownSignal: this.shutdownAbort.signal,
      isShuttingDown: () => this.shuttingDown,
      isTeamSlotBusy: (k) =>
        this.activeRuns.has(k) ||
        this.backgroundCoordinator.isSlotReserved(k) ||
        (this.inFlightSteers.get(k) ?? 0) > 0,
      onBeforeTeamStart: (k, msgId) => {
        this.lastTerminalStatus.delete(k);
        this.queue.recordDeliveredMessage(msgId);
      },
      onReleaseSlot: (k) => this.releaseRunSlot(k),
      executeRun: (k, msg, member, opts, sig) => this.executeAgentRun(k, msg, member, opts, sig),
      enqueueExternal: (msg, member, extra) => this.enqueueExternal(msg, member, extra),
      cancelQueuedPrompt: (qid, reason) => this.queue.cancelById(qid, reason),
      onDirectDelivery: (msgId) => this.queue.recordDeliveredMessage(msgId),
      input,
    });
  }

  listActiveRuns(type: ConversationType, id: string): ActiveRunView[] {
    return buildActiveRunViews(this.activeRuns, type, id);
  }

  listPendingInputRequests(type: ConversationType, id: string): PendingInputRequestView[] {
    return buildPendingInputRequestViews(this.pendingQuestions, type, id);
  }

  listQueuedPrompts(type: ConversationType, id: string): QueuedPromptView[] {
    return this.queue.list(type, id, (item) =>
      isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown),
    );
  }

  steerQueuedPrompt(type: ConversationType, id: string, queueId: string): Promise<void> {
    return runTrackedSteerQueuedPrompt({
      engine: this.engine,
      queue: this.queue,
      activeRuns: this.activeRuns,
      inFlightSteers: this.inFlightSteers,
      inFlightPromises: this.inFlightPromises,
      isShuttingDown: () => this.shuttingDown,
      shutdownSignal: this.shutdownAbort.signal,
      steerTimeoutMs: this.steerTimeoutMs,
      steerGraceAfterRunEndMs: this.steerGraceAfterRunEndMs,
      onSettleKey: (key) => this.settleQueueAfterSteer(key),
      conversationType: type,
      conversationId: id,
      queueId,
    });
  }

  deleteQueuedPrompt(type: ConversationType, id: string, queueId: string): Promise<void> {
    return performDeleteQueuedPrompt({
      engine: this.engine,
      chat: this.chat,
      queue: this.queue,
      activeRuns: this.activeRuns,
      isDbClosed: () => this.dbClosed,
      conversationType: type,
      conversationId: id,
      queueId,
    });
  }

  respondToInputRequest(type: ConversationType, id: string, questionId: string, answer: string) {
    return submitInputRequestAnswer(
      this.engine,
      this.pendingQuestions,
      type,
      id,
      questionId,
      answer,
    );
  }

  async cancelRun(type: ConversationType, id: string, agentId?: string): Promise<number> {
    // Snapshot ONLY runs already active when cancel is invoked so newly-dispatched queued runs
    // started during an async interrupt() never get swept into the same cancel call.
    const targets = Array.from(this.activeRuns.values()).filter(
      (run) =>
        run.conversationType === type &&
        run.conversationId === id &&
        (!agentId || run.agentId === agentId),
    );
    this.backgroundCoordinator.cancelMatching(type, id, agentId);
    if (!agentId) this.teamCoordinator.abortConversation(type, id);
    return cancelRunTargets(targets, "Canceled by user", 1_000);
  }

  async waitForIdle(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightPromises.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlightPromises)),
        Bun.sleep(remaining),
      ]);
    }
    return true;
  }

  listBackgroundTasks(type: ConversationType, id: string): BackgroundTask[] {
    return this.backgroundTaskCoordinator.list(type, id);
  }

  readBackgroundTaskOutput(type: ConversationType, id: string, agentId: string, taskId: string) {
    return this.backgroundTaskCoordinator.readOutput(
      this.bgTaskDeps(),
      type,
      id,
      agentId,
      taskId,
      this.backgroundTaskOpTimeoutMs,
    );
  }

  stopBackgroundTask(type: ConversationType, id: string, agentId: string, taskId: string) {
    return this.backgroundTaskCoordinator.stop(
      this.bgTaskDeps(),
      type,
      id,
      agentId,
      taskId,
      this.backgroundTaskOpTimeoutMs,
    );
  }

  private bgTaskDeps(): BackgroundTaskDeps {
    return {
      engine: this.engine,
      chat: this.chat,
      runtimes: this.runtimes,
      isShuttingDown: () => this.shuttingDown,
      isDbClosed: () => this.dbClosed,
    };
  }

  private notifySteerReady(key: string, runId: string): void {
    this.queue.notifySteerReady(key, runId, (item) =>
      isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown),
    );
  }

  private handleBackgroundTurnOffer(
    sessionKey: string,
    runtimeKind: string,
    options?: BackgroundTurnOfferOptions,
  ): boolean {
    return this.backgroundCoordinator.tryOffer(
      {
        ...this.bgTaskDeps(),
        activeRuns: this.activeRuns,
        pendingQuestions: this.pendingQuestions,
        inFlightPromises: this.inFlightPromises,
        shutdownSignal: this.shutdownAbort.signal,
        isSlotBusy: (k) =>
          this.activeRuns.has(k) ||
          this.teamCoordinator.isSlotReserved(k) ||
          (this.inFlightSteers.get(k) ?? 0) > 0,
        isSlotPreparing: (k) =>
          this.activeRuns.get(k)?.phase === "preparing" ||
          (!this.activeRuns.has(k) && this.teamCoordinator.isSlotReserved(k)),
        onSteerReady: (k, id) => this.notifySteerReady(k, id),
        onReleaseSlot: (k) => this.releaseRunSlot(k),
        reserveTimeoutMs: this.backgroundTurnReserveTimeoutMs,
      },
      sessionKey,
      runtimeKind,
      options,
    );
  }

  private isSlotOccupied(key: string): boolean {
    return (
      this.activeRuns.has(key) ||
      this.backgroundCoordinator.isSlotReserved(key) ||
      this.teamCoordinator.isSlotReserved(key) ||
      (this.inFlightSteers.get(key) ?? 0) > 0
    );
  }

  private releaseRunSlot(key: string): void {
    if (this.shuttingDown || this.isSlotOccupied(key)) return;
    if (this.backgroundCoordinator.tryWakeNextWaiter(key)) return;
    if (this.teamCoordinator.tryWakeNextWaiter(key)) return;
    this.dispatchNextQueued(key);
  }

  private settleRunSlotAfterFailure(key: string): void {
    this.queue.clearKey(key, "canceled");
    if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
    if (this.backgroundCoordinator.tryWakeNextWaiter(key)) return;
    this.teamCoordinator.tryWakeNextWaiter(key);
  }

  private settleQueueAfterSteer(key: string): void {
    if (this.shuttingDown || this.activeRuns.has(key) || (this.inFlightSteers.get(key) ?? 0) > 0) {
      return;
    }
    if (this.lastTerminalStatus.get(key) === "failed") {
      this.settleRunSlotAfterFailure(key);
      return;
    }
    this.releaseRunSlot(key);
  }

  private dispatchNextQueued(key: string): void {
    if (this.shuttingDown || this.isSlotOccupied(key)) return;
    const next = this.queue.dequeueNextEligible(key, (type, id, agentId) =>
      this.chat
        .resolveConversationMembers(type, id)
        .find((m) => m.agent.id === agentId && isAgentEnabled(m.agent)),
    );
    if (!next) {
      if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
      return;
    }
    this.lastTerminalStatus.delete(key);
    this.startRun(key, next.item.message, next.member, {
      options: next.item.options,
      dispatchSignal: next.item.dispatchSignal,
      onSettled: next.item.onSettled,
      allowSteer: next.item.allowSteer,
    });
  }

  private enqueueExternal(
    message: Message,
    member: ResolvedConversationMember,
    extra?: RunDispatchExtra,
  ): { deliveredDirectly: boolean; queueId?: string } {
    const key = runKey(message.conversationType, message.conversationId, member.agent.id);
    if (this.isSlotOccupied(key) || this.queue.hasItems(key)) {
      const activeRun = this.activeRuns.get(key);
      const allowSteer = extra?.allowSteer ?? true;
      const canSteer = allowSteer && isMessageSteerable(message, activeRun, this.shuttingDown);
      const item = this.queue.enqueue(key, message, member, canSteer, activeRun?.runId, extra);
      return { deliveredDirectly: false, queueId: item.queueId };
    }
    this.startRun(key, message, member, extra);
    return { deliveredDirectly: true };
  }

  private startRun(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    extra?: RunDispatchExtra,
  ): void {
    launchManagedRun({
      key,
      message,
      member,
      extra,
      isShuttingDown: () => this.shuttingDown,
      inFlightPromises: this.inFlightPromises,
      lastTerminalStatus: this.lastTerminalStatus,
      inFlightSteers: this.inFlightSteers,
      recordDeliveredMessage: (msgId) => this.queue.recordDeliveredMessage(msgId),
      executeAgentRun: (k, msg, mem, opts, sig) => this.executeAgentRun(k, msg, mem, opts, sig),
      onReleaseSlot: (k) => this.releaseRunSlot(k),
      onSettleFailure: (k) => this.settleRunSlotAfterFailure(k),
    });
  }

  private executeAgentRun(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options?: TurnExecutionOptions,
    externalAbortSignal?: AbortSignal,
  ) {
    return runTrackedAgentExecution({
      engine: this.engine,
      chat: this.chat,
      runtimes: this.runtimes,
      activeRuns: this.activeRuns,
      pendingQuestions: this.pendingQuestions,
      isDbClosed: () => this.dbClosed,
      onSteerReady: (k, id) => this.notifySteerReady(k, id),
      key,
      message,
      member,
      options,
      externalAbortSignal,
    });
  }
}
