import type {
  Agent,
  AgentGoal,
  AgentPlan,
  Message,
  MessageMetrics,
  ProcessItem,
  RuntimeUsage,
  StartSessionRequest,
  TeamMetadata,
} from "@agentx/protocol";

export function buildStartSessionRequest(params: {
  agent: Agent;
  key: string;
  workspacePath: string;
  instructionWorkspacePath?: string;
  systemPrompt: string;
  permissionMode?: string;
  previousSessionId?: string;
  freshContext: boolean;
}): StartSessionRequest {
  const { agent } = params;
  return {
    agentId: agent.id,
    workspacePath: params.workspacePath,
    instructionWorkspacePath: params.instructionWorkspacePath,
    model: agent.model,
    effort: agent.effort,
    systemPrompt: params.systemPrompt,
    systemPromptMode: agent.systemPromptMode,
    permissionMode:
      params.permissionMode?.trim() || (agent.flags.yoloMode ? "bypassPermissions" : "acceptEdits"),
    fastMode: agent.flags.fastMode,
    yoloMode: agent.flags.yoloMode,
    env: agent.env,
    sessionKey: params.key,
    previousSessionId: params.previousSessionId,
    ...(params.freshContext ? { freshContext: true } : {}),
    runtimeConfig: agent.runtimeConfig,
  };
}

export interface BuildReplyMetadataInput {
  replyMetadata?: Record<string, unknown>;
  runId: string;
  usage?: RuntimeUsage;
  startedAt: number;
  firstTokenAt?: number;
  observedGenerationMs?: number;
  completedAt: number;
  goal?: AgentGoal;
  plan?: AgentPlan;
  team?: TeamMetadata;
  thinking: string;
  process: ProcessItem[];
}

function computeTpsSeconds(
  startedAt: number,
  completedAt: number,
  firstTokenAt: number | undefined,
): number {
  const totalSeconds = Math.max(0, (completedAt - startedAt) / 1000);
  if (firstTokenAt === undefined) {
    return totalSeconds;
  }
  const observedSeconds = Math.max(0, (completedAt - firstTokenAt) / 1000);
  if (observedSeconds < 0.25 && totalSeconds > observedSeconds) {
    return totalSeconds;
  }
  return observedSeconds;
}

function computeGenerationSeconds(params: {
  startedAt: number;
  completedAt: number;
  firstTokenAt?: number;
  observedGenerationMs?: number;
  usage?: RuntimeUsage;
}): number {
  const { startedAt, completedAt, firstTokenAt, observedGenerationMs, usage } = params;
  if (
    usage?.generationDurationMs !== undefined &&
    Number.isFinite(usage.generationDurationMs) &&
    usage.generationDurationMs > 0
  ) {
    return usage.generationDurationMs / 1000;
  }
  if (
    usage?.durationApiMs !== undefined &&
    Number.isFinite(usage.durationApiMs) &&
    usage.durationApiMs > 0
  ) {
    return usage.durationApiMs / 1000;
  }
  if (
    observedGenerationMs !== undefined &&
    Number.isFinite(observedGenerationMs) &&
    observedGenerationMs > 0
  ) {
    return observedGenerationMs / 1000;
  }
  return computeTpsSeconds(startedAt, completedAt, firstTokenAt);
}

