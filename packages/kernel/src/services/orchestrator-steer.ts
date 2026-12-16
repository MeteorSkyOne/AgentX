import type { PluginEngine } from "@agentx/core";
import { type ConversationType, type Message, RuntimeSteerUncertainError } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import { buildPromptWithReplyReference, groupAddress } from "./orchestrator-context.ts";
import type { ActiveRun } from "./orchestrator-helpers.ts";
import { runKey } from "./orchestrator-helpers.ts";
import {
  type PromptQueueManager,
  type QueuedPrompt,
  QueuedPromptNotSteerableError,
} from "./orchestrator-queue.ts";

export function isMessageSteerable(
  message: Message,
  activeRun: ActiveRun | undefined,
  shuttingDown: boolean,
): boolean {
  if (shuttingDown || message.attachments.length > 0) return false;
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

export function isQueuedPromptSteerable(
  item: QueuedPrompt,
  activeRun: ActiveRun | undefined,
  shuttingDown: boolean,
): boolean {
  return (
    item.allowSteer && !item.steering && isMessageSteerable(item.message, activeRun, shuttingDown)
  );
}

export async function performSteerQueuedPrompt(params: {
  engine: PluginEngine;
  chat: ChatService;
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
    chat,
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
  let targetRun: ActiveRun | undefined;
  let targetSession: ActiveRun["session"];
  const steerAbort = new AbortController();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let runEndedSignal: AbortSignal | undefined;
  const settleGraceMs = Math.min(300, Math.max(120, steerGraceAfterRunEndMs));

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
    if (!item.allowSteer) {
      throw new QueuedPromptNotSteerableError(
        `Queued prompt "${item.queueId}" does not allow steering`,
      );
    }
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

    targetRun = currentRun;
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
          // Mark BEFORE aborting so the subprocess recycle triggered by steerAbort is NEVER
          // misclassified as a normal run.failed that wipes subsequent queued prompts.
          if (targetRun && !targetRun.terminalEmitted) {
            targetRun.recycledForSteerRecovery = true;
          }
          steerAbort.abort(new Error(`Steer timed out after ${steerTimeoutMs}ms`));
        }
      }, steerTimeoutMs);
      hardTimer.unref?.();
    }

    const address = groupAddress(chat, item.message, item.member.agent.handle);
    const task =
      address && promptCtx.prompt === item.message.body ? address.prompt : promptCtx.prompt;
    const effectivePrompt = buildPromptWithReplyReference(chat, item.message, task);

    steerDispatched = true;
    await awaitSteerBounded(
      session.steer(
        { prompt: effectivePrompt, context: address?.context, attachments: [] },
        steerAbort.signal,
      ),
      steerAbort.signal,
      settleGraceMs,
    );
    if (steerAbort.signal.aborted) {
      throw new RuntimeSteerUncertainError("Steer acknowledgment arrived after abort");
    }

    queue.recordDeliveredMessage(item.message.id);
    queue.completeSteer(item.queueId);
  } catch (err) {
    const deliveryUnknown =
      err instanceof RuntimeSteerUncertainError || (steerDispatched && steerAbort.signal.aborted);
    if (deliveryUnknown) {
      // Delivery outcome is unknown after writing steer RPC: preserve message, DO NOT re-execute
      // automatically (avoids duplicate side effects), isolate old run/session, and advance next item.
      if (targetRun && !targetRun.terminalEmitted) {
        targetRun.recycledForSteerRecovery = true;
        if (!targetRun.abortController.signal.aborted) {
          targetRun.abortController.abort(new Error("Session recycled after uncertain steer"));
        }
      }
      queue.recordDeliveredMessage(item.message.id);
      queue.removeUncertainSteer(item.queueId);
      if (targetSession?.isAlive()) {
        await Promise.race([targetSession.close().catch(() => {}), Bun.sleep(settleGraceMs)]);
      }
      if (err instanceof RuntimeSteerUncertainError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new RuntimeSteerUncertainError(`Steer delivery uncertain: ${detail}`);
    }
    queue.abortSteer(item.queueId);
    throw err;
  } finally {
    if (hardTimer !== undefined) clearTimeout(hardTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    shutdownSignal.removeEventListener("abort", onShutdown);
    runEndedSignal?.removeEventListener("abort", onRunEnded);
  }
}

/**
 * Awaits a runtime `steer()` promise with a bounded post-abort escape hatch so uncooperative
 * third-party runtimes that ignore `AbortSignal` cannot permanently wedge the queue, while
 * cooperative runtimes (Codex/Pi) still finish subprocess recycle cleanly before returning.
 */
async function awaitSteerBounded(
  steerPromise: Promise<void>,
  signal: AbortSignal,
  settleGraceMs: number,
): Promise<void> {
  // Suppress unhandled rejection if an uncooperative steerPromise settles after we escape.
  void steerPromise.catch(() => {});

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let escapeTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (escapeTimer !== undefined) clearTimeout(escapeTimer);
      signal.removeEventListener("abort", onAbort);
    };

    const startEscapeTimer = () => {
      if (settled || escapeTimer !== undefined) return;
      escapeTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = signal.reason instanceof Error ? signal.reason.message : "Steer aborted";
        reject(new RuntimeSteerUncertainError(`Runtime ignored steer abort: ${reason}`));
      }, settleGraceMs);
      escapeTimer.unref?.();
    };

    const onAbort = () => startEscapeTimer();
    if (signal.aborted) {
      startEscapeTimer();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    steerPromise.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export async function runTrackedSteerQueuedPrompt(params: {
  engine: PluginEngine;
  chat: ChatService;
  queue: PromptQueueManager;
  activeRuns: Map<string, ActiveRun>;
  inFlightSteers: Map<string, number>;
  inFlightPromises: Set<Promise<void>>;
  isShuttingDown: () => boolean;
  shutdownSignal: AbortSignal;
  steerTimeoutMs: number;
  steerGraceAfterRunEndMs: number;
  onSettleKey: (key: string) => void;
  conversationType: ConversationType;
  conversationId: string;
  queueId: string;
}): Promise<void> {
  const {
    queue,
    inFlightSteers,
    inFlightPromises,
    onSettleKey,
    conversationType,
    conversationId,
    queueId,
  } = params;
  const keyHint = queue
    .list(conversationType, conversationId, () => false)
    .find((q) => q.queueId === queueId.trim());
  const trackedKey = keyHint
    ? runKey(conversationType, conversationId, keyHint.agentId)
    : undefined;
  if (trackedKey) {
    inFlightSteers.set(trackedKey, (inFlightSteers.get(trackedKey) ?? 0) + 1);
  }

  const steerTask = performSteerQueuedPrompt({
    engine: params.engine,
    chat: params.chat,
    queue,
    activeRuns: params.activeRuns,
    isShuttingDown: params.isShuttingDown,
    shutdownSignal: params.shutdownSignal,
    steerTimeoutMs: params.steerTimeoutMs,
    steerGraceAfterRunEndMs: params.steerGraceAfterRunEndMs,
    conversationType,
    conversationId,
    queueId,
  });

  const settledTracker = steerTask.then(
    () => {},
    () => {},
  );
  inFlightPromises.add(settledTracker);
  try {
    await steerTask;
  } finally {
    if (trackedKey) {
      const nextCount = (inFlightSteers.get(trackedKey) ?? 1) - 1;
      if (nextCount <= 0) inFlightSteers.delete(trackedKey);
      else inFlightSteers.set(trackedKey, nextCount);
      onSettleKey(trackedKey);
    }
    inFlightPromises.delete(settledTracker);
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
  if (removed.message.senderType !== "user") return;

  const msgId = removed.message.id;
  if (removed.deliveredBySibling || queue.isMessageDelivered(msgId)) return;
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
