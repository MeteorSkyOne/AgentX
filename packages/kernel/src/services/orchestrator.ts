import type { Disposer, PluginEngine } from "@agentx/core";
import type { ConversationType, Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { BackgroundTurnCoordinator } from "./orchestrator-background.ts";
import {
  type ActiveRun,
  type ActiveRunView,
  buildActiveRunViews,
  buildPendingInputRequestViews,
  cancelRunTargets,
  dispatchSlashCommand,
  isAgentEnabled,
  type PendingInputRequestView,
  type PendingQuestion,
  runKey,
  runTrackedAgentExecution,
  type SendMessageInput,
  selectTargetMembers,
  submitInputRequestAnswer,
} from "./orchestrator-helpers.ts";
import {
  PromptQueueManager,
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
  type QueuedPromptView,
} from "./orchestrator-queue.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import {
  isMessageSteerable,
  isQueuedPromptSteerable,
  performDeleteQueuedPrompt,
  runTrackedSteerQueuedPrompt,
} from "./orchestrator-steer.ts";
import { launchDiscussTeam, TeamCoordinator } from "./orchestrator-team-coordinator.ts";
import { parseDiscussCommand } from "./orchestrator-team-protocol.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export {
  type ActiveRunView,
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
  private readonly shutdownAbort = new AbortController();
  private readonly steerTimeoutMs: number;
  private readonly steerGraceAfterRunEndMs: number;
  private readonly backgroundTurnReserveTimeoutMs: number;
  private backgroundHandlerDisposer?: Disposer;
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
  }) {
    this.engine = deps.engine;
    this.chat = deps.chat;
    this.runtimes = deps.runtimes;
    this.commands = deps.commands;
    this.steerTimeoutMs = deps.steerTimeoutMs ?? 10_000;
    this.steerGraceAfterRunEndMs = deps.steerGraceAfterRunEndMs ?? 500;
    this.backgroundTurnReserveTimeoutMs = deps.backgroundTurnReserveTimeoutMs ?? 10_000;
    this.queue = new PromptQueueManager(deps.engine);
    this.backgroundHandlerDisposer = this.runtimes.setBackgroundTurnHandler((key, kind) =>
      this.handleBackgroundTurnOffer(key, kind),
    );
  }

  /** Marks SQLite closed during shutdown so late-settling tasks never touch a closed DB. */
  markDatabaseClosed(): void {
    this.dbClosed = true;
  }

  /** Stops accepting new runs and cancels queued prompts while letting active runs drain. */
  quiesce(): void {
    this.shuttingDown = true;
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("Orchestrator shutting down"));
    }
    this.lastTerminalStatus.clear();
    this.backgroundHandlerDisposer?.();
    this.backgroundHandlerDisposer = undefined;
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

  async sendMessage(input: SendMessageInput): Promise<Message> {
    if (this.shuttingDown) {
      throw new Error("Orchestrator is shutting down; refusing new message");
    }

    const beforeSend = await this.engine.hooks.run("message.beforeSend", {
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderId: input.senderId,
      body: input.body,
    });

    const trimmed = beforeSend.body.trim();
    const discuss = parseDiscussCommand(beforeSend.body);
    if (discuss.isDiscuss) {
      return launchDiscussTeam({
        engine: this.engine,
        chat: this.chat,
        teamCoordinator: this.teamCoordinator,
        inFlightPromises: this.inFlightPromises,
        shutdownSignal: this.shutdownAbort.signal,
        isShuttingDown: () => this.shuttingDown,
        isSlotBusy: (k) =>
          this.activeRuns.has(k) ||
          this.backgroundCoordinator.isSlotReserved(k) ||
          (this.inFlightSteers.get(k) ?? 0) > 0,
        onBeforeStart: (k, msgId) => {
          this.lastTerminalStatus.delete(k);
          this.queue.recordDeliveredMessage(msgId);
        },
        onReleaseSlot: (k) => this.releaseRunSlot(k),
        executeRun: (k, msg, member, opts, sig) => this.executeAgentRun(k, msg, member, opts, sig),
        input,
        targetHandles: discuss.targetHandles,
        prompt: discuss.prompt,
        startsOnNewLine: discuss.startsOnNewLine,
      });
    }
    if (trimmed.startsWith("/")) {
      const cmdResult = await dispatchSlashCommand({
        engine: this.engine,
        chat: this.chat,
        commands: this.commands,
        input,
        trimmed,
      });
      if (cmdResult) return cmdResult;
    }

    const message = this.chat.createMessage({
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderType: "user",
      senderId: input.senderId,
      body: beforeSend.body,
      replyToId: input.replyToId ?? null,
    });

    await this.engine.events.emit("message.created", {
      orgId: message.orgId,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      message,
    });

    const members = this.chat
      .resolveConversationMembers(input.conversationType, input.conversationId)
      .filter((m) => isAgentEnabled(m.agent));

    const targets = selectTargetMembers(members, beforeSend.body);
    let deliveredDirectly = false;
    for (const member of targets) {
      if (this.enqueueExternal(message, member)) {
        deliveredDirectly = true;
      }
    }
    if (deliveredDirectly) {
      this.queue.recordDeliveredMessage(message.id);
    }

    return message;
  }

  listActiveRuns(conversationType: ConversationType, conversationId: string): ActiveRunView[] {
    return buildActiveRunViews(this.activeRuns, conversationType, conversationId);
  }

  listPendingInputRequests(
    conversationType: ConversationType,
    conversationId: string,
  ): PendingInputRequestView[] {
    return buildPendingInputRequestViews(this.pendingQuestions, conversationType, conversationId);
  }

  listQueuedPrompts(
    conversationType: ConversationType,
    conversationId: string,
  ): QueuedPromptView[] {
    return this.queue.list(conversationType, conversationId, (item) =>
      isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown),
    );
  }

  async steerQueuedPrompt(
    conversationType: ConversationType,
    conversationId: string,
    queueId: string,
  ): Promise<void> {
    await runTrackedSteerQueuedPrompt({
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
      conversationType,
      conversationId,
      queueId,
    });
  }

  async deleteQueuedPrompt(
    conversationType: ConversationType,
    conversationId: string,
    queueId: string,
  ): Promise<void> {
    await performDeleteQueuedPrompt({
      engine: this.engine,
      chat: this.chat,
      queue: this.queue,
      activeRuns: this.activeRuns,
      isDbClosed: () => this.dbClosed,
      conversationType,
      conversationId,
      queueId,
    });
  }

  async respondToInputRequest(
    conversationType: ConversationType,
    conversationId: string,
    questionId: string,
    answer: string,
  ): Promise<void> {
    await submitInputRequestAnswer(
      this.pendingQuestions,
      conversationType,
      conversationId,
      questionId,
      answer,
    );
  }

  async cancelRun(
    conversationType: ConversationType,
    conversationId: string,
    agentId?: string,
  ): Promise<number> {
    // Snapshot ONLY runs already active when cancel is invoked so newly-dispatched queued runs
    // started during an async interrupt() never get swept into the same cancel call.
    const targets = Array.from(this.activeRuns.values()).filter(
      (run) =>
        run.conversationType === conversationType &&
        run.conversationId === conversationId &&
        (!agentId || run.agentId === agentId),
    );
    this.backgroundCoordinator.cancelMatching(conversationType, conversationId, agentId);
    if (!agentId) {
      this.teamCoordinator.abortConversation(conversationType, conversationId);
    }
    return cancelRunTargets(targets, "Canceled by user", 1_000);
  }

  async waitForIdle(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightPromises.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const snapshot = Array.from(this.inFlightPromises);
      await Promise.race([Promise.allSettled(snapshot), Bun.sleep(remaining)]);
    }
    return true;
  }

  private notifySteerReady(key: string, runId: string): void {
    this.queue.notifySteerReady(key, runId, (item) =>
      isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown),
    );
  }

  private handleBackgroundTurnOffer(sessionKey: string, runtimeKind: string): boolean {
    return this.backgroundCoordinator.tryOffer(
      {
        engine: this.engine,
        chat: this.chat,
        runtimes: this.runtimes,
        activeRuns: this.activeRuns,
        pendingQuestions: this.pendingQuestions,
        inFlightPromises: this.inFlightPromises,
        shutdownSignal: this.shutdownAbort.signal,
        isShuttingDown: () => this.shuttingDown,
        isDbClosed: () => this.dbClosed,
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

  private settleQueueAfterSteer(key: string): void {
    if (this.shuttingDown || this.activeRuns.has(key) || (this.inFlightSteers.get(key) ?? 0) > 0) {
      return;
    }
    const lastStatus = this.lastTerminalStatus.get(key);
    if (lastStatus === "failed") {
      this.queue.clearKey(key, "canceled");
      if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
      if (this.backgroundCoordinator.tryWakeNextWaiter(key)) return;
      this.teamCoordinator.tryWakeNextWaiter(key);
      return;
    }
    this.releaseRunSlot(key);
  }

  private dispatchNextQueued(key: string): void {
    if (this.shuttingDown || this.isSlotOccupied(key)) return;
    const next = this.queue.dequeueNext(key);
    if (!next) {
      if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
      return;
    }
    this.lastTerminalStatus.delete(key);
    this.startRun(key, next.message, next.member);
  }

  private enqueueExternal(message: Message, member: ResolvedConversationMember): boolean {
    const key = runKey(message.conversationType, message.conversationId, member.agent.id);
    if (this.isSlotOccupied(key) || this.queue.hasItems(key)) {
      const activeRun = this.activeRuns.get(key);
      const canSteer = isMessageSteerable(message, activeRun, this.shuttingDown);
      this.queue.enqueue(key, message, member, canSteer, activeRun?.runId);
      return false;
    }
    this.startRun(key, message, member);
    return true;
  }

  private startRun(key: string, message: Message, member: ResolvedConversationMember): void {
    this.lastTerminalStatus.delete(key);
    this.queue.recordDeliveredMessage(message.id);
    let effectiveStatus: "completed" | "canceled" | "failed" = "failed";
    const task = this.executeAgentRun(key, message, member)
      .then((res) => {
        effectiveStatus = res.status;
      })
      .finally(() => {
        this.inFlightPromises.delete(task);
        if (this.shuttingDown) return;
        this.lastTerminalStatus.set(key, effectiveStatus);
        // Defer queue clear/dispatch while a steer is still in flight so we neither start a new
        // turn before an uncertain steer recycles the subprocess nor wipe queued items prematurely.
        if ((this.inFlightSteers.get(key) ?? 0) > 0) return;
        if (effectiveStatus === "failed") {
          this.queue.clearKey(key, "canceled");
          if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
          if (this.backgroundCoordinator.tryWakeNextWaiter(key)) return;
          this.teamCoordinator.tryWakeNextWaiter(key);
          return;
        }
        this.releaseRunSlot(key);
      });
    this.inFlightPromises.add(task);
  }

  private executeAgentRun(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options?: TurnExecutionOptions,
    externalAbortSignal?: AbortSignal,
  ): Promise<{ status: "completed" | "canceled" | "failed"; messageId?: string; body: string }> {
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
