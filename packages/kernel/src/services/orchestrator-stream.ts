import type { PluginEngine } from "@agentx/core";
import {
  type AgentSessionHandle,
  type ConversationType,
  IdPrefix,
  newId,
  type ProcessItem,
  type RuntimeEvent,
  type TeamMetadata,
} from "@agentx/protocol";
import type { ActiveRun, PendingQuestion } from "./orchestrator-helpers.ts";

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
  firstTokenAt?: number;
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
    if (acc.firstTokenAt === undefined) {
      acc.firstTokenAt = Date.now();
    }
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
