import type { PluginEngine } from "@agentx/core";
import { type ConversationType, RuntimeSteerUncertainError } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ActiveRun } from "./orchestrator-helpers.ts";
import {
  type PromptQueueManager,
  type QueuedPrompt,
  QueuedPromptNotSteerableError,
} from "./orchestrator-queue.ts";

export function isQueuedPromptSteerable(
  item: QueuedPrompt,
  activeRun: ActiveRun | undefined,
  shuttingDown: boolean,
): boolean {
  if (shuttingDown || item.steering || item.message.attachments.length > 0) return false;
  const session = activeRun?.session;
  if (
    !activeRun ||
    !session?.steer ||
    activeRun.abortController.signal.aborted ||
    activeRun.terminalEmitted ||
    !session.isAlive()
  ) {
    return false;
  }
  return session.canSteer ? session.canSteer() : true;
}

export async function performSteerQueuedPrompt(params: {
  engine: PluginEngine;
  queue: PromptQueueManager;
  activeRuns: Map<string, ActiveRun>;
  isShuttingDown: () => boolean;
  shutdownSignal: AbortSignal;
  steerTimeoutMs: number;
  steerGraceAfterRunEndMs: number;
  conversationType: ConversationType;
  conversationId: string;
  queueId: string;
}): Promise<void> {
  const {
    engine,
    queue,
    activeRuns,
    isShuttingDown,
    shutdownSignal,
    steerTimeoutMs,
    steerGraceAfterRunEndMs,
    conversationType,
    conversationId,
    queueId,
  } = params;

  if (isShuttingDown()) {
    throw new Error("Orchestrator is shutting down; refusing steer");
  }
  const item = queue.beginSteer(conversationType, conversationId, queueId);
  const key = item.key;

  let steerDispatched = false;
  let targetSession: ActiveRun["session"];
  const steerAbort = new AbortController();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let runEndedSignal: AbortSignal | undefined;

  const onShutdown = () => {
    if (!steerAbort.signal.aborted) {
      steerAbort.abort(new Error("Orchestrator shutting down during steer"));
    }
  };
  const onRunEnded = () => {
    if (steerAbort.signal.aborted || graceTimer !== undefined) return;
    const graceMs = Math.max(10, Math.min(steerTimeoutMs, steerGraceAfterRunEndMs));
    graceTimer = setTimeout(() => {
      if (!steerAbort.signal.aborted) {
        steerAbort.abort(new Error("Active run ended before steer acknowledgment"));
      }
    }, graceMs);
    graceTimer.unref?.();
  };

  try {
    if (item.message.attachments.length > 0) {
      throw new QueuedPromptNotSteerableError("Queued prompts with attachments cannot be steered");
    }
    const activeRun = activeRuns.get(key);
    const session = activeRun?.session;
    if (
      !activeRun ||
      !session?.steer ||
      activeRun.abortController.signal.aborted ||
      activeRun.terminalEmitted ||
      !session.isAlive() ||
      (session.canSteer && !session.canSteer())
    ) {
      throw new QueuedPromptNotSteerableError(
        `Active run for agent "${item.member.agent.handle}" is not currently steerable`,
      );
    }

    const targetRunId = activeRun.runId;
    const promptCtx = await engine.hooks.run("prompt.beforeBuild", {
      orgId: item.message.orgId,
      conversationType: item.message.conversationType,
      conversationId: item.message.conversationId,
      agentId: item.member.agent.id,
      prompt: item.message.body,
      systemPrompt: item.member.agent.systemPrompt,
    });

    const currentRun = activeRuns.get(key);
    if (
      isShuttingDown() ||
      !currentRun ||
      currentRun.runId !== targetRunId ||
      currentRun.session !== session ||
      currentRun.abortController.signal.aborted ||
      currentRun.terminalEmitted ||
      !session.isAlive() ||
      (session.canSteer && !session.canSteer())
    ) {
      throw new QueuedPromptNotSteerableError("Active run ended before steer could be delivered");
    }

    targetSession = session;
    runEndedSignal = currentRun.runEndedAbort.signal;
    if (shutdownSignal.aborted) {
      onShutdown();
    } else {
      shutdownSignal.addEventListener("abort", onShutdown, { once: true });
    }
    if (runEndedSignal.aborted) {
      onRunEnded();
    } else {
      runEndedSignal.addEventListener("abort", onRunEnded, { once: true });
    }
    if (steerTimeoutMs > 0) {
      hardTimer = setTimeout(() => {
        if (!steerAbort.signal.aborted) {
          steerAbort.abort(new Error(`Steer timed out after ${steerTimeoutMs}ms`));
        }
      }, steerTimeoutMs);
      hardTimer.unref?.();
    }

    steerDispatched = true;
    await session.steer({ prompt: promptCtx.prompt, attachments: [] }, steerAbort.signal);

    queue.recordDeliveredMessage(item.message.id);
    queue.completeSteer(item.queueId);
  } catch (err) {
    const deliveryUnknown =
      err instanceof RuntimeSteerUncertainError || (steerDispatched && steerAbort.signal.aborted);
    if (deliveryUnknown) {
      // Delivery outcome is unknown after writing steer RPC: preserve message, DO NOT re-execute
      // automatically (avoids duplicate side effects), close/recycle session, and advance next item.
      queue.recordDeliveredMessage(item.message.id);
      queue.removeUncertainSteer(item.queueId);
      if (targetSession?.isAlive()) {
        await targetSession.close().catch(() => {});
      }
    } else {
      queue.abortSteer(item.queueId);
    }
    throw err;
  } finally {
    if (hardTimer !== undefined) clearTimeout(hardTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    shutdownSignal.removeEventListener("abort", onShutdown);
    runEndedSignal?.removeEventListener("abort", onRunEnded);
  }
}

export async function performDeleteQueuedPrompt(params: {
  engine: PluginEngine;
  chat: ChatService;
  queue: PromptQueueManager;
  activeRuns: Map<string, ActiveRun>;
  isDbClosed: () => boolean;
  conversationType: ConversationType;
  conversationId: string;
  queueId: string;
}): Promise<void> {
  const { engine, chat, queue, activeRuns, isDbClosed, conversationType, conversationId, queueId } =
    params;
  const removed = queue.deleteById(conversationType, conversationId, queueId);
  if (isDbClosed()) return;

  const msgId = removed.message.id;
  if (queue.isMessageDelivered(msgId)) return;
  if (queue.hasMessageReference(msgId)) return;
  for (const run of activeRuns.values()) {
    if (run.messageId === msgId) return;
  }
  if (chat.hasRepliesToMessage(msgId)) return;

  chat.deleteMessage(msgId);
  await engine.events.emit("message.deleted", {
    orgId: removed.message.orgId,
    conversationType: removed.message.conversationType,
    conversationId: removed.message.conversationId,
    messageId: msgId,
  });
}
