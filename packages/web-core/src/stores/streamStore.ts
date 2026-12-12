import type {
  BackgroundTask,
  ConversationType,
  KernelEventPayloads,
  KernelEventType,
} from "@agentx/protocol";
import { create } from "zustand";
import {
  type ActiveStreamRun,
  applyBackgroundTasksUpdated,
  bgTaskAgentKey,
  bgTaskKey,
  convKey,
  mergeActiveRunsSnapshot,
  mergeBackgroundTasksSnapshot,
  mergePendingQuestionsSnapshot,
  mergeQueuedPromptsSnapshot,
  type ScopedBackgroundTask,
  type ScopedPendingQuestion,
  type ScopedQueuedPrompt,
  selectBackgroundTasksForConversation,
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
} from "./streamMerge.ts";

export {
  type ActiveStreamRun,
  type ScopedBackgroundTask,
  type ScopedPendingQuestion,
  type ScopedQueuedPrompt,
  selectBackgroundTasksForConversation,
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
};

export interface ConversationScope {
  conversationType?: ConversationType;
  conversationId?: string;
}

export interface StreamState {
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
  getConversationSeq(conversationType: ConversationType, conversationId: string): number;
  applyEvent<K extends KernelEventType>(
    type: K,
    payload: KernelEventPayloads[K],
    scope?: ConversationScope,
  ): void;
  hydrateActiveRuns(
    conversationType: ConversationType,
    conversationId: string,
    items: ActiveStreamRun[],
    fetchedAtSeq?: number,
  ): void;
  hydratePendingQuestions(
    conversationType: ConversationType,
    conversationId: string,
    items: ScopedPendingQuestion[],
    fetchedAtSeq?: number,
  ): void;
  hydrateQueuedPrompts(
    conversationType: ConversationType,
    conversationId: string,
    items: ScopedQueuedPrompt[],
    fetchedAtSeq?: number,
  ): void;
  hydrateBackgroundTasks(
    conversationType: ConversationType,
    conversationId: string,
    items: BackgroundTask[],
    fetchedAtSeq?: number,
  ): void;
  removeBackgroundTask(
    conversationType: ConversationType,
    conversationId: string,
    agentId: string,
    taskId: string,
  ): void;
  resolveQuestion(questionId: string): void;
  reset(): void;
}