export function computeMessageMetrics(params: {
  startedAt: number;
  firstTokenAt?: number;
  observedGenerationMs?: number;
  completedAt: number;
  usage?: RuntimeUsage;
}): MessageMetrics | undefined {
  const { startedAt, completedAt, observedGenerationMs, usage } = params;
  const firstTokenAt = usage?.firstTokenAt ?? params.firstTokenAt;
  const ttftMs = firstTokenAt !== undefined ? Math.max(0, firstTokenAt - startedAt) : undefined;
  const wallDurationMs = Math.max(0, completedAt - startedAt);
  const durationMs =
    wallDurationMs > 0 || usage?.durationMs === undefined ? wallDurationMs : usage.durationMs;
  const inputTokens = usage?.inputTokens;
  const outputTokens = usage?.outputTokens;
  const costUsd = usage?.totalCostUsd;

  let tps: number | undefined;
  if (outputTokens !== undefined && outputTokens > 0) {
    const genSeconds = computeGenerationSeconds({
      startedAt,
      completedAt,
      firstTokenAt,
      observedGenerationMs,
      usage,
    });
    const effectiveSeconds = genSeconds > 0 ? genSeconds : Math.max(0.001, durationMs / 1000);
    tps = Number((outputTokens / effectiveSeconds).toFixed(2));
  }

  const metrics: MessageMetrics = {};
  if (ttftMs !== undefined) metrics.ttftMs = ttftMs;
  if (tps !== undefined) metrics.tps = tps;
  if (inputTokens !== undefined) metrics.inputTokens = inputTokens;
  if (outputTokens !== undefined) metrics.outputTokens = outputTokens;
  if (costUsd !== undefined) metrics.costUsd = costUsd;
  if (durationMs !== undefined) metrics.durationMs = durationMs;

  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

export function buildReplyMessageMetadata(input: BuildReplyMetadataInput): Record<string, unknown> {
  const metrics = computeMessageMetrics({
    startedAt: input.startedAt,
    firstTokenAt: input.firstTokenAt,
    observedGenerationMs: input.observedGenerationMs,
    completedAt: input.completedAt,
    usage: input.usage,
  });

  const meta: Record<string, unknown> = {
    ...(input.replyMetadata ?? {}),
    runId: input.runId,
  };
  if (input.usage !== undefined) meta.usage = input.usage;
  if (input.usage?.context !== undefined) meta.contextUsage = input.usage.context;
  if (metrics !== undefined) meta.metrics = metrics;
  if (input.goal !== undefined) meta.goal = input.goal;
  if (input.plan !== undefined) meta.plan = input.plan;
  if (input.team !== undefined) meta.team = input.team;
  if (input.thinking.trim().length > 0) meta.thinking = input.thinking;
  if (input.process.length > 0) meta.process = input.process;
  return meta;
}

export interface ProcessItemDetailResult {
  item: Record<string, unknown>;
  result?: Record<string, unknown>;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function readStr(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

function summarizeProcessItem(
  item: Record<string, unknown>,
  index: number,
): Record<string, unknown> {
  const type = readStr(item, "type") || "unknown";
  const summary: Record<string, unknown> = {
    type,
    processIndex: index,
  };
  const toolName = readStr(item, "toolName", "tool_name");
  if (toolName) summary.toolName = toolName;
  const toolCallId = readStr(item, "toolCallId", "tool_call_id");
  if (toolCallId) summary.toolCallId = toolCallId;
  const status = readStr(item, "status");
  if (status) summary.status = status;
  if (typeof item.createdAt === "number") summary.createdAt = item.createdAt;
  const parentToolCallId = readStr(item, "parentToolCallId", "parent_tool_call_id");
  if (parentToolCallId) summary.parentToolCallId = parentToolCallId;

  if (type === "thinking" || type === "commentary") {
    if (typeof item.text === "string") summary.text = item.text;
    return summary;
  }
  if (type === "subagent_started" || type === "subagent_completed") {
    return summary;
  }
  if (type === "tool_call" && toolName === "Skill") {
    const inp = asRecord(item.input);
    if (inp) {
      const skillSummary: Record<string, string> = {};
      if (typeof inp.skill === "string") skillSummary.skill = inp.skill;
      if (typeof inp.args === "string") skillSummary.args = inp.args;
      if (Object.keys(skillSummary).length > 0) summary.input = skillSummary;
    }
  }
  summary.hasDetails = true;
  return summary;
}

export function redactMessageProcessDetails(message: Message): Message {
  const rawProcess = message.metadata?.process;
  if (!Array.isArray(rawProcess) || rawProcess.length === 0) {
    return message;
  }
  const summaries: Record<string, unknown>[] = [];
  for (let i = 0; i < rawProcess.length; i++) {
    const item = asRecord(rawProcess[i]);
    if (!item) continue;
    summaries.push(summarizeProcessItem(item, i));
  }
  return {
    ...message,
    metadata: {
      ...message.metadata,
      process: summaries,
    },
  };
}

export function redactMessagesProcessDetails(messages: Message[]): Message[] {
  return messages.map(redactMessageProcessDetails);
}

export function lookupMessageProcessItem(
  message: Message,
  index: number,
): ProcessItemDetailResult | null {
  const rawProcess = message.metadata?.process;
  if (!Array.isArray(rawProcess) || index < 0 || index >= rawProcess.length) {
    return null;
  }
  const target = asRecord(rawProcess[index]);
  if (!target) return null;
  const item: Record<string, unknown> = { ...target, processIndex: index };

  const itemType = readStr(item, "type");
  if (itemType === "tool_call") {
    const callId = readStr(item, "toolCallId", "tool_call_id");
    const toolName = readStr(item, "toolName", "tool_name");
    for (let i = index + 1; i < rawProcess.length; i++) {
      const cand = asRecord(rawProcess[i]);
      if (!cand || readStr(cand, "type") !== "tool_result") continue;
      const candCallId = readStr(cand, "toolCallId", "tool_call_id");
      const candTool = readStr(cand, "toolName", "tool_name");
      if (callId) {
        if (candCallId !== callId) continue;
      } else if (toolName && candTool && candTool !== toolName) {
        continue;
      }
      return {
        item,
        result: { ...cand, processIndex: i },
      };
    }
  }

  return { item };
}
