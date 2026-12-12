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
  dispatchSlashCommand,
  isAgentEnabled,
  type PendingQuestion,
  type SendMessageInput,
  selectTargetMembers,
} from "./orchestrator-helpers.ts";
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
  ) => Promise<{ status: "completed" | "canceled" | "failed"; messageId?: string; body: string }>;
  enqueueExternal: (message: Message, member: ResolvedConversationMember) => boolean;
  onDirectDelivery: (messageId: string) => void;
  input: SendMessageInput;
}): Promise<Message> {
  const { engine, chat, input } = params;
  if (params.isShuttingDown()) {
    throw new Error("Orchestrator is shutting down; refusing new message");
  }

  const beforeSend = await engine.hooks.run("message.beforeSend", {
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderId: input.senderId,
    body: input.body,
  });

  const discuss = parseDiscussCommand(beforeSend.body);
  if (discuss.isDiscuss) {
    return launchDiscussTeam({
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
    if (cmdResult) return cmdResult;
  }

  const message = chat.createMessage({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: "user",
    senderId: input.senderId,
    body: beforeSend.body,
    replyToId: input.replyToId ?? null,
  });
  const { orgId, conversationType, conversationId } = message;
  await engine.events.emit("message.created", { orgId, conversationType, conversationId, message });
  const members = chat
    .resolveConversationMembers(conversationType, conversationId)
    .filter((m) => isAgentEnabled(m.agent));
  let deliveredDirectly = false;
  for (const member of selectTargetMembers(members, beforeSend.body)) {
    if (params.enqueueExternal(message, member)) deliveredDirectly = true;
  }
  if (deliveredDirectly) params.onDirectDelivery(message.id);
  return message;
}
