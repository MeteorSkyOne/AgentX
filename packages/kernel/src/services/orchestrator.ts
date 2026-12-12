import type { PluginEngine } from "@agentx/core";
import { type ConversationType, IdPrefix, type Message, newId } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  type ActiveRun,
  type ActiveRunView,
  buildActiveRunViews,
  buildPendingInputRequestViews,
  dispatchSlashCommand,
  isAgentEnabled,
  type PendingInputRequestView,
  type PendingQuestion,
  runKey,
  type SendMessageInput,
  selectTargetMembers,
} from "./orchestrator-helpers.ts";
import {
  PromptQueueManager,
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
  type QueuedPromptView,
} from "./orchestrator-queue.ts";
import { runAgentTurn } from "./orchestrator-runner.ts";
import {
  isQueuedPromptSteerable,
  performDeleteQueuedPrompt,
  performSteerQueuedPrompt,
} from "./orchestrator-steer.ts";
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
  private readonly shutdownAbort = new AbortController();
  private readonly steerTimeoutMs: number;
  private readonly steerGraceAfterRunEndMs: number;
  private shuttingDown = false;
  private dbClosed = false;

  constructor(deps: {
    engine: PluginEngine;
    chat: ChatService;
    runtimes: RuntimeRegistry;
    commands: CommandRegistry;
    steerTimeoutMs?: number;
    steerGraceAfterRunEndMs?: number;
  }) {
    this.engine = deps.engine;
    this.chat = deps.chat;
    this.runtimes = deps.runtimes;
    this.commands = deps.commands;
    this.steerTimeoutMs = deps.steerTimeoutMs ?? 10_000;
    this.steerGraceAfterRunEndMs = deps.steerGraceAfterRunEndMs ?? 500;
    this.queue = new PromptQueueManager(deps.engine);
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
    this.queue.clearAll("canceled");
  }

  async cancelAllRuns(timeoutMs = 300): Promise<number> {
    this.quiesce();
    let canceled = 0;
    const interrupts: Promise<void>[] = [];
    for (const run of this.activeRuns.values()) {
      run.abortController.abort(new Error("Kernel shutting down"));
      if (run.session?.interrupt) {
        interrupts.push(run.session.interrupt().catch(() => {}));
      }
      canceled++;
    }
    if (interrupts.length > 0) {
      await Promise.race([Promise.allSettled(interrupts), Bun.sleep(Math.max(10, timeoutMs))]);
    }
    return canceled;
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
    for (const member of targets) {
      this.enqueueExternal(message, member);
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
    const keyHint = this.queue
      .list(conversationType, conversationId, () => false)
      .find((q) => q.queueId === queueId.trim());
    const trackedKey = keyHint
      ? runKey(conversationType, conversationId, keyHint.agentId)
      : undefined;
    if (trackedKey) {
      this.inFlightSteers.set(trackedKey, (this.inFlightSteers.get(trackedKey) ?? 0) + 1);
    }

    const steerTask = performSteerQueuedPrompt({
      engine: this.engine,
      queue: this.queue,
      activeRuns: this.activeRuns,
      isShuttingDown: () => this.shuttingDown,
      shutdownSignal: this.shutdownAbort.signal,
      steerTimeoutMs: this.steerTimeoutMs,
      steerGraceAfterRunEndMs: this.steerGraceAfterRunEndMs,
      conversationType,
      conversationId,
      queueId,
    });

    const settledTracker = steerTask.then(
      () => {},
      () => {},
    );
    this.inFlightPromises.add(settledTracker);
    try {
      await steerTask;
    } finally {
      if (trackedKey) {
        const nextCount = (this.inFlightSteers.get(trackedKey) ?? 1) - 1;
        if (nextCount <= 0) this.inFlightSteers.delete(trackedKey);
        else this.inFlightSteers.set(trackedKey, nextCount);
        this.settleQueueAfterSteer(trackedKey);
      }
      this.inFlightPromises.delete(settledTracker);
    }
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
    const pending = this.pendingQuestions.get(questionId);
    if (
      !pending ||
      pending.conversationType !== conversationType ||
      pending.conversationId !== conversationId
    ) {
      throw new Error(`No pending input request "${questionId}"`);
    }
    if (pending.submitting) {
      throw new Error(`Input request "${questionId}" is already being submitted`);
    }

    pending.submitting = true;
    try {
      await pending.session.respondToInputRequest(pending.runtimeQuestionId, answer);
      this.pendingQuestions.delete(questionId);
    } catch (err) {
      pending.submitting = false;
      throw err;
    }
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
    const interrupts: Promise<void>[] = [];
    for (const run of targets) {
      run.abortController.abort(new Error("Canceled by user"));
      if (run.session?.interrupt) {
        interrupts.push(run.session.interrupt().catch(() => {}));
      }
    }
    if (interrupts.length > 0) {
      await Promise.race([Promise.allSettled(interrupts), Bun.sleep(1_000)]);
    }
    return targets.length;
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

  private notifySteerReady(key: string): void {
    this.queue.notifySteerReady(key, (item) =>
      isQueuedPromptSteerable(item, this.activeRuns.get(item.key), this.shuttingDown),
    );
  }

  private settleQueueAfterSteer(key: string): void {
    if (this.shuttingDown || this.activeRuns.has(key)) return;
    const lastStatus = this.lastTerminalStatus.get(key);
    if (lastStatus === "failed") {
      this.queue.clearKey(key, "canceled");
      if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
      return;
    }
    this.dispatchNextQueued(key);
  }

  private dispatchNextQueued(key: string): void {
    if (this.shuttingDown || this.activeRuns.has(key)) return;
    const next = this.queue.dequeueNext(key);
    if (!next) {
      if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
      return;
    }
    this.lastTerminalStatus.delete(key);
    this.startRun(key, next.message, next.member);
  }

  private enqueueExternal(message: Message, member: ResolvedConversationMember): void {
    const key = runKey(message.conversationType, message.conversationId, member.agent.id);
    if (
      this.activeRuns.has(key) ||
      this.queue.hasItems(key) ||
      (this.inFlightSteers.get(key) ?? 0) > 0
    ) {
      const canSteer = isQueuedPromptSteerable(
        {
          queueId: "",
          key,
          message,
          member,
          createdAt: 0,
          steering: false,
          canSteerNotified: false,
        },
        this.activeRuns.get(key),
        this.shuttingDown,
      );
      this.queue.enqueue(key, message, member, canSteer);
      return;
    }
    this.startRun(key, message, member);
  }

  private startRun(key: string, message: Message, member: ResolvedConversationMember): void {
    this.lastTerminalStatus.delete(key);
    this.queue.recordDeliveredMessage(message.id);
    let terminalStatus: "completed" | "canceled" | "failed" = "failed";
    const task = this.executeAgentRun(key, message, member)
      .then((status) => {
        terminalStatus = status;
      })
      .finally(() => {
        this.inFlightPromises.delete(task);
        if (this.shuttingDown) return;
        this.lastTerminalStatus.set(key, terminalStatus);
        if (terminalStatus === "failed") {
          this.queue.clearKey(key, "canceled");
          if (!this.queue.hasItems(key)) this.lastTerminalStatus.delete(key);
          return;
        }
        this.dispatchNextQueued(key);
      });
    this.inFlightPromises.add(task);
  }

  private async executeAgentRun(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
  ): Promise<"completed" | "canceled" | "failed"> {
    const runId = newId(IdPrefix.run);
    const activeRun: ActiveRun = {
      runId,
      agentId: member.agent.id,
      orgId: message.orgId,
      messageId: message.id,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      text: "",
      thinking: "",
      process: [],
      abortController: new AbortController(),
      runEndedAbort: new AbortController(),
      terminalEmitted: false,
    };
    this.activeRuns.set(key, activeRun);

    try {
      await runAgentTurn(
        {
          engine: this.engine,
          chat: this.chat,
          runtimes: this.runtimes,
          pendingQuestions: this.pendingQuestions,
          isDbClosed: () => this.dbClosed,
          onSteerReady: (k) => this.notifySteerReady(k),
        },
        key,
        message,
        member,
        activeRun,
      );
      return activeRun.terminalStatus ?? "failed";
    } finally {
      if (!activeRun.runEndedAbort.signal.aborted) {
        activeRun.runEndedAbort.abort(new Error("Active run ended"));
      }
      this.activeRuns.delete(key);
      for (const [qId, pending] of Array.from(this.pendingQuestions.entries())) {
        if (pending.runId === runId) {
          this.pendingQuestions.delete(qId);
        }
      }
    }
  }
}
