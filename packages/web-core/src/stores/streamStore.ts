import type {
  AgentGoal,
  AgentPlan,
  ConversationType,
  InputRequestPayload,
  KernelEventPayloads,
  KernelEventType,
  ProcessItem,
} from "@agentx/protocol";
import { create } from "zustand";

export interface ConversationScope {
  conversationType?: ConversationType;
  conversationId?: string;
}

export interface ActiveStreamRun {
  runId: string;
  agentId: string;
  conversationType?: ConversationType;
  conversationId?: string;
  text: string;
  thinking: string;
  process: ProcessItem[];
  goal?: AgentGoal;
  plan?: AgentPlan;
}

export interface ScopedPendingQuestion extends InputRequestPayload {
  conversationType?: ConversationType;
  conversationId?: string;
}

function convKey(conversationType: ConversationType, conversationId: string): string {
  return `${conversationType}:${conversationId}`;
}

export interface StreamState {
  runs: Record<string, ActiveStreamRun>;
  pendingQuestions: Record<string, ScopedPendingQuestion>;
  convSeq: Record<string, number>;
  runSeq: Record<string, number>;
  endedRunSeq: Record<string, number>;
  questionSeq: Record<string, number>;
  resolvedQuestionSeq: Record<string, number>;
  lastHydratedRunsSeq: Record<string, number>;
  lastHydratedQuestionsSeq: Record<string, number>;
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
  resolveQuestion(questionId: string): void;
  reset(): void;
}

export function selectRunsForConversation(
  runs: Record<string, ActiveStreamRun>,
  conversationType: ConversationType,
  conversationId: string,
): ActiveStreamRun[] {
  return Object.values(runs).filter(
    (r) => r.conversationType === conversationType && r.conversationId === conversationId,
  );
}

export function selectQuestionsForConversation(
  pendingQuestions: Record<string, ScopedPendingQuestion>,
  conversationType: ConversationType,
  conversationId: string,
): ScopedPendingQuestion[] {
  return Object.values(pendingQuestions).filter(
    (q) => q.conversationType === conversationType && q.conversationId === conversationId,
  );
}

export const useStreamStore = create<StreamState>((set, get) => ({
  runs: {},
  pendingQuestions: {},
  convSeq: {},
  runSeq: {},
  endedRunSeq: {},
  questionSeq: {},
  resolvedQuestionSeq: {},
  lastHydratedRunsSeq: {},
  lastHydratedQuestionsSeq: {},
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
      return state;
    });
  },
  hydrateActiveRuns(conversationType, conversationId, items, fetchedAtSeq) {
    set((state) => {
      const key = convKey(conversationType, conversationId);
      const currentSeq = state.convSeq[key] ?? 0;
      const lastHydrated = state.lastHydratedRunsSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) {
        return state;
      }
      const cutoff = fetchedAtSeq ?? currentSeq;

      // Per-runId merge:
      // - Local runs in this conversation with runSeq <= cutoff and absent from snapshot were ended offline -> remove.
      // - Local runs with runSeq > cutoff received live WS events while snapshot was in flight -> preserve.
      // - Snapshot runs whose endedRunSeq > cutoff already ended via live WS -> skip.
      const next: Record<string, ActiveStreamRun> = {};
      const nextRunSeq: Record<string, number> = { ...state.runSeq };
      for (const [rid, run] of Object.entries(state.runs)) {
        if (run.conversationType !== conversationType || run.conversationId !== conversationId) {
          next[rid] = run;
        } else if ((state.runSeq[rid] ?? 0) > cutoff) {
          next[rid] = run;
        }
      }
      for (const item of items) {
        if ((state.endedRunSeq[item.runId] ?? 0) > cutoff) continue;
        if ((state.runSeq[item.runId] ?? 0) > cutoff && next[item.runId]) continue;
        next[item.runId] = {
          ...item,
          conversationType,
          conversationId,
        };
        nextRunSeq[item.runId] = cutoff;
      }
      return {
        runs: next,
        runSeq: nextRunSeq,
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
      const currentSeq = state.convSeq[key] ?? 0;
      const lastHydrated = state.lastHydratedQuestionsSeq[key] ?? 0;
      if (fetchedAtSeq !== undefined && fetchedAtSeq < lastHydrated) {
        return state;
      }
      const cutoff = fetchedAtSeq ?? currentSeq;

      // Per-questionId merge:
      // - Local questions with questionSeq <= cutoff and absent from snapshot were resolved/canceled offline -> remove.
      // - Local questions with questionSeq > cutoff arrived via live WS while snapshot was in flight -> preserve.
      // - Snapshot questions resolved or belonging to a run ended after cutoff -> skip.
      const next: Record<string, ScopedPendingQuestion> = {};
      const nextQuestionSeq: Record<string, number> = { ...state.questionSeq };
      for (const [qid, q] of Object.entries(state.pendingQuestions)) {
        if (q.conversationType !== conversationType || q.conversationId !== conversationId) {
          next[qid] = q;
        } else if ((state.questionSeq[qid] ?? 0) > cutoff) {
          next[qid] = q;
        }
      }
      for (const item of items) {
        if ((state.resolvedQuestionSeq[item.questionId] ?? 0) > cutoff) continue;
        if ((state.endedRunSeq[item.runId] ?? 0) > cutoff) continue;
        if ((state.questionSeq[item.questionId] ?? 0) > cutoff && next[item.questionId]) continue;
        next[item.questionId] = {
          ...item,
          conversationType,
          conversationId,
        };
        nextQuestionSeq[item.questionId] = cutoff;
      }
      return {
        pendingQuestions: next,
        questionSeq: nextQuestionSeq,
        lastHydratedQuestionsSeq: {
          ...state.lastHydratedQuestionsSeq,
          [key]: Math.max(lastHydrated, cutoff),
        },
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
      convSeq: {},
      runSeq: {},
      endedRunSeq: {},
      questionSeq: {},
      resolvedQuestionSeq: {},
      lastHydratedRunsSeq: {},
      lastHydratedQuestionsSeq: {},
    }),
}));
