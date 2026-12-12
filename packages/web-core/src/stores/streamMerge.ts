import type {
  AgentGoal,
  AgentPlan,
  ConversationType,
  InputRequestPayload,
  ProcessItem,
  TeamMetadata,
} from "@agentx/protocol";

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
  team?: TeamMetadata;
}

export interface ScopedPendingQuestion extends InputRequestPayload {
  conversationType?: ConversationType;
  conversationId?: string;
}

export interface ScopedQueuedPrompt {
  queueId: string;
  messageId: string;
  agentId: string;
  conversationType?: ConversationType;
  conversationId?: string;
  body: string;
  canSteer: boolean;
  createdAt: number;
}

export function convKey(conversationType: ConversationType, conversationId: string): string {
  return `${conversationType}:${conversationId}`;
}

export function mergeActiveRunsSnapshot(params: {
  conversationType: ConversationType;
  conversationId: string;
  items: ActiveStreamRun[];
  cutoff: number;
  runs: Record<string, ActiveStreamRun>;
  runSeq: Record<string, number>;
  endedRunSeq: Record<string, number>;
}): { runs: Record<string, ActiveStreamRun>; runSeq: Record<string, number> } {
  const { conversationType, conversationId, items, cutoff, runs, runSeq, endedRunSeq } = params;
  const next: Record<string, ActiveStreamRun> = {};
  const nextRunSeq: Record<string, number> = { ...runSeq };
  for (const [rid, run] of Object.entries(runs)) {
    if (run.conversationType !== conversationType || run.conversationId !== conversationId) {
      next[rid] = run;
    } else if ((runSeq[rid] ?? 0) > cutoff) {
      next[rid] = run;
    }
  }
  for (const item of items) {
    if ((endedRunSeq[item.runId] ?? 0) > cutoff) continue;
    if ((runSeq[item.runId] ?? 0) > cutoff && next[item.runId]) continue;
    next[item.runId] = { ...item, conversationType, conversationId };
    nextRunSeq[item.runId] = cutoff;
  }
  return { runs: next, runSeq: nextRunSeq };
}

export function mergePendingQuestionsSnapshot(params: {
  conversationType: ConversationType;
  conversationId: string;
  items: ScopedPendingQuestion[];
  cutoff: number;
  pendingQuestions: Record<string, ScopedPendingQuestion>;
  questionSeq: Record<string, number>;
  resolvedQuestionSeq: Record<string, number>;
  endedRunSeq: Record<string, number>;
}): {
  pendingQuestions: Record<string, ScopedPendingQuestion>;
  questionSeq: Record<string, number>;
} {
  const {
    conversationType,
    conversationId,
    items,
    cutoff,
    pendingQuestions,
    questionSeq,
    resolvedQuestionSeq,
    endedRunSeq,
  } = params;
  const next: Record<string, ScopedPendingQuestion> = {};
  const nextQuestionSeq: Record<string, number> = { ...questionSeq };
  for (const [qid, q] of Object.entries(pendingQuestions)) {
    if (q.conversationType !== conversationType || q.conversationId !== conversationId) {
      next[qid] = q;
    } else if ((questionSeq[qid] ?? 0) > cutoff) {
      next[qid] = q;
    }
  }
  for (const item of items) {
    if ((resolvedQuestionSeq[item.questionId] ?? 0) > cutoff) continue;
    if ((endedRunSeq[item.runId] ?? 0) > cutoff) continue;
    if ((questionSeq[item.questionId] ?? 0) > cutoff && next[item.questionId]) continue;
    next[item.questionId] = { ...item, conversationType, conversationId };
    nextQuestionSeq[item.questionId] = cutoff;
  }
  return { pendingQuestions: next, questionSeq: nextQuestionSeq };
}

export function mergeQueuedPromptsSnapshot(params: {
  conversationType: ConversationType;
  conversationId: string;
  items: ScopedQueuedPrompt[];
  cutoff: number;
  queuedPrompts: Record<string, ScopedQueuedPrompt>;
  queueSeq: Record<string, number>;
  removedQueueSeq: Record<string, number>;
}): {
  queuedPrompts: Record<string, ScopedQueuedPrompt>;
  queueSeq: Record<string, number>;
} {
  const {
    conversationType,
    conversationId,
    items,
    cutoff,
    queuedPrompts,
    queueSeq,
    removedQueueSeq,
  } = params;
  const next: Record<string, ScopedQueuedPrompt> = {};
  const nextQueueSeq: Record<string, number> = { ...queueSeq };
  for (const [qid, q] of Object.entries(queuedPrompts)) {
    if (q.conversationType !== conversationType || q.conversationId !== conversationId) {
      next[qid] = q;
    } else if ((queueSeq[qid] ?? 0) > cutoff) {
      next[qid] = q;
    }
  }
  for (const item of items) {
    if ((removedQueueSeq[item.queueId] ?? 0) > cutoff) continue;
    if ((queueSeq[item.queueId] ?? 0) > cutoff && next[item.queueId]) continue;
    next[item.queueId] = { ...item, conversationType, conversationId };
    nextQueueSeq[item.queueId] = cutoff;
  }
  return { queuedPrompts: next, queueSeq: nextQueueSeq };
}
