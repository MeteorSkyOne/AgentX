import type { ProcessItem, RuntimeEvent } from "@agentx/plugin-sdk";
import { boolVal, mapVal, numVal, type PiRecord, strVal } from "./model.ts";
import { contentText, planStateFromArgs } from "./protocol.ts";
import { PiSubagentTracker } from "./subagents.ts";
import { PiUsageAccumulator } from "./usage.ts";

const UPDATE_PLAN_TOOL_NAME = "update_plan";

export interface PiTurnState {
  text: string;
  thinking: string;
  usage: PiUsageAccumulator;
  lastStop: string;
  lastError: string;
  startedAtMs: number;
  openTools: Map<string, string>;
  subagents: PiSubagentTracker;
}

export interface PiEventApplyResult {
  events: RuntimeEvent[];
  settled?: { aborted: boolean };
}

export function createPiTurnState(): PiTurnState {
  return {
    text: "",
    thinking: "",
    usage: new PiUsageAccumulator(),
    lastStop: "",
    lastError: "",
    startedAtMs: Date.now(),
    openTools: new Map(),
    subagents: new PiSubagentTracker(),
  };
}

function noteEvent(text: string, clearText = false): RuntimeEvent {
  return {
    type: "delta",
    text: "",
    clearText: clearText || undefined,
    process: [{ type: "thinking", text }],
  };
}

function promoteText(state: PiTurnState, events: RuntimeEvent[]): void {
  if (!state.text) return;
  const commentary = state.text;
  state.text = "";
  events.push({
    type: "delta",
    text: "",
    clearText: true,
    process: [{ type: "commentary", text: commentary }],
  });
}

function flushThinking(state: PiTurnState, events: RuntimeEvent[]): void {
  if (!state.thinking) return;
  const content = state.thinking;
  state.thinking = "";
  events.push({ type: "delta", text: "", thinking: content });
}

export function applyPiEvent(rec: PiRecord, state: PiTurnState): PiEventApplyResult {
  const events: RuntimeEvent[] = [];
  const type = strVal(rec, "type");

  switch (type) {
    case "message_start": {
      const msg = mapVal(rec, "message");
      if (strVal(msg, "role") === "assistant") {
        promoteText(state, events);
      }
      return { events };
    }
    case "message_update": {
      const evt = mapVal(rec, "assistantMessageEvent");
      const subType = strVal(evt, "type");
      if (subType === "text_delta") {
        const delta = strVal(evt, "delta");
        if (delta) {
          state.text += delta;
          events.push({ type: "delta", text: delta });
        }
      } else if (subType === "thinking_delta") {
        const delta = strVal(evt, "delta");
        if (delta) state.thinking += delta;
      } else if (subType === "thinking_end") {
        const content = strVal(evt, "content") || state.thinking;
        state.thinking = "";
        if (content) events.push({ type: "delta", text: "", thinking: content });
      }
      return { events };
    }
    case "message_end": {
      const msg = mapVal(rec, "message");
      const role = strVal(msg, "role");
      if (role === "assistant") {
        flushThinking(state, events);
        state.usage.add(msg);
        state.lastStop = strVal(msg, "stopReason");
        state.lastError = strVal(msg, "errorMessage");
        if (state.lastStop === "error" || state.lastStop === "aborted") {
          if (state.text) {
            state.text = "";
            events.push({ type: "delta", text: "", clearText: true });
          }
        } else {
          const full = contentText(msg?.content);
          if (full && !state.text) {
            state.text = full;
            events.push({ type: "delta", text: full });
          } else if (full && state.text !== full) {
            state.text = full;
            events.push({ type: "delta", text: full, clearText: true });
          }
        }
      } else if (role === "custom" && boolVal(msg, "display")) {
        const text = contentText(msg?.content);
        if (text) {
          events.push(noteEvent(`[${strVal(msg, "customType")}] ${text}`));
        }
      }
      return { events };
    }
    case "tool_execution_start": {
      const callId = strVal(rec, "toolCallId");
      const toolName = strVal(rec, "toolName");
      const parentId = strVal(rec, "parentToolCallId");
      if (!parentId && !state.openTools.has(callId)) promoteText(state, events);
      if (callId) state.openTools.set(callId, toolName);
      const item: ProcessItem = {
        type: "tool_call",
        toolName,
        toolCallId: callId || undefined,
        status: "started",
        input: rec.args,
        raw: rec,
        parentToolCallId: parentId || undefined,
      };
      const items = [item, ...state.subagents.started(rec)];
      const plan =
        toolName === UPDATE_PLAN_TOOL_NAME ? planStateFromArgs(mapVal(rec, "args")) : undefined;
      events.push({ type: "delta", text: "", process: items, plan });
      return { events };
    }
    case "tool_execution_update": {
      const items = state.subagents.updated(rec);
      if (items.length > 0) {
        events.push({ type: "delta", text: "", process: items });
      }
      return { events };
    }
    case "tool_execution_end": {
      const callId = strVal(rec, "toolCallId");
      const parentId = strVal(rec, "parentToolCallId");
      const toolName = strVal(rec, "toolName") || state.openTools.get(callId) || "";
      if (callId) state.openTools.delete(callId);
      const status = boolVal(rec, "isError") ? "error" : "completed";
      const result = mapVal(rec, "result");
      const outputText = contentText(result?.content);
      const item: ProcessItem = {
        type: "tool_result",
        toolName,
        toolCallId: callId || undefined,
        status,
        output: outputText || result,
        raw: rec,
        parentToolCallId: parentId || undefined,
      };
      const items = [item, ...state.subagents.ended(rec)];
      events.push({ type: "delta", text: "", process: items });
      return { events };
    }
    case "compaction_start": {
      events.push(noteEvent(`Compacting context (${strVal(rec, "reason")}).`));
      return { events };
    }
    case "compaction_end": {
      const errMsg = strVal(rec, "errorMessage");
      if (errMsg) {
        events.push(noteEvent(`Compaction failed: ${errMsg}`));
      } else if (boolVal(rec, "aborted")) {
        events.push(noteEvent("Compaction aborted."));
      } else {
        const result = mapVal(rec, "result");
        const before = numVal(result, "tokensBefore");
        const after = numVal(result, "estimatedTokensAfter");
        const msg =
          before !== undefined && after !== undefined
            ? `Context compacted (${before} -> ~${after} tokens).`
            : "Context compacted.";
        events.push(noteEvent(msg));
      }
      return { events };
    }
    case "auto_retry_start": {
      // Discard uncommitted partial text from the failed streaming attempt and reset live UI buffer.
      const hadPartial = state.text.length > 0;
      state.text = "";
      state.thinking = "";
      const attempt = numVal(rec, "attempt") ?? 1;
      const maxAttempts = numVal(rec, "maxAttempts") ?? 1;
      const errMsg = strVal(rec, "errorMessage");
      events.push(
        noteEvent(
          `Retrying after error (attempt ${attempt}/${maxAttempts}): ${errMsg}`,
          hadPartial,
        ),
      );
      return { events };
    }
    case "auto_retry_end": {
      if (!boolVal(rec, "success")) {
        const finalErr = strVal(rec, "finalError");
        if (finalErr) {
          state.lastError = finalErr;
          state.lastStop = "error";
        }
      }
      return { events };
    }
    case "extension_error": {
      events.push(
        noteEvent(
          `Extension error in ${strVal(rec, "extensionPath")} (${strVal(rec, "event")}): ${strVal(rec, "error")}`,
        ),
      );
      return { events };
    }
    case "agent_settled": {
      return { events, settled: { aborted: boolVal(rec, "aborted") } };
    }
    default:
      return { events };
  }
}
