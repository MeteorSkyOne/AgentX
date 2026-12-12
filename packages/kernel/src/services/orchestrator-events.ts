import type { PluginEngine } from "@agentx/core";
import {
  type AgentSessionHandle,
  type ConversationType,
  IdPrefix,
  type Message,
  newId,
  type ProcessItem,
  type RuntimeEvent,
  type TeamMetadata,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  type ActiveRun,
  type DispatchedAgentRunResult,
  type DispatchedMessageHandle,
  dispatchSlashCommand,
  isAgentEnabled,
  type PendingQuestion,
  type SendMessageInput,
  selectTargetMembers,
} from "./orchestrator-helpers.ts";
import type { RunDispatchExtra } from "./orchestrator-queue.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import { launchDiscussTeam, type TeamCoordinator } from "./orchestrator-team-coordinator.ts";
import { parseDiscussCommand } from "./orchestrator-team-protocol.ts";
import type { CommandRegistry } from "./registries.ts";

export interface RunEventScope {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
}

export interface StreamAccumulator {
  text: string;
  thinking: string;
  process: ProcessItem[];
  lastGoal?: unknown;
  lastPlan?: unknown;
  sawAssistantOutput: boolean;
}

export async function handleDeltaEvent(params: {
  engine: PluginEngine;
  scope: RunEventScope;
  activeRun: ActiveRun;
  acc: StreamAccumulator;
  ev: Extract<RuntimeEvent, { type: "delta" }>;
  runTeam?: TeamMetadata;
}): Promise<void> {
  const { engine, scope, activeRun, acc, ev, runTeam } = params;
  const { runId, agentId } = activeRun;
  if (ev.text || ev.thinking || ev.process?.length) {
    acc.sawAssistantOutput = true;
  }
  if (ev.clearText) acc.text = "";
  acc.text += ev.text;
  if (ev.thinking) acc.thinking += ev.thinking;
  if (ev.process) acc.process.push(...ev.process);
  activeRun.text = acc.text;
  activeRun.thinking = acc.thinking;
  activeRun.process = acc.process;

  await engine.events.emit("run.delta", {
    ...scope,
    runId,
    agentId,
    text: ev.text,
    thinking: ev.thinking,
    process: ev.process,
    clearText: ev.clearText,
    ...(runTeam ? { team: runTeam } : {}),
  });

  if (ev.goal || ev.plan) {
    if (ev.goal) {
      acc.lastGoal = ev.goal;
      activeRun.goal = ev.goal;
    }
    if (ev.plan) {
      acc.lastPlan = ev.plan;
      activeRun.plan = ev.plan;
    }
    await engine.events.emit("run.progress", {
      ...scope,
      runId,
      agentId,
      goal: ev.goal,
      plan: ev.plan,
      ...(runTeam ? { team: runTeam } : {}),
    });
  }
}

export async function handleInputRequestEvent(params: {
  engine: PluginEngine;
  pendingQuestions: Map<string, PendingQuestion>;
  scope: RunEventScope;
  activeRun: ActiveRun;
  session: AgentSessionHandle;
  ev: Extract<RuntimeEvent, { type: "input_request" }>;
  runTeam?: TeamMetadata;
}): Promise<void> {
  const { engine, pendingQuestions, scope, activeRun, session, ev, runTeam } = params;
  const { runId, agentId } = activeRun;
  const hookOut = await engine.hooks.run("inputRequest.beforeAsk", {
    runId,
    agentId,
    request: ev.request,
    autoAnswer: undefined as string | undefined,
  });

  if (hookOut.autoAnswer !== undefined) {
    await session.respondToInputRequest(ev.request.questionId, hookOut.autoAnswer);
    return;
  }

  const hostQuestionId = newId(IdPrefix.inputRequest);
  pendingQuestions.set(hostQuestionId, {
    questionId: hostQuestionId,
    runtimeQuestionId: ev.request.questionId,
    ...scope,
    session,
    agentId,
    runId,
    question: ev.request.question,
    options: ev.request.options,
    team: runTeam,
    createdAt: Date.now(),
    submitting: false,
  });

  await engine.events.emit("run.input_request", {
    ...scope,
    runId,
    agentId,
    questionId: hostQuestionId,
    question: ev.request.question,
    options: ev.request.options,
    ...(runTeam ? { team: runTeam } : {}),
  });
}

