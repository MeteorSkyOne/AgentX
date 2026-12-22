import type {
  AgentGoal,
  AgentPlan,
  ContextUsage,
  ProcessItem,
  RuntimeEvent,
  RuntimeUsage,
} from "@agentx/plugin-sdk";
import {
  type AgyRecord,
  arrVal,
  firstNonEmpty,
  mapVal,
  numVal,
  parseAgyContextUsage,
  strVal,
} from "./model.ts";

interface TrackedTool {
  name: string;
  input: unknown;
  parentToolCallId: string;
  started: boolean;
  completed: boolean;
  isSubagent: boolean;
}

export interface AgyTurnState {
  text: string;
  thinking: string;
  tools: Map<string, TrackedTool>;
  plan?: AgentPlan;
  goal?: AgentGoal;
  goalStartedAtMs?: number;
  contextUsage?: ContextUsage;
  startedAtMs: number;
}

export function createAgyTurnState(prompt: string, startedAtMs = Date.now()): AgyTurnState {
  const goal = initialGoalFromPrompt(prompt);
  return {
    text: "",
    thinking: "",
    tools: new Map(),
    goal,
    goalStartedAtMs: goal ? startedAtMs : undefined,
    startedAtMs,
  };
}

function initialGoalFromPrompt(prompt: string): AgentGoal | undefined {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith("/goal")) return undefined;
  const rest = trimmed.slice("/goal".length).trim();
  if (!rest) return undefined;
  const lower = rest.toLowerCase();
  if (lower === "clear" || lower === "off" || lower === "stop") {
    return { objective: "", status: "cleared" };
  }
  return { objective: rest, status: "active" };
}

export function initialAgyTurnEvents(state: AgyTurnState): RuntimeEvent[] {
  if (!state.goal) return [];
  return [{ type: "delta", text: "", goal: { ...state.goal } }];
}

export function finishAgyGoal(
  state: AgyTurnState,
  stopReason: string,
  totalTokens?: number,
): AgentGoal | undefined {
  if (state.goal?.status !== "active") return state.goal;
  const next: AgentGoal = { ...state.goal };
  if (state.goalStartedAtMs !== undefined) {
    next.timeUsedSeconds = Math.max(0, Math.floor((Date.now() - state.goalStartedAtMs) / 1_000));
  }
  if (totalTokens !== undefined) {
    next.tokensUsed = totalTokens;
  }
  const norm = stopReason.trim().toLowerCase();
  if (!norm || norm === "end_turn") next.status = "complete";
  else if (norm === "cancelled" || norm === "canceled") next.status = "paused";
  else if (norm === "max_tokens" || norm === "max_turn_requests") next.status = "budget_limited";
  else if (
    norm === "blocked" ||
    norm === "usage_limited" ||
    norm === "cleared" ||
    norm === "paused"
  ) {
    next.status = norm;
  } else {
    next.status = "complete";
  }
  state.goal = next;
  return next;
}

function flushThinking(state: AgyTurnState): RuntimeEvent | undefined {
  if (!state.thinking) return undefined;
  const thought = state.thinking.trim();
  state.thinking = "";
  if (!thought) return undefined;
  return {
    type: "delta",
    text: "",
    thinking: thought,
    process: [{ type: "thinking", text: thought }],
  };
}

function promotePreToolText(state: AgyTurnState): RuntimeEvent | undefined {
  if (!state.text) return undefined;
  const preText = state.text.trim();
  state.text = "";
  if (!preText) {
    return { type: "delta", text: "", clearText: true };
  }
  return {
    type: "delta",
    text: "",
    clearText: true,
    process: [{ type: "commentary", text: preText }],
  };
}

function extractUpdateText(update: AgyRecord): string {
  const content = mapVal(update, "content");
  if (content) {
    const t = strVal(content, "text");
    if (t) return t;
  }
  return strVal(update, "text");
}

function isTerminalToolStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "error" ||
    status === "cancelled" ||
    status === "canceled"
  );
}

function normalizeToolResultStatus(status: string): string {
  if (status === "failed" || status === "error") return "failed";
  if (status === "cancelled" || status === "canceled") return "canceled";
  return "completed";
}

