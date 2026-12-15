import type { PluginEngine } from "@agentx/core";
import type { ConversationType, Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  type ActiveRun,
  isAgentEnabled,
  type PendingQuestion,
  runKey,
} from "./orchestrator-helpers.ts";

export class OrchestratorActionError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export async function submitInputRequestAnswer(
  engine: PluginEngine,
  pendingQuestions: Map<string, PendingQuestion>,
  conversationType: ConversationType,
  conversationId: string,
  questionId: string,
  answer: string,
): Promise<void> {
  const pending = pendingQuestions.get(questionId);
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
    pendingQuestions.delete(questionId);
  } catch (err) {
    pending.submitting = false;
    throw err;
  }
  const { orgId, runId, agentId, team } = pending;
  await engine.events.emit("run.input_resolved", {
    orgId,
    conversationType,
    conversationId,
    runId,
    agentId,
    questionId,
    ...(team ? { team } : {}),
  });
}

export async function stopConversationSubagent(
  activeRuns: Map<string, ActiveRun>,
  params: {
    conversationType: ConversationType;
    conversationId: string;
    agentId?: string;
    runId?: string;
    subagentId?: string;
  },
): Promise<boolean> {
  let stopped = false;
  for (const run of activeRuns.values()) {
    if (
      run.conversationType !== params.conversationType ||
      run.conversationId !== params.conversationId
    ) {
      continue;
    }
    if (params.agentId && run.agentId !== params.agentId) continue;
    if (params.runId && run.runId !== params.runId) continue;
    if (run.session?.stopSubagent && params.subagentId) {
      await run.session.stopSubagent(params.subagentId);
      stopped = true;
    }
  }
  return stopped;
}

export interface RetryRunParams {
  engine: PluginEngine;
  chat: ChatService;
  activeRuns: Map<string, ActiveRun>;
  isShuttingDown: () => boolean;
  startRun: (key: string, message: Message, member: ResolvedConversationMember) => void;
  conversationType: ConversationType;
  conversationId: string;
  messageId?: string;
}

export async function retryConversationRun(
  params: RetryRunParams,
): Promise<{ retried: boolean; agentId: string; deletedMessageId: string }> {
  const { engine, chat, activeRuns, conversationType, conversationId } = params;
  if (params.isShuttingDown()) {
    throw new OrchestratorActionError(409, "Orchestrator is shutting down");
  }
  for (const run of activeRuns.values()) {
    if (run.conversationType === conversationType && run.conversationId === conversationId) {
      throw new OrchestratorActionError(409, "Conversation run already in progress");
    }
  }

  const msgs = chat.listMessages(conversationType, conversationId, 100);
  const trailing = msgs.at(-1);
  if (params.messageId) {
    const requested = msgs.find((m) => m.id === params.messageId);
    if (!requested) {
      throw new OrchestratorActionError(404, "message_not_found");
    }
    if (!trailing || trailing.id !== requested.id || requested.senderType !== "agent") {
      throw new OrchestratorActionError(409, "Can only retry trailing agent message");
    }
  } else if (trailing?.senderType !== "agent") {
    throw new OrchestratorActionError(409, "No trailing agent message to retry");
  }

  const target = trailing;
  let promptMsg: Message | null = null;
  if (target.replyToId) {
    const ref = chat.getMessage(target.replyToId);
    if (
      ref &&
      ref.conversationType === conversationType &&
      ref.conversationId === conversationId &&
      ref.senderType === "user"
    ) {
      promptMsg = ref;
    }
  }
  if (!promptMsg) {
    for (let i = msgs.length - 2; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.senderType === "user") {
        promptMsg = m;
        break;
      }
    }
  }
  if (!promptMsg) {
    throw new OrchestratorActionError(409, "No user prompt found to retry");
  }

  const member = chat
    .resolveConversationMembers(conversationType, conversationId)
    .find((m) => m.agent.id === target.senderId && isAgentEnabled(m.agent));
  if (!member) {
    throw new OrchestratorActionError(409, "Target agent is unavailable in this conversation");
  }

  chat.deleteMessage(target.id);
  await engine.events.emit("message.deleted", {
    orgId: target.orgId,
    conversationType,
    conversationId,
    messageId: target.id,
  });

  params.startRun(runKey(conversationType, conversationId, member.agent.id), promptMsg, member);
  return { retried: true, agentId: member.agent.id, deletedMessageId: target.id };
}

export async function cancelConversationRuns(params: {
  activeRuns: Map<string, ActiveRun>;
  cancelBackground: (type: ConversationType, id: string, agentId?: string) => void;
  abortTeam: (type: ConversationType, id: string) => void;
  cancelTargets: (targets: ActiveRun[], reason: string, timeoutMs: number) => Promise<number>;
  type: ConversationType;
  id: string;
  agentId?: string;
}): Promise<number> {
  const targets = Array.from(params.activeRuns.values()).filter(
    (run) =>
      run.conversationType === params.type &&
      run.conversationId === params.id &&
      (!params.agentId || run.agentId === params.agentId),
  );
  params.cancelBackground(params.type, params.id, params.agentId);
  if (!params.agentId) params.abortTeam(params.type, params.id);
  return params.cancelTargets(targets, "Canceled by user", 1_000);
}

