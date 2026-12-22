import type {
  AgentGoal,
  AgentPlan,
  BackgroundTask,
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
  startedAt?: number;
  elapsedMs?: number;
  sampledAt?: number;
  error?: string;
}

/** Anchor a server duration to the local monotonic clock for display between updates. */
export function sampleRunTime(
  sample: Pick<ActiveStreamRun, "startedAt" | "elapsedMs">,
  previous?: ActiveStreamRun,
) {
  const startedAt = sample.startedAt ?? previous?.startedAt;
  const elapsedMs = sample.elapsedMs ?? previous?.elapsedMs;
  const cached = previous?.elapsedMs !== undefined && previous.elapsedMs >= (elapsedMs ?? 0);
  return {
    startedAt,
    elapsedMs: cached ? previous.elapsedMs : elapsedMs,
    sampledAt: cached ? previous.sampledAt : performance.now(),
  };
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

export interface ScopedBackgroundTask extends BackgroundTask {
  conversationType: ConversationType;
  conversationId: string;
}

export function convKey(conversationType: ConversationType, conversationId: string): string {
  return `${conversationType}:${conversationId}`;
}

export function bgTaskAgentKey(
  conversationType: ConversationType,
  conversationId: string,
  agentId: string,
): string {
  return `${conversationType}:${conversationId}:${agentId}`;
}

export function bgTaskKey(
  conversationType: ConversationType,
  conversationId: string,
  agentId: string,
  taskId: string,
): string {
  return `${conversationType}:${conversationId}:${agentId}:${taskId}`;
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
    next[item.runId] = {
      ...item,
      ...sampleRunTime(item, runs[item.runId]),
      conversationType,
      conversationId,
    };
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

export function mergeBackgroundTasksSnapshot(params: {
  conversationType: ConversationType;
  conversationId: string;
  items: BackgroundTask[];
  cutoff: number;
  backgroundTasks: Record<string, ScopedBackgroundTask>;
  bgTaskAgentSeq: Record<string, number>;
}): {
  backgroundTasks: Record<string, ScopedBackgroundTask>;
  bgTaskAgentSeq: Record<string, number>;
} {
  const { conversationType, conversationId, items, cutoff, backgroundTasks, bgTaskAgentSeq } =
    params;
  const next: Record<string, ScopedBackgroundTask> = {};
  const nextAgentSeq: Record<string, number> = { ...bgTaskAgentSeq };

  for (const [key, task] of Object.entries(backgroundTasks)) {
    if (task.conversationType !== conversationType || task.conversationId !== conversationId) {
      next[key] = task;
      continue;
    }
    const aKey = bgTaskAgentKey(conversationType, conversationId, task.agentId);
    if ((bgTaskAgentSeq[aKey] ?? 0) > cutoff) {
      next[key] = task;
    }
  }

  for (const item of items) {
    if (item.status !== "running") continue;
    const aKey = bgTaskAgentKey(conversationType, conversationId, item.agentId);
    if ((bgTaskAgentSeq[aKey] ?? 0) > cutoff) continue;
    const tKey = bgTaskKey(conversationType, conversationId, item.agentId, item.id);
    next[tKey] = { ...item, conversationType, conversationId };
    nextAgentSeq[aKey] = Math.max(nextAgentSeq[aKey] ?? 0, cutoff);
  }

  return { backgroundTasks: next, bgTaskAgentSeq: nextAgentSeq };
}

export function applyBackgroundTasksUpdated(params: {
  conversationType: ConversationType;
  conversationId: string;
  agentId: string;
  tasks: BackgroundTask[];
  seq: number;
  backgroundTasks: Record<string, ScopedBackgroundTask>;
  bgTaskAgentSeq: Record<string, number>;
}): {
  backgroundTasks: Record<string, ScopedBackgroundTask>;
  bgTaskAgentSeq: Record<string, number>;
} {
  const { conversationType, conversationId, agentId, tasks, seq, backgroundTasks, bgTaskAgentSeq } =
    params;
  const nextTasks: Record<string, ScopedBackgroundTask> = {};
  for (const [k, t] of Object.entries(backgroundTasks)) {
    if (
      t.conversationType === conversationType &&
      t.conversationId === conversationId &&
      t.agentId === agentId
    ) {
      continue;
    }
    nextTasks[k] = t;
  }
  for (const t of tasks) {
    if (t.status !== "running") continue;
    nextTasks[bgTaskKey(conversationType, conversationId, agentId, t.id)] = {
      ...t,
      agentId,
      conversationType,
      conversationId,
    };
  }
  const aKey = bgTaskAgentKey(conversationType, conversationId, agentId);
  return { backgroundTasks: nextTasks, bgTaskAgentSeq: { ...bgTaskAgentSeq, [aKey]: seq } };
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

export function selectQueueForConversation(
  queuedPrompts: Record<string, ScopedQueuedPrompt>,
  conversationType: ConversationType,
  conversationId: string,
): ScopedQueuedPrompt[] {
  return Object.values(queuedPrompts)
    .filter((q) => q.conversationType === conversationType && q.conversationId === conversationId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function selectBackgroundTasksForConversation(
  backgroundTasks: Record<string, ScopedBackgroundTask>,
  conversationType: ConversationType,
  conversationId: string,
): ScopedBackgroundTask[] {
  return Object.values(backgroundTasks)
    .filter(
      (t) =>
        t.conversationType === conversationType &&
        t.conversationId === conversationId &&
        t.status === "running",
    )
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}
