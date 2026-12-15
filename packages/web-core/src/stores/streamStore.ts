import type {
  BackgroundTask,
  ConversationType,
  KernelEventPayloads,
  KernelEventType,
} from "@agentx/protocol";
import { create } from "zustand";
import {
  type ActiveStreamRun,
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
import {
  type ConversationScope,
  createInitialStreamDataState,
  reduceStreamEvent,
  type StreamDataState,
} from "./streamStoreReducers.ts";

export {
  type ActiveStreamRun,
  type ConversationScope,
  type ScopedBackgroundTask,
  type ScopedPendingQuestion,
  type ScopedQueuedPrompt,
  selectBackgroundTasksForConversation,
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
};

export interface StreamState extends StreamDataState {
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
  ...createInitialStreamDataState(),
  getConversationSeq(conversationType, conversationId) {
    return get().convSeq[convKey(conversationType, conversationId)] ?? 0;
  },
  applyEvent(type, payload, scope) {
    set((state) => reduceStreamEvent(state, type, payload, scope));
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
  reset: () => set(createInitialStreamDataState()),
}));
