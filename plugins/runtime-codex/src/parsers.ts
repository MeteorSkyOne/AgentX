import type {
  AgentGoal,
  AgentPlan,
  ContextUsage,
  RuntimeInputRequest,
  RuntimeUsage,
} from "@agentx/plugin-sdk";

export function strField(obj: Record<string, unknown> | undefined, key: string): string {
  const val = obj?.[key];
  return typeof val === "string" ? val : "";
}

export function numField(
  obj: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const val = obj?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function normalizeCodexType(value: string): string {
  return value.trim().replaceAll("-", "_").toLowerCase();
}

export function parsePlanUpdate(params: Record<string, unknown>): AgentPlan {
  const rawSteps = Array.isArray(params.plan) ? params.plan : [];
  const steps: AgentPlan["steps"] = [];
  for (const raw of rawSteps) {
    if (typeof raw !== "object" || raw === null) continue;
    const stepObj = raw as Record<string, unknown>;
    const step = strField(stepObj, "step").trim();
    if (!step) continue;
    const norm = normalizeCodexType(strField(stepObj, "status"));
    const status =
      norm === "completed" || norm === "done"
        ? "completed"
        : norm === "in_progress" || norm === "inprogress" || norm === "running"
          ? "in_progress"
          : "pending";
    steps.push({ step, status });
  }
  return {
    explanation: strField(params, "explanation").trim(),
    steps,
  };
}

export function parseGoalState(goal: Record<string, unknown> | undefined): AgentGoal | null {
  if (!goal) return null;
  const objective = strField(goal, "objective").trim();
  if (!objective) return null;
  const raw = normalizeCodexType(strField(goal, "status"));
  const status: AgentGoal["status"] =
    raw === "complete" || raw === "completed" || raw === "done"
      ? "complete"
      : raw === "paused"
        ? "paused"
        : raw === "blocked" || raw === "failed" || raw === "error"
          ? "blocked"
          : raw === "usage_limited"
            ? "usage_limited"
            : raw === "budget_limited"
              ? "budget_limited"
              : raw === "cleared" || raw === "canceled" || raw === "cancelled"
                ? "cleared"
                : "active";
  return {
    objective,
    status,
    tokensUsed: numField(goal, "tokensUsed"),
    tokenBudget: numField(goal, "tokenBudget"),
    timeUsedSeconds: numField(goal, "timeUsedSeconds"),
  };
}

export interface TokenUsageBreakdown {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

export const ZERO_TOKEN_TOTALS: TokenUsageBreakdown = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
};

function parseTokenBreakdown(
  obj: Record<string, unknown> | undefined,
): TokenUsageBreakdown | undefined {
  if (!obj) return undefined;
  const inputTokens = numField(obj, "inputTokens");
  const cachedInputTokens = numField(obj, "cachedInputTokens");
  const outputTokens = numField(obj, "outputTokens");
  const reasoningOutputTokens = numField(obj, "reasoningOutputTokens");
  const totalTokens = numField(obj, "totalTokens");
  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    reasoningOutputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function subOpt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return undefined;
  return Math.max(0, a - (b ?? 0));
}

function subtractBreakdown(
  total: TokenUsageBreakdown,
  baseline: TokenUsageBreakdown,
): TokenUsageBreakdown {
  return {
    inputTokens: subOpt(total.inputTokens, baseline.inputTokens),
    cachedInputTokens: subOpt(total.cachedInputTokens, baseline.cachedInputTokens),
    outputTokens: subOpt(total.outputTokens, baseline.outputTokens),
    reasoningOutputTokens: subOpt(total.reasoningOutputTokens, baseline.reasoningOutputTokens),
    totalTokens: subOpt(total.totalTokens, baseline.totalTokens),
  };
}

function parseContextUsage(
  usage: Record<string, unknown>,
  model: string,
  source: string,
): ContextUsage | undefined {
  const last =
    (usage.last as Record<string, unknown> | undefined) ??
    (usage.total as Record<string, unknown> | undefined) ??
    (usage.totalTokenUsage as Record<string, unknown> | undefined);
  if (!last) return undefined;
  const totalTokens = numField(last, "totalTokens");
  const windowTokens =
    numField(usage, "modelContextWindow") ?? numField(last, "modelContextWindow");
  let usedPercent = numField(usage, "usedPercent") ?? numField(last, "usedPercent");
  if (
    usedPercent === undefined &&
    totalTokens !== undefined &&
    windowTokens !== undefined &&
    windowTokens > 0
  ) {
    usedPercent = (totalTokens / windowTokens) * 100;
  }
  return {
    totalTokens,
    inputTokens: numField(last, "inputTokens"),
    cachedInputTokens: numField(last, "cachedInputTokens"),
    outputTokens: numField(last, "outputTokens"),
    reasoningOutputTokens: numField(last, "reasoningOutputTokens"),
    contextWindowTokens: windowTokens,
    usedPercent,
    model: model || strField(usage, "model") || undefined,
    source,
  };
}

export interface ComputedThreadTokenUsage {
  usage: RuntimeUsage;
  total?: TokenUsageBreakdown;
  inferredBaseline?: TokenUsageBreakdown;
}

export function extractThreadTokenTotals(
  params: Record<string, unknown>,
): TokenUsageBreakdown | undefined {
  const usage =
    (params.tokenUsage as Record<string, unknown> | undefined) ??
    (params.token_usage as Record<string, unknown> | undefined);
  if (!usage) return undefined;
  return parseTokenBreakdown(
    (usage.total as Record<string, unknown> | undefined) ??
      (usage.totalTokenUsage as Record<string, unknown> | undefined),
  );
}

export function computeThreadTokenUsage(
  params: Record<string, unknown>,
  fallbackModel = "",
  baseline?: TokenUsageBreakdown,
): ComputedThreadTokenUsage | undefined {
  const usage =
    (params.tokenUsage as Record<string, unknown> | undefined) ??
    (params.token_usage as Record<string, unknown> | undefined);
  if (!usage) return undefined;

  const last = parseTokenBreakdown(usage.last as Record<string, unknown> | undefined);
  const total = parseTokenBreakdown(
    (usage.total as Record<string, unknown> | undefined) ??
      (usage.totalTokenUsage as Record<string, unknown> | undefined),
  );
  if (!last && !total) return undefined;

  const context = parseContextUsage(usage, fallbackModel, "thread/tokenUsage/updated");
  let effectiveBaseline = baseline;
  let inferredBaseline: TokenUsageBreakdown | undefined;
  let turnBreakdown: TokenUsageBreakdown;

  if (total) {
    if (!effectiveBaseline) {
      if (
        last &&
        total.totalTokens !== undefined &&
        last.totalTokens !== undefined &&
        total.totalTokens >= last.totalTokens
      ) {
        inferredBaseline = subtractBreakdown(total, last);
        effectiveBaseline = inferredBaseline;
      } else {
        effectiveBaseline = ZERO_TOKEN_TOTALS;
      }
    }
    const baselineTotal = effectiveBaseline.totalTokens ?? 0;
    if (total.totalTokens !== undefined && total.totalTokens < baselineTotal) {
      // Counter reset or compacted below baseline: fall back to last snapshot.
      turnBreakdown = last ?? total;
    } else {
      turnBreakdown = subtractBreakdown(total, effectiveBaseline);
    }
  } else {
    turnBreakdown = last as TokenUsageBreakdown;
  }

  return {
    usage: {
      model: context?.model || fallbackModel || undefined,
      inputTokens: turnBreakdown.inputTokens,
      outputTokens: turnBreakdown.outputTokens,
      cachedInputTokens: turnBreakdown.cachedInputTokens,
      reasoningOutputTokens: turnBreakdown.reasoningOutputTokens,
      totalTokens: turnBreakdown.totalTokens,
      context,
    },
    total,
    inferredBaseline,
  };
}

export function parseTurnUsage(params: Record<string, unknown>): RuntimeUsage | undefined {
  const turn = params.turn as Record<string, unknown> | undefined;
  const usage = turn?.tokenUsage as Record<string, unknown> | undefined;
  const last = usage?.last as Record<string, unknown> | undefined;
  if (!turn || !usage || !last) return undefined;
  const model = strField(turn, "model");
  return {
    model: model || undefined,
    inputTokens: numField(last, "inputTokens"),
    outputTokens: numField(last, "outputTokens"),
    cachedInputTokens: numField(last, "cachedInputTokens"),
    reasoningOutputTokens: numField(last, "reasoningOutputTokens"),
    totalTokens: numField(last, "totalTokens"),
    context: parseContextUsage(usage, model, "turn.completed"),
  };
}

export function parseThreadTokenUsage(
  params: Record<string, unknown>,
  fallbackModel = "",
): RuntimeUsage | undefined {
  return computeThreadTokenUsage(params, fallbackModel)?.usage;
}

export function parseUserInputRequests(
  params: Record<string, unknown>,
  makeQuestionId: () => string,
): Array<{ request: RuntimeInputRequest; questionRefId: string }> {
  const results: Array<{ request: RuntimeInputRequest; questionRefId: string }> = [];

  if (Array.isArray(params.questions) && params.questions.length > 0) {
    for (let i = 0; i < params.questions.length; i++) {
      const q = params.questions[i] as Record<string, unknown> | undefined;
      if (!q || typeof q !== "object") continue;
      const question = strField(q, "question") || "The agent is requesting input";
      const questionRefId = strField(q, "id") || `q${i}`;
      const options: RuntimeInputRequest["options"] = [];
      if (Array.isArray(q.options)) {
        for (const rawOpt of q.options) {
          if (typeof rawOpt !== "object" || rawOpt === null) continue;
          const opt = rawOpt as Record<string, unknown>;
          const label = strField(opt, "label");
          if (label) {
            options.push({
              label,
              description: strField(opt, "description") || undefined,
            });
          }
        }
      }
      results.push({
        request: { questionId: makeQuestionId(), question, options },
        questionRefId,
      });
    }
    if (results.length > 0) return results;
  }

  const question =
    strField(params, "question") || strField(params, "prompt") || "The agent is requesting input";
  return [
    { request: { questionId: makeQuestionId(), question, options: [] }, questionRefId: "q0" },
  ];
}

export function extractTurnError(params: Record<string, unknown>): string {
  const turn = params.turn as Record<string, unknown> | undefined;
  const errObj = turn?.error as Record<string, unknown> | undefined;
  const msg =
    strField(errObj, "message") ||
    strField(params, "message") ||
    (typeof turn?.error === "string" ? turn.error : "") ||
    "codex turn failed";
  const details = strField(errObj, "additionalDetails");
  const full = details && !msg.includes(details) ? `${msg}: ${details}` : msg;
  return full.length > 4000 ? `${full.slice(0, 4000)}...(truncated)` : full;
}

export function extractNotificationError(params: Record<string, unknown>): string {
  const nested = params.error as Record<string, unknown> | undefined;
  const msg =
    strField(params, "message") ||
    strField(nested, "message") ||
    (typeof params.error === "string" ? params.error : "") ||
    "codex app-server error";
  return msg.length > 4000 ? `${msg.slice(0, 4000)}...(truncated)` : msg;
}
