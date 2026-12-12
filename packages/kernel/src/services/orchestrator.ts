import type { PluginEngine } from "@agentx/core";
import {
  type Agent,
  type AgentSessionHandle,
  type ConversationType,
  IdPrefix,
  type Message,
  newId,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export interface SendMessageInput {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  body: string;
  replyToId?: string | null;
}

interface PendingQuestion {
  session: AgentSessionHandle;
  agentId: string;
  runId: string;
}

interface QueuedPrompt {
  queueId: string;
  message: Message;
  agent: Agent;
}

interface ActiveRun {
  runId: string;
  agentId: string;
  abortController: AbortController;
  session?: AgentSessionHandle;
}

const MENTION_RE = /(?:^|\s)@([a-z0-9][a-z0-9_-]*)/gi;

export class OrchestratorService {
  private readonly engine: PluginEngine;
  private readonly chat: ChatService;
  private readonly runtimes: RuntimeRegistry;
  private readonly commands: CommandRegistry;

  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly inFlightPromises = new Set<Promise<void>>();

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

  async sendMessage(input: SendMessageInput): Promise<Message> {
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

    await this.engine.events.emit("message.created", { message });

    const members = this.chat
      .resolveConversationAgents(input.conversationType, input.conversationId)
      .filter((a) => a.flags.enabled);

    const targets = selectTargetAgents(members, beforeSend.body);
    for (const agent of targets) {
      this.enqueueOrDispatch(message, agent);
    }

    return message;
  }

  async respondToInputRequest(
    conversationType: ConversationType,
    conversationId: string,
    questionId: string,
    answer: string,
  ): Promise<void> {
    const key = questionKey(conversationType, conversationId, questionId);
    const pending = this.pendingQuestions.get(key);
    if (!pending) {
      throw new Error(`No pending input request "${questionId}"`);
    }
    this.pendingQuestions.delete(key);
    await pending.session.respondToInputRequest(questionId, answer);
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
        await run.session.interrupt();
      }
      canceled++;
    }
    return canceled;
  }

  async waitForIdle(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightPromises.size > 0 && Date.now() < deadline) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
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
    await this.engine.events.emit("message.created", { message: reply });
    return reply;
  }

  private enqueueOrDispatch(message: Message, agent: Agent): void {
    const key = runKey(message.conversationType, message.conversationId, agent.id);
    if (this.activeRuns.has(key)) {
      const queueId = newId(IdPrefix.queue);
      const list = this.queues.get(key) ?? [];
      list.push({ queueId, message, agent });
      this.queues.set(key, list);
      void this.engine.events.emit("queue.added", {
        queueId,
        messageId: message.id,
        agentId: agent.id,
        body: message.body,
        canSteer: false,
        createdAt: Date.now(),
      });
      return;
    }

    const task = this.executeAgentRun(key, message, agent).finally(() => {
      this.inFlightPromises.delete(task);
      const queued = this.queues.get(key);
      if (queued && queued.length > 0) {
        const next = queued.shift();
        if (queued.length === 0) this.queues.delete(key);
        if (next) {
          void this.engine.events.emit("queue.removed", {
            queueId: next.queueId,
            status: "dispatched",
          });
          this.enqueueOrDispatch(next.message, next.agent);
        }
      }
    });
    this.inFlightPromises.add(task);
  }

  private async executeAgentRun(key: string, message: Message, agent: Agent): Promise<void> {
    const runId = newId(IdPrefix.run);
    const abortController = new AbortController();
    const activeRun: ActiveRun = { runId, agentId: agent.id, abortController };
    this.activeRuns.set(key, activeRun);

    try {
      const runtime = this.runtimes.get(agent.kind);
      if (!runtime) {
        throw new Error(`No runtime registered for agent kind "${agent.kind}"`);
      }

      const workspace = this.chat.getWorkspace(agent.defaultWorkspaceId ?? agent.configWorkspaceId);
      const promptCtx = await this.engine.hooks.run("prompt.beforeBuild", {
        orgId: message.orgId,
        conversationType: message.conversationType,
        conversationId: message.conversationId,
        agentId: agent.id,
        prompt: message.body,
        systemPrompt: agent.systemPrompt,
      });

      await this.engine.hooks.run("run.beforeStart", {
        runId,
        agentId: agent.id,
        kind: agent.kind,
        model: agent.model,
      });

      await this.engine.events.emit("run.started", { runId, agentId: agent.id });

      const session = await runtime.startSession(
        {
          agentId: agent.id,
          workspacePath: workspace?.path ?? process.cwd(),
          model: agent.model,
          effort: agent.effort,
          systemPrompt: promptCtx.systemPrompt,
          systemPromptMode: agent.systemPromptMode,
          permissionMode: agent.flags.yoloMode ? "bypassPermissions" : "acceptEdits",
          fastMode: agent.flags.fastMode,
          yoloMode: agent.flags.yoloMode,
          env: agent.env,
          sessionKey: key,
          runtimeConfig: agent.runtimeConfig,
        },
        abortController.signal,
      );
      activeRun.session = session;

      let accumulated = "";
      let lastGoal: unknown;
      let lastPlan: unknown;

      const sendPromise = session.send(
        { prompt: promptCtx.prompt, attachments: [] },
        abortController.signal,
      );

      for await (const ev of session.events()) {
        if (ev.type === "delta") {
          if (ev.clearText) accumulated = "";
          accumulated += ev.text;
          await this.engine.events.emit("run.delta", {
            runId,
            agentId: agent.id,
            text: ev.text,
            thinking: ev.thinking,
            process: ev.process,
            clearText: ev.clearText,
          });
          if (ev.goal || ev.plan) {
            if (ev.goal) lastGoal = ev.goal;
            if (ev.plan) lastPlan = ev.plan;
            await this.engine.events.emit("run.progress", {
              runId,
              agentId: agent.id,
              goal: ev.goal,
              plan: ev.plan,
            });
          }
        } else if (ev.type === "input_request") {
          const hookOut = await this.engine.hooks.run("inputRequest.beforeAsk", {
            runId,
            agentId: agent.id,
            request: ev.request,
            autoAnswer: undefined as string | undefined,
          });
          if (hookOut.autoAnswer !== undefined) {
            await session.respondToInputRequest(ev.request.questionId, hookOut.autoAnswer);
          } else {
            const qKey = questionKey(
              message.conversationType,
              message.conversationId,
              ev.request.questionId,
            );
            this.pendingQuestions.set(qKey, { session, agentId: agent.id, runId });
            await this.engine.events.emit("run.input_request", {
              runId,
              agentId: agent.id,
              questionId: ev.request.questionId,
              question: ev.request.question,
              options: ev.request.options,
            });
          }
        } else if (ev.type === "completed") {
          const finalBody = ev.text ?? accumulated;
          const reply = this.chat.createMessage({
            orgId: message.orgId,
            conversationType: message.conversationType,
            conversationId: message.conversationId,
            senderType: "agent",
            senderId: agent.id,
            body: finalBody,
            replyToId: message.id,
            metadata: {
              runId,
              usage: ev.usage,
              goal: ev.goal ?? lastGoal,
              plan: ev.plan ?? lastPlan,
            },
          });
          await this.engine.events.emit("message.created", { message: reply });
          await this.engine.events.emit("run.completed", {
            runId,
            agentId: agent.id,
            messageId: reply.id,
          });
        } else if (ev.type === "canceled") {
          await this.engine.events.emit("run.canceled", { runId, agentId: agent.id });
        } else if (ev.type === "failed") {
          await this.engine.events.emit("run.failed", {
            runId,
            agentId: agent.id,
            error: ev.error,
            persisted: false,
          });
        }
      }

      await sendPromise;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.engine.events.emit("run.failed", {
        runId,
        agentId: agent.id,
        error: errorMsg,
        persisted: false,
      });
    } finally {
      this.activeRuns.delete(key);
      for (const [qKey, pending] of Array.from(this.pendingQuestions.entries())) {
        if (pending.runId === runId) {
          this.pendingQuestions.delete(qKey);
        }
      }
    }
  }
}

function selectTargetAgents(members: Agent[], body: string): Agent[] {
  if (members.length === 0) return [];
  const mentioned = new Set<string>();
  for (const match of body.matchAll(MENTION_RE)) {
    const handle = match[1]?.toLowerCase();
    if (handle) mentioned.add(handle);
  }
  if (mentioned.size === 0) return members;
  const matched = members.filter((a) => mentioned.has(a.handle.toLowerCase()));
  return matched.length > 0 ? matched : members;
}

function runKey(type: ConversationType, id: string, agentId: string): string {
  return `${type}:${id}:${agentId}`;
}

function questionKey(type: ConversationType, id: string, questionId: string): string {
  return `${type}:${id}:${questionId}`;
}