export async function waitForOrchestratorIdle(
  inFlightPromises: Set<Promise<void>>,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (inFlightPromises.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await Promise.race([Promise.allSettled(Array.from(inFlightPromises)), Bun.sleep(remaining)]);
  }
  return true;
}

export function enqueueOrStartRun(params: {
  message: Message;
  member: ResolvedConversationMember;
  extra?: import("./orchestrator-queue.ts").RunDispatchExtra;
  isSlotOccupied: (key: string) => boolean;
  isShuttingDown: () => boolean;
  activeRuns: Map<string, ActiveRun>;
  queue: import("./orchestrator-queue.ts").PromptQueueManager;
  isMessageSteerable: (m: Message, run: ActiveRun | undefined, shuttingDown: boolean) => boolean;
  startRun: (
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    extra?: import("./orchestrator-queue.ts").RunDispatchExtra,
  ) => void;
}): { deliveredDirectly: boolean; queueId?: string } {
  const key = runKey(
    params.message.conversationType,
    params.message.conversationId,
    params.member.agent.id,
  );
  if (params.isSlotOccupied(key) || params.queue.hasItems(key)) {
    const activeRun = params.activeRuns.get(key);
    const allowSteer = params.extra?.allowSteer ?? true;
    const canSteer =
      allowSteer && params.isMessageSteerable(params.message, activeRun, params.isShuttingDown());
    const item = params.queue.enqueue(
      key,
      params.message,
      params.member,
      canSteer,
      activeRun?.runId,
      params.extra,
    );
    return { deliveredDirectly: false, queueId: item.queueId };
  }
  params.startRun(key, params.message, params.member, params.extra);
  return { deliveredDirectly: true };
}

export function dispatchNextQueuedItem(params: {
  key: string;
  isShuttingDown: () => boolean;
  isSlotOccupied: (key: string) => boolean;
  queue: import("./orchestrator-queue.ts").PromptQueueManager;
  chat: ChatService;
  lastTerminalStatus: Map<string, "completed" | "canceled" | "failed">;
  startRun: (
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    extra?: import("./orchestrator-queue.ts").RunDispatchExtra,
  ) => void;
}): void {
  if (params.isShuttingDown() || params.isSlotOccupied(params.key)) return;
  const next = params.queue.dequeueNextEligible(params.key, (type, id, agentId) =>
    params.chat
      .resolveConversationMembers(type, id)
      .find((m) => m.agent.id === agentId && isAgentEnabled(m.agent)),
  );
  if (!next) {
    if (!params.queue.hasItems(params.key)) params.lastTerminalStatus.delete(params.key);
    return;
  }
  params.lastTerminalStatus.delete(params.key);
  params.startRun(params.key, next.item.message, next.member, {
    options: next.item.options,
    dispatchSignal: next.item.dispatchSignal,
    onSettled: next.item.onSettled,
    allowSteer: next.item.allowSteer,
  });
}

export function offerBackgroundTurn(params: {
  backgroundCoordinator: import("./orchestrator-background.ts").BackgroundTurnCoordinator;
  bgTaskDeps: import("./orchestrator-background-tasks.ts").BackgroundTaskDeps;
  activeRuns: Map<string, ActiveRun>;
  pendingQuestions: Map<string, PendingQuestion>;
  inFlightPromises: Set<Promise<void>>;
  shutdownSignal: AbortSignal;
  teamCoordinator: import("./orchestrator-team-coordinator.ts").TeamCoordinator;
  inFlightSteers: Map<string, number>;
  onSteerReady: (key: string, runId: string) => void;
  onReleaseSlot: (key: string) => void;
  reserveTimeoutMs: number;
  sessionKey: string;
  runtimeKind: string;
  options?: import("@agentx/protocol").BackgroundTurnOfferOptions;
}): boolean {
  return params.backgroundCoordinator.tryOffer(
    {
      ...params.bgTaskDeps,
      activeRuns: params.activeRuns,
      pendingQuestions: params.pendingQuestions,
      inFlightPromises: params.inFlightPromises,
      shutdownSignal: params.shutdownSignal,
      isSlotBusy: (k) =>
        params.activeRuns.has(k) ||
        params.teamCoordinator.isSlotReserved(k) ||
        (params.inFlightSteers.get(k) ?? 0) > 0,
      isSlotPreparing: (k) =>
        params.activeRuns.get(k)?.phase === "preparing" ||
        (!params.activeRuns.has(k) && params.teamCoordinator.isSlotReserved(k)),
      onSteerReady: params.onSteerReady,
      onReleaseSlot: params.onReleaseSlot,
      reserveTimeoutMs: params.reserveTimeoutMs,
    },
    params.sessionKey,
    params.runtimeKind,
    params.options,
  );
}
