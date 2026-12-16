import type { AgentGoal, ProcessItem, RuntimeEvent, RuntimeUsage } from "@agentx/plugin-sdk";
import {
  completedAgentMessageText,
  computeThreadTokenUsage,
  extractNotificationError,
  extractTurnError,
  isAgentMessageItem,
  itemToProcessItem,
  parseGoalState,
  parsePlanUpdate,
  parseTurnUsage,
  strField,
  type TokenUsageBreakdown,
} from "./protocol.ts";
import type { JsonRpcMessage } from "./rpc.ts";
import { CodexSubagentTracker } from "./subagents.ts";

export interface TurnNotificationState {
  accumulatedText: string;
  pendingAgentItems: Map<string, string>;
  pendingPlanItems: Map<string, string>;
  completedPlanText: string;
  streamedPlanItems: Set<string>;
  sawAssistantOutput: boolean;
  lastGoal: AgentGoal | null;
  lastUsage?: RuntimeUsage;
  turnBaselineTotals?: TokenUsageBreakdown;
  model: string;
  subagents: CodexSubagentTracker;
}

export interface NotificationApplyResult {
  events: RuntimeEvent[];
  activeTurnId?: string;
  clearActiveTurn?: boolean;
  latestThreadTotals?: TokenUsageBreakdown;
}

export function createTurnNotificationState(
  lastGoal: AgentGoal | null,
  model: string,
  turnBaselineTotals?: TokenUsageBreakdown,
): TurnNotificationState {
  return {
    accumulatedText: "",
    pendingAgentItems: new Map(),
    pendingPlanItems: new Map(),
    completedPlanText: "",
    streamedPlanItems: new Set(),
    sawAssistantOutput: false,
    lastGoal,
    turnBaselineTotals,
    model,
    subagents: new CodexSubagentTracker(),
  };
}

function joinPendingText(state: TurnNotificationState): string {
  let out = "";
  for (const text of state.pendingAgentItems.values()) out += text;
  for (const text of state.pendingPlanItems.values()) out += text;
  return out;
}

