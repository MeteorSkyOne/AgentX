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

export function assertQueuedMessageMutable(
  items: Iterable<Readonly<import("./orchestrator-queue.ts").QueuedPrompt>>,
  action: "edit" | "delete",
): void {
  for (const item of items) {
    if (item.steering) {
      throw new OrchestratorActionError(409, "Message is being delivered to an active run");
    }
    // Command expansion and runtime options are already bound to the original arguments.
    if (action === "edit" && item.options?.isCommand) {
      throw new OrchestratorActionError(409, "Delete and resend the queued command to change it");
    }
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

export { type RetryRunParams, retryConversationRun } from "./orchestrator-retry.ts";

export interface SlotCoordParams {
  activeRuns: Map<string, ActiveRun>;
  backgroundCoordinator: import("./orchestrator-background.ts").BackgroundTurnCoordinator;
  teamCoordinator: import("./orchestrator-team-coordinator.ts").TeamCoordinator;
  inFlightSteers: Map<string, number>;
  queue: import("./orchestrator-queue.ts").PromptQueueManager;
  lastTerminalStatus: Map<string, "completed" | "canceled" | "failed">;
  isShuttingDown: () => boolean;
  dispatchNextQueued: (key: string) => void;
}

export function isRunSlotOccupied(p: SlotCoordParams, key: string): boolean {
  return (
    p.activeRuns.has(key) ||
    p.backgroundCoordinator.isSlotReserved(key) ||
    p.teamCoordinator.isSlotReserved(key) ||
    (p.inFlightSteers.get(key) ?? 0) > 0
  );
}

export function releaseOrchestratorRunSlot(p: SlotCoordParams, key: string): void {
  if (p.isShuttingDown() || isRunSlotOccupied(p, key)) return;
  if (p.backgroundCoordinator.tryWakeNextWaiter(key)) return;
  if (p.teamCoordinator.tryWakeNextWaiter(key)) return;
  p.dispatchNextQueued(key);
}

export function settleRunSlotAfterRunFailure(p: SlotCoordParams, key: string): void {
  p.queue.clearKey(key, "canceled");
  if (!p.queue.hasItems(key)) p.lastTerminalStatus.delete(key);
  if (p.backgroundCoordinator.tryWakeNextWaiter(key)) return;
  p.teamCoordinator.tryWakeNextWaiter(key);
}

export function settleQueueAfterRunSteer(p: SlotCoordParams, key: string): void {
  if (p.isShuttingDown() || p.activeRuns.has(key) || (p.inFlightSteers.get(key) ?? 0) > 0) {
    return;
  }
  if (p.lastTerminalStatus.get(key) === "failed") {
    settleRunSlotAfterRunFailure(p, key);
    return;
  }
  releaseOrchestratorRunSlot(p, key);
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