export async function dispatchIncomingMessage(params: {
  engine: PluginEngine;
  chat: ChatService;
  commands: CommandRegistry;
  teamCoordinator: TeamCoordinator;
  inFlightPromises: Set<Promise<void>>;
  shutdownSignal: AbortSignal;
  isShuttingDown: () => boolean;
  isTeamSlotBusy: (key: string) => boolean;
  onBeforeTeamStart: (key: string, msgId: string) => void;
  onReleaseSlot: (key: string) => void;
  executeRun: (
    key: string,
    msg: Message,
    member: ResolvedConversationMember,
    opts?: TurnExecutionOptions,
    sig?: AbortSignal,
  ) => Promise<{
    status: "completed" | "canceled" | "failed";
    messageId?: string;
    body: string;
    error?: string;
  }>;
  enqueueExternal: (
    message: Message,
    member: ResolvedConversationMember,
    extra?: RunDispatchExtra,
  ) => { deliveredDirectly: boolean; queueId?: string };
  cancelQueuedPrompt: (queueId: string, reason: string) => boolean;
  onDirectDelivery: (messageId: string) => void;
  input: SendMessageInput;
}): Promise<DispatchedMessageHandle> {
  const { engine, chat, input } = params;
  if (params.isShuttingDown()) {
    throw new Error("Orchestrator is shutting down; refusing new message");
  }
  const abortError = (sig?: AbortSignal): Error =>
    sig?.reason instanceof Error
      ? sig.reason
      : new Error(typeof sig?.reason === "string" && sig.reason ? sig.reason : "Dispatch canceled");
  if (input.signal?.aborted) {
    throw abortError(input.signal);
  }

  const beforeSend = await engine.hooks.run("message.beforeSend", {
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderId: input.senderId,
    body: input.body,
  });

  if (params.isShuttingDown()) {
    throw new Error("Orchestrator is shutting down; refusing new message");
  }
  if (input.signal?.aborted) {
    throw abortError(input.signal);
  }

  const skipCommands = Boolean(input.skipCommands || input.targetAgentIds !== undefined);
  if (!skipCommands) {
    const discuss = parseDiscussCommand(beforeSend.body);
    if (discuss.isDiscuss) {
      const msg = await launchDiscussTeam({
        engine,
        chat,
        teamCoordinator: params.teamCoordinator,
        inFlightPromises: params.inFlightPromises,
        shutdownSignal: params.shutdownSignal,
        isShuttingDown: params.isShuttingDown,
        isSlotBusy: params.isTeamSlotBusy,
        onBeforeStart: params.onBeforeTeamStart,
        onReleaseSlot: params.onReleaseSlot,
        executeRun: params.executeRun,
        input,
        targetHandles: discuss.targetHandles,
        prompt: discuss.prompt,
        startsOnNewLine: discuss.startsOnNewLine,
      });
      return {
        message: msg,
        targetAgentIds: [],
        completion: Promise.resolve([]),
        cancel: async () => {},
      };
    }

    const trimmed = beforeSend.body.trim();
    if (trimmed.startsWith("/")) {
      const cmdResult = await dispatchSlashCommand({
        engine,
        chat,
        commands: params.commands,
        input,
        trimmed,
      });
      if (cmdResult) {
        return {
          message: cmdResult,
          targetAgentIds: [],
          completion: Promise.resolve([]),
          cancel: async () => {},
        };
      }
    }
  }

  const message = chat.createMessage({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: "user",
    senderId: input.senderId,
    body: beforeSend.body,
    replyToId: input.replyToId ?? null,
    metadata: input.metadata,
  });
  try {
    void Promise.resolve(input.onMessageCreated?.(message)).catch(() => {});
  } catch {
    // Never allow a caller notification callback to disrupt message event emission
  }
  const { orgId, conversationType, conversationId } = message;
  await engine.events.emit("message.created", { orgId, conversationType, conversationId, message });

  const members = chat
    .resolveConversationMembers(conversationType, conversationId)
    .filter((m) => isAgentEnabled(m.agent));

  let targets: ResolvedConversationMember[];
  if (input.targetAgentIds !== undefined) {
    const byId = new Map(members.map((m) => [m.agent.id, m]));
    const seen = new Set<string>();
    targets = [];
    for (const aid of input.targetAgentIds) {
      if (seen.has(aid)) continue;
      seen.add(aid);
      const found = byId.get(aid);
      if (found) targets.push(found);
    }
  } else {
    targets = selectTargetMembers(members, beforeSend.body);
  }

  if (input.signal?.aborted || params.isShuttingDown()) {
    const reason = input.signal?.aborted
      ? abortError(input.signal).message
      : "Orchestrator is shutting down";
    return {
      message,
      targetAgentIds: targets.map((m) => m.agent.id),
      completion: Promise.resolve(
        targets.map((m) => ({
          agentId: m.agent.id,
          status: "canceled" as const,
          error: reason,
        })),
      ),
      cancel: async () => {},
    };
  }

  const turnOptions: TurnExecutionOptions | undefined =
    input.freshContext || input.replyMetadata
      ? {
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.replyMetadata ? { replyMetadata: { ...input.replyMetadata } } : {}),
        }
      : undefined;

  const dispatchAbort = new AbortController();
  const queuedIds: string[] = [];
  const targetPromises: Promise<DispatchedAgentRunResult>[] = [];
  let deliveredDirectly = false;

  const abortDispatch = (reason: string) => {
    if (!dispatchAbort.signal.aborted) {
      dispatchAbort.abort(new Error(reason));
    }
    for (const qid of queuedIds) {
      params.cancelQueuedPrompt(qid, reason);
    }
  };
  const onInputAbort = () => abortDispatch(abortError(input.signal).message);
  input.signal?.addEventListener("abort", onInputAbort, { once: true });

  for (const member of targets) {
    let settle!: (result: DispatchedAgentRunResult) => void;
    let settled = false;
    const p = new Promise<DispatchedAgentRunResult>((resolve) => {
      settle = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
    });
    targetPromises.push(p);

    const enq = params.enqueueExternal(message, member, {
      options: turnOptions,
      dispatchSignal: dispatchAbort.signal,
      onSettled: settle,
      allowSteer: input.allowSteer,
    });
    if (enq.deliveredDirectly) deliveredDirectly = true;
    if (enq.queueId) queuedIds.push(enq.queueId);
  }
  if (deliveredDirectly) params.onDirectDelivery(message.id);

  const completion = Promise.all(targetPromises).finally(() => {
    input.signal?.removeEventListener("abort", onInputAbort);
  });
  const cancel = async (reason = "Dispatch canceled"): Promise<void> => {
    abortDispatch(reason);
    await Promise.race([completion, Bun.sleep(1_000)]);
  };

  return {
    message,
    targetAgentIds: targets.map((m) => m.agent.id),
    completion,
    cancel,
  };
}

