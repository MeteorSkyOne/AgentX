import type { PluginEngine } from "@agentx/core";
import { type ConversationType, IdPrefix, type Message, newId } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  type ActiveRun,
  type ActiveRunView,
  isAgentEnabled,
  type PendingInputRequestView,
  type PendingQuestion,
  type QueuedPrompt,
  runKey,
  type SendMessageInput,
  selectTargetMembers,
} from "./orchestrator-helpers.ts";
import { runAgentTurn } from "./orchestrator-runner.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export type { ActiveRunView, PendingInputRequestView, SendMessageInput };

export class OrchestratorService {
  private readonly engine: PluginEngine;
  private readonly chat: ChatService;
  private readonly runtimes: RuntimeRegistry;
  private readonly commands: CommandRegistry;

  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private shuttingDown = false;
  private dbClosed = false;

  constructor(deps: {
    engine: PluginEngine;
    chat: ChatService;
    runtimes: RuntimeRegistry;
    commands: CommandRegistry;
  }) {
    this.engine = deps.engine;
    this.chat = deps.chat;
    this.runtimes = deps.runtimes;
    this.commands = deps.commands;
  }

  /** Marks SQLite closed during shutdown so late-settling tasks never touch a closed DB. */
  markDatabaseClosed(): void {
    this.dbClosed = true;
  }

  /** Stops accepting new runs and cancels queued prompts while letting active runs drain. */
  quiesce(): void {
    this.shuttingDown = true;
    for (const [key, queued] of Array.from(this.queues.entries())) {
      this.queues.delete(key);
      for (const item of queued) {
        void this.engine.events.emit("queue.removed", {
          orgId: item.message.orgId,
          conversationType: item.message.conversationType,
          conversationId: item.message.conversationId,
          queueId: item.queueId,
          status: "canceled",
        });
      }
    }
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
      const cmdResult = await this.tryDispatchCommand(input, trimmed);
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
      this.enqueueOrDispatch(message, member);
    }

    return message;
  }

  listActiveRuns(conversationType: ConversationType, conversationId: string): ActiveRunView[] {
    const result: ActiveRunView[] = [];
    for (const run of this.activeRuns.values()) {
      if (run.conversationType === conversationType && run.conversationId === conversationId) {
        result.push({
          runId: run.runId,
          agentId: run.agentId,
          conversationType: run.conversationType,
          conversationId: run.conversationId,
          text: run.text,
          thinking: run.thinking,
          process: [...run.process],
          goal: run.goal,
          plan: run.plan,
        });
      }
    }
    return result;
  }

  listPendingInputRequests(
    conversationType: ConversationType,
    conversationId: string,
  ): PendingInputRequestView[] {
    const result: PendingInputRequestView[] = [];
    for (const pending of this.pendingQuestions.values()) {
      if (
        pending.conversationType === conversationType &&
        pending.conversationId === conversationId
      ) {
        result.push({
          questionId: pending.questionId,
          runId: pending.runId,
          agentId: pending.agentId,
          conversationType: pending.conversationType,
          conversationId: pending.conversationId,
          question: pending.question,
          options: pending.options,
          createdAt: pending.createdAt,
        });
      }
    }
    return result;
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
    let canceled = 0;
    for (const [key, run] of this.activeRuns.entries()) {
      if (!key.startsWith(`${conversationType}:${conversationId}:`)) continue;
      if (agentId && run.agentId !== agentId) continue;
      run.abortController.abort(new Error("Canceled by user"));
      if (run.session?.interrupt) {
        await run.session.interrupt().catch(() => {});
      }
      canceled++;
    }
    return canceled;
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

  private async tryDispatchCommand(
    input: SendMessageInput,
    trimmed: string,
  ): Promise<Message | null> {
    const parts = trimmed.slice(1).split(/\s+/);
    const name = parts[0]?.toLowerCase();
    if (!name) return null;

    const cmd = this.commands.get(name);
    if (!cmd) return null;

    const targetHandles: string[] = [];
    const argParts: string[] = [];
    for (const part of parts.slice(1)) {
      if (part.startsWith("@") && part.length > 1) {
        targetHandles.push(part.slice(1).toLowerCase());
      } else {
        argParts.push(part);
      }
    }

    const result = await cmd.execute({
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderId: input.senderId,
      rawArgs: argParts.join(" "),
      targetHandles,
    });

    const reply = this.chat.createMessage({
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderType: "system",
      senderId: cmd.pluginId,
      kind: "event",
      body: result.body,
      metadata: { command: name, ...(result.metadata ?? {}) },
    });
    await this.engine.events.emit("message.created", {
      orgId: reply.orgId,
      conversationType: reply.conversationType,
      conversationId: reply.conversationId,
      message: reply,
    });
    return reply;
  }

  private enqueueOrDispatch(message: Message, member: ResolvedConversationMember): void {
    const agent = member.agent;
    const key = runKey(message.conversationType, message.conversationId, agent.id);
    if (this.activeRuns.has(key)) {
      const queueId = newId(IdPrefix.queue);
      const list = this.queues.get(key) ?? [];
      list.push({ queueId, message, member });
      this.queues.set(key, list);
      void this.engine.events.emit("queue.added", {
        orgId: message.orgId,
        conversationType: message.conversationType,
        conversationId: message.conversationId,
        queueId,
        messageId: message.id,
        agentId: agent.id,
        body: message.body,
        canSteer: false,
        createdAt: Date.now(),
      });
      return;
    }

    const task = this.executeAgentRun(key, message, member).finally(() => {
      this.inFlightPromises.delete(task);
      if (this.shuttingDown) return;
      const queued = this.queues.get(key);
      if (queued && queued.length > 0) {
        const next = queued.shift();
        if (queued.length === 0) this.queues.delete(key);
        if (next) {
          void this.engine.events.emit("queue.removed", {
            orgId: next.message.orgId,
            conversationType: next.message.conversationType,
            conversationId: next.message.conversationId,
            queueId: next.queueId,
            status: "dispatched",
          });
          this.enqueueOrDispatch(next.message, next.member);
        }
      }
    });
    this.inFlightPromises.add(task);
  }

  private async executeAgentRun(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
  ): Promise<void> {
    const runId = newId(IdPrefix.run);
    const activeRun: ActiveRun = {
      runId,
      agentId: member.agent.id,
      orgId: message.orgId,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      text: "",
      thinking: "",
      process: [],
      abortController: new AbortController(),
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
        },
        key,
        message,
        member,
        activeRun,
      );
    } finally {
      this.activeRuns.delete(key);
      for (const [qId, pending] of Array.from(this.pendingQuestions.entries())) {
        if (pending.runId === runId) {
          this.pendingQuestions.delete(qId);
        }
      }
    }
  }
}
