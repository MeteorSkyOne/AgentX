import type { ConversationType, KernelEventPayloads, KernelEventType } from "@agentx/protocol";
import {
  type ActiveStreamRun,
  applyBackgroundTasksUpdated,
  convKey,
  type ScopedBackgroundTask,
  type ScopedPendingQuestion,
  type ScopedQueuedPrompt,
} from "./streamMerge.ts";

export interface ConversationScope {
  conversationType?: ConversationType;
  conversationId?: string;
}

export interface StreamDataState {
  runs: Record<string, ActiveStreamRun>;
  pendingQuestions: Record<string, ScopedPendingQuestion>;
  queuedPrompts: Record<string, ScopedQueuedPrompt>;
  backgroundTasks: Record<string, ScopedBackgroundTask>;
  convSeq: Record<string, number>;
  runSeq: Record<string, number>;
  endedRunSeq: Record<string, number>;
  questionSeq: Record<string, number>;
  resolvedQuestionSeq: Record<string, number>;
  queueSeq: Record<string, number>;
  removedQueueSeq: Record<string, number>;
  bgTaskAgentSeq: Record<string, number>;
  lastHydratedRunsSeq: Record<string, number>;
  lastHydratedQuestionsSeq: Record<string, number>;
  lastHydratedQueueSeq: Record<string, number>;
  lastHydratedBgTasksSeq: Record<string, number>;
}

export function createInitialStreamDataState(): StreamDataState {
  return {
    runs: {},
    pendingQuestions: {},
    queuedPrompts: {},
    backgroundTasks: {},
    convSeq: {},
    runSeq: {},
    endedRunSeq: {},
    questionSeq: {},
    resolvedQuestionSeq: {},
    queueSeq: {},
    removedQueueSeq: {},
    bgTaskAgentSeq: {},
    lastHydratedRunsSeq: {},
    lastHydratedQuestionsSeq: {},
    lastHydratedQueueSeq: {},
    lastHydratedBgTasksSeq: {},
  };
}