export function launchManagedRun(params: {
  key: string;
  message: Message;
  member: ResolvedConversationMember;
  extra?: RunDispatchExtra;
  isShuttingDown: () => boolean;
  inFlightPromises: Set<Promise<void>>;
  lastTerminalStatus: Map<string, "completed" | "canceled" | "failed">;
  inFlightSteers: Map<string, number>;
  recordDeliveredMessage: (messageId: string) => void;
  executeAgentRun: (
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options?: TurnExecutionOptions,
    externalAbortSignal?: AbortSignal,
  ) => Promise<{
    status: "completed" | "canceled" | "failed";
    messageId?: string;
    body: string;
    error?: string;
  }>;
  onReleaseSlot: (key: string) => void;
  onSettleFailure: (key: string) => void;
}): void {
  const { key, message, member, extra } = params;
  if (extra?.dispatchSignal?.aborted) {
    const reason =
      extra.dispatchSignal.reason instanceof Error
        ? extra.dispatchSignal.reason.message
        : "Run canceled";
    extra.onSettled?.({ agentId: member.agent.id, status: "canceled", error: reason });
    if (!params.isShuttingDown()) params.onReleaseSlot(key);
    return;
  }
  params.lastTerminalStatus.delete(key);
  params.recordDeliveredMessage(message.id);
  let effectiveStatus: "completed" | "canceled" | "failed" = "failed";
  let replyMessageId: string | undefined;
  let runError: string | undefined;
  const task = params
    .executeAgentRun(key, message, member, extra?.options, extra?.dispatchSignal)
    .then((res) => {
      effectiveStatus = res.status;
      replyMessageId = res.messageId;
      runError = res.error;
    })
    .finally(() => {
      params.inFlightPromises.delete(task);
      extra?.onSettled?.({
        agentId: member.agent.id,
        status: effectiveStatus,
        replyMessageId,
        error: runError,
      });
      if (params.isShuttingDown()) return;
      params.lastTerminalStatus.set(key, effectiveStatus);
      if ((params.inFlightSteers.get(key) ?? 0) > 0) return;
      if (effectiveStatus === "failed") {
        params.onSettleFailure(key);
        return;
      }
      params.onReleaseSlot(key);
    });
  params.inFlightPromises.add(task);
}
