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
    expectedSeq?: number,
  ): void;
  hydratePendingQuestions(
    conversationType: ConversationType,
    conversationId: string,
    items: ScopedPendingQuestion[],
    expectedSeq?: number,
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
  getConversationSeq(conversationType, conversationId) {
    return get().convSeq[convKey(conversationType, conversationId)] ?? 0;
  },
  applyEvent(type, payload, scope) {
    set((state) => {
      const nextSeq =
        scope?.conversationType && scope.conversationId
          ? {
              ...state.convSeq,
              [convKey(scope.conversationType, scope.conversationId)]:
                (state.convSeq[convKey(scope.conversationType, scope.conversationId)] ?? 0) + 1,
            }
          : state.convSeq;

      if (type === "run.started") {
        const p = payload as KernelEventPayloads["run.started"];
        return {
          convSeq: nextSeq,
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
        return {
          convSeq: nextSeq,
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
        for (const [qid, q] of Object.entries(state.pendingQuestions)) {
          if (q.runId !== p.runId) nextQuestions[qid] = q;
        }
        return { convSeq: nextSeq, runs: nextRuns, pendingQuestions: nextQuestions };
      }
      return state;
    });
  },
  hydrateActiveRuns(conversationType, conversationId, items, expectedSeq) {
    set((state) => {
      const currentSeq = state.convSeq[convKey(conversationType, conversationId)] ?? 0;
      if (expectedSeq !== undefined && currentSeq !== expectedSeq) {
        return state;
      }
      const next: Record<string, ActiveStreamRun> = {};
      for (const [rid, run] of Object.entries(state.runs)) {
        if (run.conversationType !== conversationType || run.conversationId !== conversationId) {
          next[rid] = run;
        }
      }
      for (const item of items) {
        next[item.runId] = {
          ...item,
          conversationType,
          conversationId,
        };
      }
      return { runs: next };
    });
  },
  hydratePendingQuestions(conversationType, conversationId, items, expectedSeq) {
    set((state) => {
      const currentSeq = state.convSeq[convKey(conversationType, conversationId)] ?? 0;
      if (expectedSeq !== undefined && currentSeq !== expectedSeq) {
        return state;
      }
      const next: Record<string, ScopedPendingQuestion> = {};
      for (const [qid, q] of Object.entries(state.pendingQuestions)) {
        if (q.conversationType !== conversationType || q.conversationId !== conversationId) {
          next[qid] = q;
        }
      }
      for (const item of items) {
        next[item.questionId] = {
          ...item,
          conversationType,
          conversationId,
        };
      }
      return { pendingQuestions: next };
    });
  },
  resolveQuestion(questionId) {
    set((state) => {
      const next = { ...state.pendingQuestions };
      delete next[questionId];
      return { pendingQuestions: next };
    });
  },
  reset: () => set({ runs: {}, pendingQuestions: {}, convSeq: {} }),
}));