export function reduceStreamEvent<K extends KernelEventType>(
  state: StreamDataState,
  type: K,
  payload: KernelEventPayloads[K],
  scope?: ConversationScope,
): Partial<StreamDataState> | StreamDataState {
  const scopeKey =
    scope?.conversationType && scope.conversationId
      ? convKey(scope.conversationType, scope.conversationId)
      : undefined;
  const seq = scopeKey ? (state.convSeq[scopeKey] ?? 0) + 1 : 0;
  const nextSeq = scopeKey ? { ...state.convSeq, [scopeKey]: seq } : state.convSeq;

  if (type === "run.started") {
    const p = payload as KernelEventPayloads["run.started"];
    const nextEndedRunSeq = { ...state.endedRunSeq };
    delete nextEndedRunSeq[p.runId];
    const nextRuns: Record<string, ActiveStreamRun> = {};
    for (const [rid, run] of Object.entries(state.runs)) {
      const sameAgentError =
        Boolean(run.error) &&
        run.agentId === p.agentId &&
        run.conversationType === scope?.conversationType &&
        run.conversationId === scope?.conversationId;
      if (!sameAgentError) {
        nextRuns[rid] = run;
      }
    }
    nextRuns[p.runId] = {
      runId: p.runId,
      agentId: p.agentId,
      conversationType: scope?.conversationType,
      conversationId: scope?.conversationId,
      text: "",
      thinking: "",
      process: [],
      team: p.team,
      startedAt: Date.now(),
    };
    return {
      convSeq: nextSeq,
      runSeq: scopeKey ? { ...state.runSeq, [p.runId]: seq } : state.runSeq,
      endedRunSeq: nextEndedRunSeq,
      runs: nextRuns,
    };
  }

  if (type === "run.delta") {
    const p = payload as KernelEventPayloads["run.delta"];
    const prev = state.runs[p.runId] ?? {
      runId: p.runId,
      agentId: p.agentId,
      conversationType: scope?.conversationType,
      conversationId: scope?.conversationId,
      text: "",
      thinking: "",
      process: [],
      team: p.team,
      startedAt: Date.now(),
    };
    return {
      convSeq: nextSeq,
      runSeq: scopeKey ? { ...state.runSeq, [p.runId]: seq } : state.runSeq,
      runs: {
        ...state.runs,
        [p.runId]: {
          ...prev,
          conversationType: prev.conversationType ?? scope?.conversationType,
          conversationId: prev.conversationId ?? scope?.conversationId,
          text: p.clearText ? (p.text ?? "") : p.text ? prev.text + p.text : prev.text,
          thinking: p.thinking ? prev.thinking + p.thinking : prev.thinking,
          process: p.process ? [...prev.process, ...p.process] : prev.process,
          team: p.team ?? prev.team,
          startedAt: prev.startedAt ?? Date.now(),
        },
      },
    };
  }

  if (type === "run.progress") {
    const p = payload as KernelEventPayloads["run.progress"];
    const prev = state.runs[p.runId];
    if (!prev) return { convSeq: nextSeq };
    return {
      convSeq: nextSeq,
      runSeq: scopeKey ? { ...state.runSeq, [p.runId]: seq } : state.runSeq,
      runs: {
        ...state.runs,
        [p.runId]: {
          ...prev,
          goal: p.goal ?? prev.goal,
          plan: p.plan ?? prev.plan,
          team: p.team ?? prev.team,
        },
      },
    };
  }

  if (type === "run.input_request") {
    const p = payload as KernelEventPayloads["run.input_request"];
    const nextResolved = { ...state.resolvedQuestionSeq };
    delete nextResolved[p.questionId];
    return {
      convSeq: nextSeq,
      questionSeq: scopeKey ? { ...state.questionSeq, [p.questionId]: seq } : state.questionSeq,
      resolvedQuestionSeq: nextResolved,
      pendingQuestions: {
        ...state.pendingQuestions,
        [p.questionId]: {
          ...p,
          conversationType: scope?.conversationType,
          conversationId: scope?.conversationId,
        },
      },
    };
  }

  if (type === "run.input_resolved") {
    const p = payload as KernelEventPayloads["run.input_resolved"];
    const existing = state.pendingQuestions[p.questionId];
    const nextQuestions = { ...state.pendingQuestions };
    delete nextQuestions[p.questionId];
    let resolvedSeq = scopeKey ? seq : Math.max(1, state.resolvedQuestionSeq[p.questionId] ?? 0);
    let updatedConvSeq = nextSeq;
    if (!scopeKey && existing?.conversationType && existing.conversationId) {
      const k = convKey(existing.conversationType, existing.conversationId);
      resolvedSeq = (state.convSeq[k] ?? 0) + 1;
      updatedConvSeq = { ...state.convSeq, [k]: resolvedSeq };
    }
    return {
      convSeq: updatedConvSeq,
      pendingQuestions: nextQuestions,
      resolvedQuestionSeq: { ...state.resolvedQuestionSeq, [p.questionId]: resolvedSeq },
    };
  }

  if (type === "run.completed" || type === "run.canceled" || type === "run.failed") {
    const p = payload as {
      runId: string;
      agentId?: string;
      error?: string;
      persisted?: boolean;
      team?: KernelEventPayloads["run.failed"]["team"];
    };
    const nextRuns = { ...state.runs };
    if (type === "run.failed" && !p.persisted) {
      const prev = state.runs[p.runId];
      nextRuns[p.runId] = {
        runId: p.runId,
        agentId: prev?.agentId ?? p.agentId ?? "",
        conversationType: prev?.conversationType ?? scope?.conversationType,
        conversationId: prev?.conversationId ?? scope?.conversationId,
        text: prev?.text ?? "",
        thinking: prev?.thinking ?? "",
        process: prev?.process ?? [],
        goal: prev?.goal,
        plan: prev?.plan,
        team: p.team ?? prev?.team,
        startedAt: prev?.startedAt,
        endedAt: Date.now(),
        error: p.error?.trim() ? p.error : "Run failed",
      };
    } else {
      delete nextRuns[p.runId];
    }
    const nextQuestions: Record<string, ScopedPendingQuestion> = {};
    const nextResolved = { ...state.resolvedQuestionSeq };
    const terminalSeq = scopeKey ? seq : Math.max(1, state.endedRunSeq[p.runId] ?? 0);
    for (const [qid, q] of Object.entries(state.pendingQuestions)) {
      if (q.runId !== p.runId) {
        nextQuestions[qid] = q;
      } else {
        nextResolved[qid] = terminalSeq;
      }
    }
    return {
      convSeq: nextSeq,
      endedRunSeq: { ...state.endedRunSeq, [p.runId]: terminalSeq },
      resolvedQuestionSeq: nextResolved,
      runs: nextRuns,
      pendingQuestions: nextQuestions,
    };
  }

  if (type === "queue.added") {
    const p = payload as KernelEventPayloads["queue.added"];
    const nextRemoved = { ...state.removedQueueSeq };
    delete nextRemoved[p.queueId];
    return {
      convSeq: nextSeq,
      queueSeq: scopeKey ? { ...state.queueSeq, [p.queueId]: seq } : state.queueSeq,
      removedQueueSeq: nextRemoved,
      queuedPrompts: {
        ...state.queuedPrompts,
        [p.queueId]: {
          ...p,
          conversationType: scope?.conversationType,
          conversationId: scope?.conversationId,
        },
      },
    };
  }

  if (type === "queue.removed") {
    const p = payload as KernelEventPayloads["queue.removed"];
    const nextQueue = { ...state.queuedPrompts };
    delete nextQueue[p.queueId];
    const removedSeq = scopeKey ? seq : Math.max(1, state.removedQueueSeq[p.queueId] ?? 0);
    return {
      convSeq: nextSeq,
      removedQueueSeq: { ...state.removedQueueSeq, [p.queueId]: removedSeq },
      queuedPrompts: nextQueue,
    };
  }

  if (type === "background_tasks.updated" && scope?.conversationType && scope.conversationId) {
    const p = payload as KernelEventPayloads["background_tasks.updated"];
    return {
      convSeq: nextSeq,
      ...applyBackgroundTasksUpdated({
        conversationType: scope.conversationType,
        conversationId: scope.conversationId,
        agentId: p.agentId,
        tasks: p.tasks,
        seq,
        backgroundTasks: state.backgroundTasks,
        bgTaskAgentSeq: state.bgTaskAgentSeq,
      }),
    };
  }

  return state;
}