function toolInputFromUpdate(update: AgyRecord): unknown {
  if (update.rawInput !== undefined && update.rawInput !== null) {
    if (
      typeof update.rawInput !== "object" ||
      Object.keys(update.rawInput as AgyRecord).length > 0
    ) {
      return update.rawInput;
    }
  }
  if (update.args !== undefined && update.args !== null) {
    if (typeof update.args !== "object" || Object.keys(update.args as AgyRecord).length > 0) {
      return update.args;
    }
  }
  const locs = arrVal(update, "locations");
  if (locs.length > 0 && locs[0] && typeof locs[0] === "object") {
    const p = strVal(locs[0] as AgyRecord, "path");
    if (p) return { path: p };
  }
  return undefined;
}

function extractContentListText(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (const item of v) {
      if (!item || typeof item !== "object") continue;
      const rec = item as AgyRecord;
      const t = strVal(rec, "text") || strVal(mapVal(rec, "content"), "text");
      if (t) {
        parts.push(t);
        continue;
      }
      if (strVal(rec, "type") === "diff") {
        const p = strVal(rec, "path");
        if (p) parts.push(`Updated ${p}`);
      }
    }
    return parts.join("\n");
  }
  if (v && typeof v === "object") {
    const rec = v as AgyRecord;
    return strVal(rec, "text") || strVal(mapVal(rec, "content"), "text");
  }
  return "";
}

function toolOutputFromUpdate(update: AgyRecord): unknown {
  if (update.rawOutput !== undefined && update.rawOutput !== null) return update.rawOutput;
  if (update.content !== undefined && update.content !== null) {
    const text = extractContentListText(update.content);
    return text || update.content;
  }
  return undefined;
}

function handleToolUpdate(kind: string, update: AgyRecord, state: AgyTurnState): ProcessItem[] {
  const callId = firstNonEmpty(strVal(update, "toolCallId"), strVal(update, "id"));
  const name = firstNonEmpty(
    strVal(update, "name"),
    strVal(update, "toolName"),
    strVal(update, "title"),
    strVal(update, "kind"),
  );
  const parentId = firstNonEmpty(
    strVal(update, "parentToolCallId"),
    strVal(mapVal(update, "_meta"), "parentToolCallId"),
  );
  const input = toolInputFromUpdate(update);
  const status = strVal(update, "status").trim().toLowerCase();

  let entry = callId ? state.tools.get(callId) : undefined;
  if (!entry) {
    entry = {
      name,
      input,
      parentToolCallId: parentId,
      started: false,
      completed: false,
      isSubagent: name === "invoke_subagent" && !parentId,
    };
    if (callId) state.tools.set(callId, entry);
  } else {
    if (!entry.name && name) {
      entry.name = name;
      entry.isSubagent = name === "invoke_subagent" && !entry.parentToolCallId;
    }
    if (entry.input === undefined && input !== undefined) entry.input = input;
    if (!entry.parentToolCallId && parentId) entry.parentToolCallId = parentId;
  }

  const items: ProcessItem[] = [];
  if (
    !entry.started &&
    (kind === "tool_call" ||
      status === "in_progress" ||
      status === "pending" ||
      isTerminalToolStatus(status))
  ) {
    entry.started = true;
    const callStatus = !status || isTerminalToolStatus(status) ? "in_progress" : status;
    items.push({
      type: "tool_call",
      toolName: entry.name || undefined,
      toolCallId: callId || undefined,
      status: callStatus,
      input: entry.input,
      parentToolCallId: entry.parentToolCallId || undefined,
    });
    if (entry.isSubagent && callId) {
      items.push({ type: "subagent_started", toolCallId: callId });
    }
  }

  if (!entry.completed && isTerminalToolStatus(status)) {
    entry.completed = true;
    const normStatus = normalizeToolResultStatus(status);
    items.push({
      type: "tool_result",
      toolName: entry.name || undefined,
      toolCallId: callId || undefined,
      status: normStatus,
      input: entry.input,
      output: toolOutputFromUpdate(update),
      parentToolCallId: entry.parentToolCallId || undefined,
    });
    if (entry.isSubagent && callId) {
      items.push({
        type: "subagent_completed",
        toolCallId: callId,
        status: normStatus === "failed" ? "failed" : "completed",
      });
    }
  }
  return items;
}

function normalizePlanStepStatus(raw: string): "pending" | "in_progress" | "completed" {
  const v = raw.trim().toLowerCase();
  if (v === "completed" || v === "done") return "completed";
  if (v === "in_progress" || v === "running" || v === "active") return "in_progress";
  return "pending";
}

