import type { Disposer, PluginEngine } from "@agentx/core";
import type {
  BackgroundTask,
  BackgroundTurnOfferOptions,
  ConversationType,
  Message,
} from "@agentx/protocol";
import type { AttachmentStorageService } from "./attachment-storage.ts";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  assertQueuedMessageMutable,
  cancelConversationRuns,
  dispatchNextQueuedItem,
  enqueueOrStartRun,
  isRunSlotOccupied,
  offerBackgroundTurn,
  releaseOrchestratorRunSlot,
  retryConversationRun,
  type SlotCoordParams,
  settleQueueAfterRunSteer,
  settleRunSlotAfterRunFailure,
  stopConversationSubagent,
  submitInputRequestAnswer,
  waitForOrchestratorIdle,
} from "./orchestrator-actions.ts";
import { BackgroundTurnCoordinator } from "./orchestrator-background.ts";
import { BackgroundTaskCoordinator } from "./orchestrator-background-tasks.ts";
import { dispatchIncomingMessage, launchManagedRun } from "./orchestrator-events.ts";
import {
  type ActiveRun,
  type ActiveRunView,
  buildActiveRunViews,
  buildPendingInputRequestViews,
  cancelRunTargets,
  type DispatchedAgentRunResult,
  type DispatchedMessageHandle,
  type PendingInputRequestView,
  type PendingQuestion,
  runTrackedAgentExecution,
  type SendMessageInput,
} from "./orchestrator-helpers.ts";
import {
  PromptQueueManager,
  type QueuedPrompt,
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
  type QueuedPromptView,
  type RunDispatchExtra,
} from "./orchestrator-queue.ts";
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
  private readonly attachmentStorage?: AttachmentStorageService;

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
    attachmentStorage?: AttachmentStorageService;
    steerTimeoutMs?: number;
    steerGraceAfterRunEndMs?: number;
    backgroundTurnReserveTimeoutMs?: number;
    backgroundTaskOpTimeoutMs?: number;
  }) {
    this.engine = deps.engine;
    this.chat = deps.chat;
    this.runtimes = deps.runtimes;
    this.commands = deps.commands;
    this.attachmentStorage = deps.attachmentStorage;
    this.steerTimeoutMs = deps.steerTimeoutMs ?? 10_000;
    this.steerGraceAfterRunEndMs = deps.steerGraceAfterRunEndMs ?? 500;
    this.backgroundTurnReserveTimeoutMs = deps.backgroundTurnReserveTimeoutMs ?? 10_000;
    this.backgroundTaskOpTimeoutMs = deps.backgroundTaskOpTimeoutMs ?? 5_000;
    this.queue = new PromptQueueManager(deps.engine);
    this.backgroundHandlerDisposer = this.runtimes.setBackgroundTurnHandler((k, kind, opts) =>
      this.handleBackgroundTurnOffer(k, kind, opts),
    );
    this.backgroundTasksDisposer = this.runtimes.setBackgroundTasksHandler(
      (k, kind, tasks) => this.backgroundTaskCoordinator.report(this.coreDeps(), k, kind, tasks),
      (kind) => this.backgroundTaskCoordinator.clearRuntime(this.coreDeps(), kind),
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
      ...this.coreDeps(),
      commands: this.commands,
      teamCoordinator: this.teamCoordinator,
      shutdownSignal: this.shutdownAbort.signal,
      isTeamSlotBusy: (k) =>
        this.activeRuns.has(k) ||
        this.backgroundCoordinator.isSlotReserved(k) ||
        (this.inFlightSteers.get(k) ?? 0) > 0,
      onBeforeTeamStart: (k, msgId) => {
        this.lastTerminalStatus.delete(k);
        this.queue.recordDeliveredMessage(msgId);
      },
      onReleaseSlot: (k) => this.releaseRunSlot(k),
      cancelBackground: (t, cid, aid) => this.backgroundCoordinator.cancelMatching(t, cid, aid),
      clearQueuedForKey: (k, status) => this.queue.clearKey(k, status),
      executeRun: (k, msg, member, opts, sig) => this.execTracked(k, msg, member, opts, sig),
      enqueueExternal: (msg, member, extra) => this.enqueueExternal(msg, member, extra),
      cancelQueuedPrompt: (qid, reason) => this.queue.cancelById(qid, reason),
      onDirectDelivery: (msgId) => this.queue.recordDeliveredMessage(msgId),
      input,
    });
  }

  listActiveRuns(type: ConversationType, id: string): ActiveRunView[] {
    return buildActiveRunViews(this.activeRuns, type, id);
  }

  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  listPendingInputRequests(type: ConversationType, id: string): PendingInputRequestView[] {
    return buildPendingInputRequestViews(this.pendingQuestions, type, id);
  }

  private readonly canSteer = (item: QueuedPrompt) =>
    isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown);

  listQueuedPrompts(type: ConversationType, id: string): QueuedPromptView[] {
    return this.queue.list(type, id, this.canSteer);
  }

  assertMessageMutable(id: string, action: "edit" | "delete"): void {
    assertQueuedMessageMutable(this.queue.forMessage(id), action);
  }

  syncQueuedMessage(id: string, updated?: Message): void {
    this.queue.syncMessage(id, updated, this.canSteer);
  }

  private coreDeps() {
    return {
      engine: this.engine,
      chat: this.chat,
      runtimes: this.runtimes,
      activeRuns: this.activeRuns,
      pendingQuestions: this.pendingQuestions,
      inFlightPromises: this.inFlightPromises,
      isShuttingDown: () => this.shuttingDown,
      isDbClosed: () => this.dbClosed,
    };
  }

  steerQueuedPrompt(type: ConversationType, id: string, queueId: string): Promise<void> {
    return runTrackedSteerQueuedPrompt({
      ...this.coreDeps(),
      queue: this.queue,
      inFlightSteers: this.inFlightSteers,
      shutdownSignal: this.shutdownAbort.signal,
      steerTimeoutMs: this.steerTimeoutMs,
      steerGraceAfterRunEndMs: this.steerGraceAfterRunEndMs,
      onSettleKey: (key) => settleQueueAfterRunSteer(this.slotParams(), key),
      conversationType: type,
      conversationId: id,
      queueId,
    });
  }

  deleteQueuedPrompt(type: ConversationType, id: string, queueId: string): Promise<void> {
    return performDeleteQueuedPrompt({
      ...this.coreDeps(),
      queue: this.queue,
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

  retryRun(type: ConversationType, id: string, messageId?: string, agentId?: string) {
    return retryConversationRun({
      ...this.coreDeps(),
      isSlotBusy: (k) => this.isSlotOccupied(k) || this.queue.hasItems(k),
      startRun: (msg, mem, extra) => this.enqueueExternal(msg, mem, extra),
      conversationType: type,
      conversationId: id,
      messageId,
      agentId,
    });
  }

  stopSubagent(
    type: ConversationType,
    id: string,
    opts: { agentId?: string; runId?: string; subagentId?: string },
  ) {
    return stopConversationSubagent(this.activeRuns, {
      conversationType: type,
      conversationId: id,
      ...opts,
    });
  }

  cancelRun(type: ConversationType, id: string, agentId?: string): Promise<number> {
    return cancelConversationRuns({
      activeRuns: this.activeRuns,
      cancelBackground: (t, cid, aid) => this.backgroundCoordinator.cancelMatching(t, cid, aid),
      abortTeam: (t, cid) => this.teamCoordinator.abortConversation(t, cid),
      cancelTargets: cancelRunTargets,
      type,
      id,
      agentId,
    });
  }

  waitForIdle(timeoutMs = 5_000): Promise<boolean> {
    return waitForOrchestratorIdle(this.inFlightPromises, timeoutMs);
  }

  listBackgroundTasks(type: ConversationType, id: string): BackgroundTask[] {
    return this.backgroundTaskCoordinator.list(type, id);
  }

  readBackgroundTaskOutput(type: ConversationType, id: string, agentId: string, taskId: string) {
    return this.backgroundTaskCoordinator.readOutput(
      this.coreDeps(),
      type,
      id,
      agentId,
      taskId,
      this.backgroundTaskOpTimeoutMs,
    );
  }

  stopBackgroundTask(type: ConversationType, id: string, agentId: string, taskId: string) {
    return this.backgroundTaskCoordinator.stop(
      this.coreDeps(),
      type,
      id,
      agentId,
      taskId,
      this.backgroundTaskOpTimeoutMs,
    );
  }

  private notifySteerReady(key: string, runId: string): void {
    this.queue.notifySteerReady(key, runId, this.canSteer);
  }

  private handleBackgroundTurnOffer(
    sessionKey: string,
    runtimeKind: string,
    options?: BackgroundTurnOfferOptions,
  ): boolean {
    return offerBackgroundTurn({
      ...this.coreDeps(),
      backgroundCoordinator: this.backgroundCoordinator,
      bgTaskDeps: this.coreDeps(),
      shutdownSignal: this.shutdownAbort.signal,
      teamCoordinator: this.teamCoordinator,
      inFlightSteers: this.inFlightSteers,
      onSteerReady: (k, id) => this.notifySteerReady(k, id),
      onReleaseSlot: (k) => this.releaseRunSlot(k),
      reserveTimeoutMs: this.backgroundTurnReserveTimeoutMs,
      sessionKey,
      runtimeKind,
      options,
    });
  }

  private slotParams(): SlotCoordParams {
    return {
      activeRuns: this.activeRuns,
      backgroundCoordinator: this.backgroundCoordinator,
      teamCoordinator: this.teamCoordinator,
      inFlightSteers: this.inFlightSteers,
      queue: this.queue,
      lastTerminalStatus: this.lastTerminalStatus,
      isShuttingDown: () => this.shuttingDown,
      dispatchNextQueued: (k) => this.dispatchNextQueued(k),
    };
  }

  private isSlotOccupied(key: string): boolean {
    return isRunSlotOccupied(this.slotParams(), key);
  }

  private releaseRunSlot(key: string): void {
    releaseOrchestratorRunSlot(this.slotParams(), key);
  }

  private dispatchNextQueued(key: string): void {
    dispatchNextQueuedItem({
      key,
      isShuttingDown: () => this.shuttingDown,
      isSlotOccupied: (k) => this.isSlotOccupied(k),
      queue: this.queue,
      chat: this.chat,
      lastTerminalStatus: this.lastTerminalStatus,
      startRun: (k, msg, mem, extra) => this.startRun(k, msg, mem, extra),
    });
  }

  private enqueueExternal(
    message: Message,
    member: ResolvedConversationMember,
    extra?: RunDispatchExtra,
  ): { deliveredDirectly: boolean; queueId?: string } {
    return enqueueOrStartRun({
      message,
      member,
      extra,
      isSlotOccupied: (k) => this.isSlotOccupied(k),
      isShuttingDown: () => this.shuttingDown,
      activeRuns: this.activeRuns,
      queue: this.queue,
      isMessageSteerable,
      startRun: (k, msg, mem, ex) => this.startRun(k, msg, mem, ex),
    });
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
      executeAgentRun: (k, msg, mem, opts, sig) => this.execTracked(k, msg, mem, opts, sig),
      onReleaseSlot: (k) => this.releaseRunSlot(k),
      onSettleFailure: (k) => settleRunSlotAfterRunFailure(this.slotParams(), k),
    });
  }

  private execTracked(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options?: import("./orchestrator-runner.ts").TurnExecutionOptions,
    externalAbortSignal?: AbortSignal,
  ) {
    return runTrackedAgentExecution({
      ...this.coreDeps(),
      attachmentStorage: this.attachmentStorage,
      onSteerReady: (sk, id) => this.notifySteerReady(sk, id),
      isQueued: (id) => this.queue.isQueuedFor(key, id),
      onDispatchMention: (reply, targetMember, replyMetadata) => {
        const enq = this.enqueueExternal(reply, targetMember, { options: { replyMetadata } });
        if (enq.deliveredDirectly) this.queue.recordDeliveredMessage(reply.id);
      },
      key,
      message,
      member,
      options,
      externalAbortSignal,
    });
  }
}