export const useStreamStore = create<StreamState>((set, get) => ({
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
  getConversationSeq(conversationType, conversationId) {
    return get().convSeq[convKey(conversationType, conversationId)] ?? 0;
  },
  applyEvent(type, payload, scope) {
    set((state) => {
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
        return {
          convSeq: nextSeq,
          runSeq: scopeKey ? { ...state.runSeq, [p.runId]: seq } : state.runSeq,
          endedRunSeq: nextEndedRunSeq,
          runs: {
            ...state.runs,
            [p.runId]: {
              runId: p.runId,
              agentId: p.agentId,
              conversationType: scope?.conversationType,
              conversationId: scope?.conversationId,
              text: "",
              thinking: "",
              process: [],
              team: p.team,
            },
          },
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
              text: p.clearText ? p.text : prev.text + p.text,
              thinking: p.thinking ? prev.thinking + p.thinking : prev.thinking,
              process: p.process ? [...prev.process, ...p.process] : prev.process,
              team: p.team ?? prev.team,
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
      if (type === "run.completed" || type === "run.canceled" || type === "run.failed") {
        const p = payload as { runId: string };
        const nextRuns = { ...state.runs };
        delete nextRuns[p.runId];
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
    });
  },
  hydrateActiveRuns(conversationType, conversationId, items, fetchedAtSeq) {
    set((state) => {
      const key = convKey(conversationType, conversationId);
      const lastHydrated = state.lastHydratedRunsSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) return state;
      const cutoff = fetchedAtSeq ?? state.convSeq[key] ?? 0;
      const merged = mergeActiveRunsSnapshot({
        conversationType,
        conversationId,
        items,
        cutoff,
        runs: state.runs,
        runSeq: state.runSeq,
        endedRunSeq: state.endedRunSeq,
      });
      return {
        ...merged,
        lastHydratedRunsSeq: {
          ...state.lastHydratedRunsSeq,
          [key]: Math.max(lastHydrated, cutoff),
        },
      };
    });
  },
  hydratePendingQuestions(conversationType, conversationId, items, fetchedAtSeq) {
    set((state) => {
      const key = convKey(conversationType, conversationId);
      const lastHydrated = state.lastHydratedQuestionsSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) return state;
      const cutoff = fetchedAtSeq ?? state.convSeq[key] ?? 0;
      const merged = mergePendingQuestionsSnapshot({
        conversationType,
        conversationId,
        items,
        cutoff,
        pendingQuestions: state.pendingQuestions,
        questionSeq: state.questionSeq,
        resolvedQuestionSeq: state.resolvedQuestionSeq,
        endedRunSeq: state.endedRunSeq,
      });
      return {
        ...merged,
        lastHydratedQuestionsSeq: {
          ...state.lastHydratedQuestionsSeq,
          [key]: Math.max(lastHydrated, cutoff),
        },
      };
    });
  },
  hydrateQueuedPrompts(conversationType, conversationId, items, fetchedAtSeq) {
    set((state) => {
      const key = convKey(conversationType, conversationId);
      const lastHydrated = state.lastHydratedQueueSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) return state;
      const cutoff = fetchedAtSeq ?? state.convSeq[key] ?? 0;
      const merged = mergeQueuedPromptsSnapshot({
        conversationType,
        conversationId,
        items,
        cutoff,
        queuedPrompts: state.queuedPrompts,
        queueSeq: state.queueSeq,
        removedQueueSeq: state.removedQueueSeq,
      });
      return {
        ...merged,
        lastHydratedQueueSeq: {
          ...state.lastHydratedQueueSeq,
          [key]: Math.max(lastHydrated, cutoff),
        },
      };
    });
  },
  hydrateBackgroundTasks(conversationType, conversationId, items, fetchedAtSeq) {
    set((state) => {
      const key = convKey(conversationType, conversationId);
      const lastHydrated = state.lastHydratedBgTasksSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) return state;
      const cutoff = fetchedAtSeq ?? state.convSeq[key] ?? 0;
      const merged = mergeBackgroundTasksSnapshot({
        conversationType,
        conversationId,
        items,
        cutoff,
        backgroundTasks: state.backgroundTasks,
        bgTaskAgentSeq: state.bgTaskAgentSeq,
      });
      return {
        ...merged,
        lastHydratedBgTasksSeq: {
          ...state.lastHydratedBgTasksSeq,
          [key]: Math.max(lastHydrated, cutoff),
        },
      };
    });
  },
  removeBackgroundTask(conversationType, conversationId, agentId, taskId) {
    set((state) => {
      const cKey = convKey(conversationType, conversationId);
      const seq = (state.convSeq[cKey] ?? 0) + 1;
      const nextTasks = { ...state.backgroundTasks };
      delete nextTasks[bgTaskKey(conversationType, conversationId, agentId, taskId)];
      return {
        convSeq: { ...state.convSeq, [cKey]: seq },
        bgTaskAgentSeq: {
          ...state.bgTaskAgentSeq,
          [bgTaskAgentKey(conversationType, conversationId, agentId)]: seq,
        },
        backgroundTasks: nextTasks,
      };
    });
  },
  resolveQuestion(questionId) {
    set((state) => {
      const existing = state.pendingQuestions[questionId];
      const next = { ...state.pendingQuestions };
      delete next[questionId];
      let nextConvSeq = state.convSeq;
      let resolvedSeq = Math.max(1, state.resolvedQuestionSeq[questionId] ?? 0);
      if (existing?.conversationType && existing.conversationId) {
        const key = convKey(existing.conversationType, existing.conversationId);
        resolvedSeq = (state.convSeq[key] ?? 0) + 1;
        nextConvSeq = { ...state.convSeq, [key]: resolvedSeq };
      }
      return {
        convSeq: nextConvSeq,
        pendingQuestions: next,
        resolvedQuestionSeq: { ...state.resolvedQuestionSeq, [questionId]: resolvedSeq },
      };
    });
  },
  reset: () =>
    set({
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
    }),
}));