function parsePlanUpdate(update: AgyRecord): AgentPlan {
  const steps: AgentPlan["steps"] = [];
  for (const raw of arrVal(update, "entries")) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as AgyRecord;
    const step = firstNonEmpty(
      strVal(rec, "content"),
      strVal(rec, "step"),
      strVal(rec, "title"),
    ).trim();
    if (!step) continue;
    steps.push({ step, status: normalizePlanStepStatus(strVal(rec, "status")) });
  }
  return {
    explanation: strVal(update, "explanation").trim() || undefined,
    steps,
  };
}

export function applyAgyUpdate(update: AgyRecord | undefined, state: AgyTurnState): RuntimeEvent[] {
  if (!update) return [];
  const kind = strVal(update, "sessionUpdate");
  const events: RuntimeEvent[] = [];

  if (kind === "agent_thought_chunk") {
    const chunk = extractUpdateText(update);
    if (chunk) state.thinking += chunk;
  } else if (kind === "agent_message_chunk") {
    const flushed = flushThinking(state);
    if (flushed) events.push(flushed);
    const chunk = extractUpdateText(update);
    if (chunk) {
      state.text += chunk;
      events.push({ type: "delta", text: chunk });
    }
  } else if (kind === "tool_call" || kind === "tool_call_update") {
    const flushed = flushThinking(state);
    if (flushed) events.push(flushed);
    const items = handleToolUpdate(kind, update, state);
    // A late result or duplicate status can arrive after the answer has started.
    // Only a new tool invocation makes the preceding text commentary.
    if (
      items[0]?.type === "tool_call" &&
      !items[0].parentToolCallId &&
      !items.some((item) => item.type === "tool_result")
    ) {
      const promoted = promotePreToolText(state);
      if (promoted) events.push(promoted);
    }
    if (items.length > 0) events.push({ type: "delta", text: "", process: items });
  } else if (kind === "plan") {
    const flushed = flushThinking(state);
    if (flushed) events.push(flushed);
    const plan = parsePlanUpdate(update);
    state.plan = plan;
    events.push({ type: "delta", text: "", plan });
  } else if (kind === "usage_update") {
    const usage = parseAgyContextUsage(update);
    if (usage) state.contextUsage = usage;
  }
  return events;
}

export function flushAgyRemaining(state: AgyTurnState): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const flushed = flushThinking(state);
  if (flushed) events.push(flushed);

  const dangling: ProcessItem[] = [];
  for (const [callId, tool] of state.tools) {
    if (tool.isSubagent && tool.started && !tool.completed) {
      tool.completed = true;
      dangling.push({ type: "subagent_completed", toolCallId: callId, status: "completed" });
    }
  }
  if (dangling.length > 0) {
    events.push({ type: "delta", text: "", process: dangling });
  }
  return events;
}

export function buildAgyUsage(
  promptResult: AgyRecord | undefined,
  model: string,
  durationMs: number,
  ctxUsage?: ContextUsage,
): RuntimeUsage | undefined {
  const rawUsage = mapVal(promptResult, "usage");
  const context = ctxUsage
    ? { ...ctxUsage, model: ctxUsage.model || model || undefined }
    : undefined;
  if (!rawUsage && !context) return undefined;

  const out: RuntimeUsage = {
    model: model || undefined,
    durationMs: durationMs > 0 ? durationMs : undefined,
    context,
  };
  if (rawUsage) {
    const input = numVal(rawUsage, "inputTokens");
    const output = numVal(rawUsage, "outputTokens");
    const cacheRead =
      numVal(rawUsage, "cachedReadTokens") ?? numVal(rawUsage, "cacheReadInputTokens");
    const cacheWrite =
      numVal(rawUsage, "cachedWriteTokens") ?? numVal(rawUsage, "cacheCreationInputTokens");
    const thought = numVal(rawUsage, "thoughtTokens");
    const total = numVal(rawUsage, "totalTokens");

    if (input !== undefined) out.inputTokens = input;
    if (output !== undefined) out.outputTokens = output;
    if (cacheRead !== undefined) {
      out.cachedInputTokens = cacheRead;
      out.cacheReadInputTokens = cacheRead;
    }
    if (cacheWrite !== undefined) {
      out.cacheCreationInputTokens = cacheWrite;
    }
    if (thought !== undefined && thought > 0) out.reasoningOutputTokens = thought;
    if (total !== undefined) {
      out.totalTokens = total;
    } else if (input !== undefined || output !== undefined) {
      out.totalTokens = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    }
    out.raw = rawUsage;
  }
  return out;
}