export function applyCodexNotification(
  msg: JsonRpcMessage,
  state: TurnNotificationState,
): NotificationApplyResult {
  const params = msg.params ?? {};
  const events: RuntimeEvent[] = [];

  switch (msg.method) {
    case "turn/started": {
      const t = params.turn as Record<string, unknown> | undefined;
      const tid = strField(t, "id");
      return { events, activeTurnId: tid || undefined };
    }
    case "item/agentMessage/delta": {
      const delta = strField(params, "delta");
      const itemId = strField(params, "itemId") || "__default__";
      if (delta) {
        state.sawAssistantOutput = true;
        state.pendingAgentItems.set(itemId, (state.pendingAgentItems.get(itemId) ?? "") + delta);
        events.push({ type: "delta", text: delta });
      }
      return { events };
    }
    case "item/plan/delta": {
      const delta = strField(params, "delta");
      const itemId = strField(params, "itemId") || "__plan__";
      if (delta) {
        state.sawAssistantOutput = true;
        state.streamedPlanItems.add(itemId);
        state.pendingPlanItems.set(itemId, (state.pendingPlanItems.get(itemId) ?? "") + delta);
        events.push({ type: "delta", text: delta });
      }
      return { events };
    }
    case "item/reasoning/textDelta": {
      const delta = strField(params, "delta");
      if (delta) {
        state.sawAssistantOutput = true;
        events.push({ type: "delta", text: "", thinking: delta });
      }
      return { events };
    }
    case "item/started": {
      const item = params.item as Record<string, unknown> | undefined;
      const items: ProcessItem[] = [];
      const pi = itemToProcessItem(item, "started");
      if (pi) items.push(pi);
      items.push(...state.subagents.signals(item));
      if (items.length > 0) {
        state.sawAssistantOutput = true;
        events.push({ type: "delta", text: "", process: items });
      }
      return { events };
    }
    case "item/completed": {
      const item = params.item as Record<string, unknown> | undefined;
      if (isAgentMessageItem(item)) {
        const itemId = strField(item, "id") || "__default__";
        const full = completedAgentMessageText(item);
        const streamed = state.pendingAgentItems.get(itemId) ?? "";
        const hadOtherPending =
          state.pendingAgentItems.size > (state.pendingAgentItems.has(itemId) ? 1 : 0);
        state.pendingAgentItems.delete(itemId);
        const authoritative = full || streamed;
        if (authoritative) {
          state.sawAssistantOutput = true;
          state.accumulatedText += authoritative;
          if (hadOtherPending) {
            state.pendingAgentItems.clear();
          }
          if (!streamed && !hadOtherPending) {
            events.push({ type: "delta", text: authoritative });
          } else if (streamed !== authoritative || hadOtherPending) {
            events.push({ type: "delta", text: state.accumulatedText, clearText: true });
          }
        }
      }
      if (item && strField(item, "type") === "plan") {
        const text = strField(item, "text");
        const itemId = strField(item, "id") || "__plan__";
        const streamed = state.pendingPlanItems.get(itemId) ?? "";
        state.pendingPlanItems.delete(itemId);
        if (text) {
          if (state.streamedPlanItems.has(itemId)) {
            state.completedPlanText = text;
            state.accumulatedText += text;
            if (streamed !== text) {
              events.push({ type: "delta", text: state.accumulatedText, clearText: true });
            }
          } else {
            state.sawAssistantOutput = true;
            state.accumulatedText += text;
            events.push({ type: "delta", text });
          }
        }
      }
      const items: ProcessItem[] = [];
      const pi = itemToProcessItem(item, "completed");
      if (pi) items.push(pi);
      items.push(...state.subagents.signals(item));
      if (items.length > 0) {
        state.sawAssistantOutput = true;
        events.push({ type: "delta", text: "", process: items });
      }
      return { events };
    }
    case "turn/plan/updated": {
      events.push({ type: "delta", text: "", plan: parsePlanUpdate(params) });
      return { events };
    }
    case "thread/goal/updated": {
      const goal = parseGoalState(params.goal as Record<string, unknown> | undefined);
      if (goal) {
        state.lastGoal = goal;
        events.push({ type: "delta", text: "", goal });
      }
      return { events };
    }
    case "thread/goal/cleared": {
      if (state.lastGoal) {
        const cleared: AgentGoal = { ...state.lastGoal, status: "cleared" };
        state.lastGoal = cleared;
        events.push({ type: "delta", text: "", goal: cleared });
      }
      return { events };
    }
    case "thread/tokenUsage/updated": {
      const computed = computeThreadTokenUsage(params, state.model, state.turnBaselineTotals);
      if (computed) {
        if (!state.turnBaselineTotals && computed.inferredBaseline) {
          state.turnBaselineTotals = computed.inferredBaseline;
        }
        state.lastUsage = computed.usage;
        return { events, latestThreadTotals: computed.total };
      }
      return { events };
    }
    case "turn/completed": {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = strField(turn, "status") || strField(params, "status");
      const finalText = state.completedPlanText || state.accumulatedText + joinPendingText(state);
      const parsedTurn = parseTurnUsage(params);
      const usage = mergeCodexTurnUsage(parsedTurn, state.lastUsage);
      if (status === "interrupted") {
        events.push({ type: "canceled" });
      } else if (status === "failed") {
        events.push({ type: "failed", error: extractTurnError(params) });
      } else {
        events.push({ type: "completed", text: finalText, usage });
      }
      return { events, clearActiveTurn: true };
    }
    case "error": {
      // Transient reconnection / stream retry errors must NOT end the turn or release the lock.
      // Discard any uncommitted partial streaming text from the failed attempt and reset UI buffer.
      if (params.willRetry === true) {
        if (state.pendingAgentItems.size > 0 || state.pendingPlanItems.size > 0) {
          state.pendingAgentItems.clear();
          state.pendingPlanItems.clear();
          events.push({ type: "delta", text: state.accumulatedText, clearText: true });
        }
        return { events };
      }
      // Once a turn has started, runtime/model/MCP errors are never stale-session retries.
      const errMsg = extractNotificationError(params);
      events.push({ type: "failed", error: errMsg });
      return { events };
    }
    case "thread/closed": {
      const finalText = state.completedPlanText || state.accumulatedText + joinPendingText(state);
      events.push(
        finalText
          ? { type: "completed", text: finalText, usage: state.lastUsage }
          : { type: "failed", error: "codex thread closed" },
      );
      return { events };
    }
    default:
      return { events };
  }
}

function mergeCodexTurnUsage(
  turnUsage: RuntimeUsage | undefined,
  lastUsage: RuntimeUsage | undefined,
): RuntimeUsage | undefined {
  if (!turnUsage) return lastUsage;
  if (!lastUsage) return turnUsage;
  const mergedContext =
    turnUsage.context && lastUsage.context
      ? {
          ...lastUsage.context,
          ...turnUsage.context,
          contextWindowTokens:
            turnUsage.context.contextWindowTokens ?? lastUsage.context.contextWindowTokens,
          usedPercent: turnUsage.context.usedPercent ?? lastUsage.context.usedPercent,
        }
      : (turnUsage.context ?? lastUsage.context);
  return {
    ...lastUsage,
    ...turnUsage,
    ...(mergedContext ? { context: mergedContext } : {}),
  };
}
