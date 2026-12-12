import type { ContextUsage, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import {
  clampThinkingLevel,
  findModel,
  mapVal,
  matchesModel,
  modelRefFromRecord,
  modelRefsFromData,
  numVal,
  type PiRecord,
  splitModelThinking,
  stringsFromData,
  strVal,
  thinkingLevelForEffort,
} from "./model.ts";
import { formatModeCommand, type PiModeState } from "./protocol.ts";
import { type PiRpcClient, PiRpcError } from "./rpc.ts";
import { PiUsageAccumulator } from "./usage.ts";

export interface PreparePiTurnResult {
  sessionId?: string;
  model?: string;
}

/**
 * Brings a persistent pi process in line with the current turn request:
 * resets session via `new_session` if context was cleared, syncs model,
 * `/agentx-mode`, and thinking level in place without restarting the process.
 */
export async function preparePiTurn(params: {
  rpc: PiRpcClient;
  req: StartSessionRequest;
  needsNewSession: boolean;
  extensionEnabled: boolean;
  signal: AbortSignal;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<PreparePiTurnResult> {
  const { rpc, req, needsNewSession, extensionEnabled, signal, pushEvent } = params;
  const out: PreparePiTurnResult = {};

  if (needsNewSession) {
    await rpc.callMap({ type: "new_session" }, signal);
  }

  const state = await rpc.callMap({ type: "get_state" }, signal);
  const sid = strVal(state, "sessionId");
  if (sid) out.sessionId = sid;
  const currentModelRef = modelRefFromRecord(mapVal(state, "model"));
  if (currentModelRef.id) out.model = currentModelRef.id;

  const { model: wantModel, thinking: modelThinking } = splitModelThinking(req.model);
  if (wantModel && !matchesModel(currentModelRef, wantModel)) {
    const modelsData = await rpc.callMap({ type: "get_available_models" }, signal);
    const found = findModel(modelRefsFromData(modelsData), wantModel);
    if (found) {
      const updated = await rpc.callMap(
        { type: "set_model", provider: found.provider, modelId: found.id },
        signal,
      );
      const updatedId = strVal(updated, "id") || found.id;
      out.model = updatedId;
      rpc.setSessionInfo(undefined, updatedId);
    } else {
      pushEvent({
        type: "delta",
        text: "",
        process: [
          {
            type: "thinking",
            text: `Model "${wantModel}" is not configured in pi; using ${currentModelRef.provider}/${currentModelRef.id}.`,
          },
        ],
      });
    }
  }

  if (extensionEnabled) {
    const want: PiModeState = {
      plan: req.permissionMode.trim().toLowerCase() === "plan",
      yolo: req.yoloMode,
    };
    const prev = rpc.getPushedMode();
    if (!prev || prev.plan !== want.plan || prev.yolo !== want.yolo) {
      await rpc.callMap({ type: "prompt", message: formatModeCommand(want) }, signal);
      rpc.setPushedMode(want);
    }
  }

  const wantThinking = thinkingLevelForEffort(req.effort, modelThinking);
  const currentThinking = strVal(state, "thinkingLevel");
  if (wantThinking && wantThinking !== currentThinking) {
    const availData = await rpc.callMap({ type: "get_available_thinking_levels" }, signal);
    const clamped = clampThinkingLevel(wantThinking, stringsFromData(availData, "levels"));
    if (clamped !== currentThinking) {
      await rpc.call({ type: "set_thinking_level", level: clamped }, signal);
    }
  }

  return out;
}

/**
 * Executes pi's native `/compact` RPC command and emits the resulting terminal event.
 */
export async function runPiCompact(params: {
  rpc: PiRpcClient;
  instructions: string;
  signal: AbortSignal;
  getContextUsage: () => Promise<ContextUsage | null>;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const { rpc, instructions, signal, getContextUsage, pushEvent } = params;
  const cmd: PiRecord = { type: "compact" };
  if (instructions) cmd.customInstructions = instructions;
  const startedAt = Date.now();
  try {
    const result = await rpc.callMap(cmd, signal);
    const before = numVal(result, "tokensBefore");
    const after = numVal(result, "estimatedTokensAfter");
    let text =
      before !== undefined && after !== undefined
        ? `Context compacted (${before} -> ~${after} tokens).`
        : "Context compacted.";
    const summary = strVal(result, "summary").trim();
    if (summary) text += `\n\n${summary}`;
    const context = (await getContextUsage()) ?? undefined;
    const usage = new PiUsageAccumulator().toRuntimeUsage(Date.now() - startedAt, context);
    pushEvent({ type: "completed", text, usage });
  } catch (err) {
    if (signal.aborted) {
      pushEvent({ type: "canceled" });
      return;
    }
    if (err instanceof PiRpcError && err.message.toLowerCase().includes("nothing to compact")) {
      pushEvent({ type: "completed", text: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    pushEvent({ type: "failed", error: `compact: ${message}` });
  }
}
