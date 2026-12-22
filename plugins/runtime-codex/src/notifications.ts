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
import { CodexReply } from "./reply.ts";
import type { JsonRpcMessage } from "./rpc.ts";
import { CodexSubagentTracker } from "./subagents.ts";

export interface TurnNotificationState {
  reply: CodexReply;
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
  reply = new CodexReply(),
): TurnNotificationState {
  return {
    reply,
    sawAssistantOutput: false,
    lastGoal,
    turnBaselineTotals,
    model,
    subagents: new CodexSubagentTracker(),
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
    case "item/agentMessage/delta":
    case "item/plan/delta": {
      const delta = strField(params, "delta");
      if (delta) {
        state.sawAssistantOutput = true;
        const itemId = strField(params, "itemId");
        state.reply.write(
          msg.method === "item/plan/delta" ? `plan:${itemId}` : itemId,
          delta,
          false,
          events,
        );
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
    case "item/started":
    case "item/completed": {
      const item = params.item as Record<string, unknown> | undefined;
      const completed = msg.method === "item/completed";
      if (completed && (isAgentMessageItem(item) || item?.type === "plan")) {
        const plan = item?.type === "plan";
        const itemId = strField(item, "id");
        const text = plan ? strField(item, "text") : completedAgentMessageText(item);
        if (text) state.sawAssistantOutput = true;
        state.reply.write(plan ? `plan:${itemId}` : itemId, text, true, events);
      }
      const items: ProcessItem[] = [];
      const pi = itemToProcessItem(item, completed ? "completed" : "started");
      if (pi) items.push(pi);
      items.push(...state.subagents.signals(item));
      if (items.length > 0) {
        state.sawAssistantOutput = true;
        state.reply.process(items, events);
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
      const finalText = state.reply.text;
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
        state.reply.retry(events);
        return { events };
      }
      // Once a turn has started, runtime/model/MCP errors are never stale-session retries.
      const errMsg = extractNotificationError(params);
      events.push({ type: "failed", error: errMsg });
      return { events };
    }
    case "thread/closed": {
      const finalText = state.reply.text;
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
