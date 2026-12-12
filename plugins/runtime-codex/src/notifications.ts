import type { AgentGoal, RuntimeEvent, RuntimeUsage } from "@agentx/plugin-sdk";
import {
  completedAgentMessageText,
  extractNotificationError,
  extractTurnError,
  isAgentMessageItem,
  itemToProcessItem,
  parseGoalState,
  parsePlanUpdate,
  parseThreadTokenUsage,
  parseTurnUsage,
  strField,
} from "./protocol.ts";
import type { JsonRpcMessage } from "./rpc.ts";

export interface TurnNotificationState {
  accumulatedText: string;
  pendingItemText: string;
  completedPlanText: string;
  streamedPlanItems: Set<string>;
  sawAssistantOutput: boolean;
  lastGoal: AgentGoal | null;
  lastUsage?: RuntimeUsage;
  model: string;
}

export interface NotificationApplyResult {
  events: RuntimeEvent[];
  activeTurnId?: string;
  clearActiveTurn?: boolean;
}

export function createTurnNotificationState(
  lastGoal: AgentGoal | null,
  model: string,
): TurnNotificationState {
  return {
    accumulatedText: "",
    pendingItemText: "",
    completedPlanText: "",
    streamedPlanItems: new Set(),
    sawAssistantOutput: false,
    lastGoal,
    model,
  };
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
      if (delta) {
        state.sawAssistantOutput = true;
        state.pendingItemText += delta;
        events.push({ type: "delta", text: delta });
      }
      return { events };
    }
    case "item/plan/delta": {
      const delta = strField(params, "delta");
      const itemId = strField(params, "itemId");
      if (delta) {
        state.sawAssistantOutput = true;
        if (itemId) state.streamedPlanItems.add(itemId);
        state.accumulatedText += delta;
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
      const pi = itemToProcessItem(item, "started");
      if (pi) {
        state.sawAssistantOutput = true;
        events.push({ type: "delta", text: "", process: [pi] });
      }
      return { events };
    }
    case "item/completed": {
      const item = params.item as Record<string, unknown> | undefined;
      if (isAgentMessageItem(item)) {
        const full = completedAgentMessageText(item);
        if (state.pendingItemText) {
          state.accumulatedText += state.pendingItemText;
          state.pendingItemText = "";
        } else if (full) {
          state.sawAssistantOutput = true;
          state.accumulatedText += full;
          events.push({ type: "delta", text: full });
        }
      }
      if (item && strField(item, "type") === "plan") {
        const text = strField(item, "text");
        const itemId = strField(item, "id");
        if (text) {
          if (itemId && state.streamedPlanItems.has(itemId)) {
            state.completedPlanText = text;
          } else {
            state.sawAssistantOutput = true;
            state.accumulatedText += text;
            events.push({ type: "delta", text });
          }
        }
      }
      const pi = itemToProcessItem(item, "completed");
      if (pi) {
        state.sawAssistantOutput = true;
        events.push({ type: "delta", text: "", process: [pi] });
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
      const usage = parseThreadTokenUsage(params, state.model);
      if (usage) state.lastUsage = usage;
      return { events };
    }
    case "turn/completed": {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = strField(turn, "status") || strField(params, "status");
      const finalText = state.completedPlanText || state.accumulatedText + state.pendingItemText;
      const usage = parseTurnUsage(params) ?? state.lastUsage;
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
      if (params.willRetry === true) {
        return { events };
      }
      // Once a turn has started, runtime/model/MCP errors are never stale-session retries.
      const errMsg = extractNotificationError(params);
      events.push({ type: "failed", error: errMsg });
      return { events };
    }
    case "thread/closed": {
      const finalText = state.completedPlanText || state.accumulatedText + state.pendingItemText;
      events.push(
        finalText
          ? { type: "completed", text: finalText }
          : { type: "failed", error: "codex thread closed" },
      );
      return { events };
    }
    default:
      return { events };
  }
}
