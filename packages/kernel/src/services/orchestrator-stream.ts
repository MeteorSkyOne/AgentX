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
import type { GroupAddress } from "./orchestrator-context.ts";
import { type ActiveRun, type PendingQuestion, runTiming } from "./orchestrator-helpers.ts";

export interface RunEventScope {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
}

const MIN_STREAM_GENERATION_WINDOW_MS = 250;

export class RunGenerationTimer {
  private stepStartedAt: number | null;
  private stepFirstOutputAt: number | null = null;
  private stepFirstStreamAt: number | null = null;
  private accumulatedMs = 0;
  private readonly openTools = new Set<string>();
  private anonTools = 0;
  private waitingInput = false;
  private finished = false;

  constructor(startedAt: number) {
    this.stepStartedAt = startedAt;
  }

  private isPaused(): boolean {
    return this.waitingInput || this.openTools.size > 0 || this.anonTools > 0;
  }

  private closeStep(now: number): void {
    if (this.stepStartedAt === null || this.stepFirstOutputAt === null) {
      this.stepStartedAt = null;
      this.stepFirstOutputAt = null;
      this.stepFirstStreamAt = null;
      return;
    }
    const streamSpan =
      this.stepFirstStreamAt !== null ? Math.max(0, now - this.stepFirstStreamAt) : 0;
    const stepSpan = Math.max(0, now - this.stepStartedAt);
    this.accumulatedMs += streamSpan >= MIN_STREAM_GENERATION_WINDOW_MS ? streamSpan : stepSpan;
    this.stepStartedAt = null;
    this.stepFirstOutputAt = null;
    this.stepFirstStreamAt = null;
  }

  observeDelta(ev: Extract<RuntimeEvent, { type: "delta" }>, now: number): void {
    if (this.finished) return;
    if (this.waitingInput && (ev.text || ev.thinking)) {
      this.waitingInput = false;
      if (!this.isPaused() && this.stepStartedAt === null) this.stepStartedAt = now;
    }
    if (ev.text || ev.thinking) {
      if (this.stepStartedAt === null) this.stepStartedAt = now;
      if (this.stepFirstOutputAt === null) this.stepFirstOutputAt = now;
      if (this.stepFirstStreamAt === null) this.stepFirstStreamAt = now;
    }
    if (!ev.process?.length) return;
    for (const item of ev.process) {
      if (item.parentToolCallId) continue;
      if (item.type === "thinking") {
        if (this.stepStartedAt === null) this.stepStartedAt = now;
        if (this.stepFirstOutputAt === null) this.stepFirstOutputAt = now;
        if (this.stepFirstStreamAt === null) this.stepFirstStreamAt = now;
      } else if (item.type === "tool_call") {
        if (this.stepStartedAt === null) this.stepStartedAt = now;
        if (this.stepFirstOutputAt === null) this.stepFirstOutputAt = now;
        const st = (item.status ?? "").toLowerCase();
        const terminal =
          st === "completed" || st === "failed" || st === "error" || st === "stopped";
        if (terminal) {
          if (item.toolCallId) this.openTools.delete(item.toolCallId);
          else if (this.anonTools > 0) this.anonTools -= 1;
          if (!this.isPaused() && this.stepStartedAt === null) this.stepStartedAt = now;
        } else {
          this.closeStep(now);
          if (item.toolCallId) this.openTools.add(item.toolCallId);
          else this.anonTools += 1;
        }
      } else if (item.type === "tool_result") {
        if (item.toolCallId) this.openTools.delete(item.toolCallId);
        else if (this.anonTools > 0) this.anonTools -= 1;
        if (!this.isPaused() && this.stepStartedAt === null) this.stepStartedAt = now;
      }
    }
  }

  pauseForInput(now: number): void {
    if (this.finished) return;
    this.closeStep(now);
    this.waitingInput = true;
  }

  finish(now: number): number {
    if (!this.finished) {
      this.closeStep(now);
      this.finished = true;
    }
    return this.accumulatedMs;
  }
}

export interface StreamAccumulator {
  text: string;
  thinking: string;
  process: ProcessItem[];
  lastGoal?: unknown;
  lastPlan?: unknown;
  sawAssistantOutput: boolean;
  firstTokenAt?: number;
  generationTimer?: RunGenerationTimer;
}

export async function handleDeltaEvent(params: {
  engine: PluginEngine;
  scope: RunEventScope;
  activeRun: ActiveRun;
  acc: StreamAccumulator;
  ev: Extract<RuntimeEvent, { type: "delta" }>;
  address?: GroupAddress;
  runTeam?: TeamMetadata;
}): Promise<void> {
  const { engine, scope, activeRun, acc, ev, runTeam } = params;
  const { runId, agentId } = activeRun;
  const now = Date.now();
  if (ev.text || ev.thinking || ev.process?.length) {
    acc.sawAssistantOutput = true;
    if (acc.firstTokenAt === undefined) {
      acc.firstTokenAt = now;
    }
  }
  acc.generationTimer?.observeDelta(ev, now);
  if (ev.clearText) {
    // A runtime can move a visible progress update into the tool timeline.
    // Retain only text already shown, never promote internal reasoning into a reply.
    activeRun.lastProgressText = ev.thinking === acc.text.trim() ? activeRun.text : undefined;
    acc.text = "";
  }
  acc.text += ev.text;
  if (ev.thinking) acc.thinking += ev.thinking;
  if (ev.process) acc.process.push(...ev.process);
  // Keep raw deltas for timing and completion. Once visible content starts,
  // subsequent chunks pass straight through until the provider resets the text.
  if (ev.clearText) activeRun.text = "";
  const text =
    params.address && !activeRun.text ? params.address.visibleReply(acc.text, true) : ev.text;
  activeRun.text += text;
  activeRun.thinking = acc.thinking;
  activeRun.process = acc.process;

  await engine.events.emit("run.delta", {
    ...scope,
    ...runTiming(activeRun, now),
    runId,
    agentId,
    text,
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
