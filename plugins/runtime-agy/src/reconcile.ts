import type { RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import {
  type AgyRecord,
  firstNonEmpty,
  mapVal,
  matchOptionValue,
  optionById,
  optionValues,
  parseAgyConfigOptions,
  resolveAgyThoughtLevel,
  splitAgyModelEffort,
  strVal,
} from "./model.ts";
import { type AgyRuntimeOptions, targetAgySessionMode } from "./protocol.ts";
import type { AgyRpcClient } from "./rpc.ts";

function confirmAgyModeSwitch(
  res: AgyRecord | undefined,
  rpc: AgyRpcClient,
  expected: string,
  requireExplicit: boolean,
): void {
  const want = expected.toLowerCase();
  if (res && Array.isArray(res.configOptions)) {
    const modeOpt = optionById(parseAgyConfigOptions(res.configOptions), "mode");
    if (!modeOpt?.currentValue || modeOpt.currentValue.toLowerCase() !== want) {
      throw new Error(
        `Antigravity permission mode switch to "${expected}" was not confirmed (got "${modeOpt?.currentValue || "missing"}")`,
      );
    }
    return;
  }
  const resMode = strVal(mapVal(res, "modes"), "currentModeId");
  if (resMode) {
    if (resMode.toLowerCase() !== want) {
      throw new Error(
        `Antigravity permission mode switch to "${expected}" did not take effect (still "${resMode}")`,
      );
    }
    return;
  }
  const after = rpc.sessionState();
  const afterVal = optionById(after.configOptions, "mode")?.currentValue || after.currentModeId;
  if (afterVal) {
    if (afterVal.toLowerCase() !== want) {
      throw new Error(
        `Antigravity permission mode switch to "${expected}" did not take effect (still "${afterVal}")`,
      );
    }
    return;
  }
  if (requireExplicit) {
    throw new Error(
      `Antigravity permission mode switch to "${expected}" was not confirmed (missing mode in response)`,
    );
  }
}

/**
 * Verifies the active session's reported permission mode still matches the requested target
 * immediately before sending `session/prompt`, catching any late server-pushed mode reverts.
 */
export function assertAgyPermissionMode(
  rpc: AgyRpcClient,
  req: StartSessionRequest,
  options: AgyRuntimeOptions,
): void {
  const targetMode = targetAgySessionMode(req, options);
  if (!targetMode) return;
  const want = targetMode.toLowerCase();
  const state = rpc.sessionState();
  const optVal = optionById(state.configOptions, "mode")?.currentValue ?? "";
  if (optVal && optVal.toLowerCase() !== want) {
    throw new Error(
      `Antigravity permission mode reverted to "${optVal}" before prompt (expected "${targetMode}")`,
    );
  }
  if (state.currentModeId && state.currentModeId.toLowerCase() !== want) {
    throw new Error(
      `Antigravity permission mode reverted to "${state.currentModeId}" before prompt (expected "${targetMode}")`,
    );
  }
}

/**
 * Dynamically reconciles model, thought_level, and finally permission mode on the active ACP
 * session without restarting the subprocess. Permission mode is reconciled LAST and fails closed.
 */
export async function reconcileAgyConfig(params: {
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  options: AgyRuntimeOptions;
  signal: AbortSignal;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const { rpc, req, options, signal, pushEvent } = params;
  const initialState = rpc.sessionState();
  const sid = initialState.activeSessionId;
  if (!sid) return;
  const initialModeOpt = optionById(initialState.configOptions, "mode");
  const initialModeVal = initialModeOpt?.currentValue || initialState.currentModeId;

  // 1. Model (`model` config option or `session/set_model`).
  let state = initialState;
  const modelOpt = optionById(state.configOptions, "model");
  const availableModels = modelOpt ? optionValues(modelOpt) : [];
  const { modelId: wantModel, effort: modelEffort } = splitAgyModelEffort(
    req.model,
    availableModels,
  );
  if (wantModel) {
    if (modelOpt) {
      const matched = matchOptionValue(modelOpt, wantModel);
      if (matched) {
        if (matched !== modelOpt.currentValue) {
          const res = await rpc.callMap(
            "session/set_config_option",
            { sessionId: sid, configId: "model", value: matched },
            signal,
            15_000,
          );
          rpc.updateConfigFromResult(res);
        }
      } else if (wantModel !== state.currentModelId) {
        try {
          const res = await rpc.callMap(
            "session/set_model",
            { sessionId: sid, modelId: wantModel },
            signal,
            15_000,
          );
          rpc.updateConfigFromResult(res);
        } catch (err) {
          if (signal.aborted || rpc.isClosed) throw err;
          const fallback = firstNonEmpty(modelOpt.currentValue, state.currentModelId, "default");
          pushEvent({
            type: "delta",
            text: "",
            process: [
              {
                type: "thinking",
                text: `Model "${wantModel}" is not available in Antigravity; keeping ${fallback}.`,
              },
            ],
          });
        }
      }
    } else if (wantModel !== state.currentModelId) {
      try {
        const res = await rpc.callMap(
          "session/set_model",
          { sessionId: sid, modelId: wantModel },
          signal,
          15_000,
        );
        rpc.updateConfigFromResult(res);
      } catch (err) {
        if (signal.aborted || rpc.isClosed) throw err;
      }
    }
  }

  // 2. Thought level (`thought_level` options depend on the selected model).
  state = rpc.sessionState();
  const thoughtOpt = optionById(state.configOptions, "thought_level");
  if (thoughtOpt) {
    const targetThought = resolveAgyThoughtLevel(req.effort, modelEffort, optionValues(thoughtOpt));
    if (targetThought && targetThought.toLowerCase() !== thoughtOpt.currentValue.toLowerCase()) {
      try {
        const res = await rpc.callMap(
          "session/set_config_option",
          { sessionId: sid, configId: "thought_level", value: targetThought },
          signal,
          15_000,
        );
        rpc.updateConfigFromResult(res);
      } catch (err) {
        if (signal.aborted || rpc.isClosed) throw err;
      }
    }
  }

  // 3. Permission mode LAST — FAIL CLOSED so subsequent config calls or responses omitting `mode`
  //    can never leave a resumed `auto` session running when `accept-edits` or `plan` is required.
  state = rpc.sessionState();
  const targetMode = targetAgySessionMode(req, options);
  const currentModeOpt = optionById(state.configOptions, "mode");
  const modeOpt = currentModeOpt ?? initialModeOpt;
  const currentMode = currentModeOpt?.currentValue || state.currentModeId;
  if (modeOpt) {
    const matched = matchOptionValue(modeOpt, targetMode);
    if (!matched) {
      throw new Error(
        `Antigravity session does not support permission mode "${targetMode}" (available: ${optionValues(modeOpt).join(", ")})`,
      );
    }
    if (
      !currentModeOpt ||
      matched.toLowerCase() !== currentMode.toLowerCase() ||
      matched.toLowerCase() !== modeOpt.currentValue.toLowerCase()
    ) {
      const res = await rpc.callMap(
        "session/set_config_option",
        { sessionId: sid, configId: "mode", value: matched },
        signal,
        15_000,
      );
      rpc.updateConfigFromResult(res);
      confirmAgyModeSwitch(res, rpc, matched, true);
    }
  } else if (targetMode && targetMode.toLowerCase() !== currentMode.toLowerCase()) {
    const hadExplicitMode = Boolean(currentMode || initialModeVal);
    const res = await rpc.callMap(
      "session/set_mode",
      { sessionId: sid, modeId: targetMode },
      signal,
      15_000,
    );
    rpc.updateConfigFromResult(res);
    confirmAgyModeSwitch(res, rpc, targetMode, hadExplicitMode);
  }
}
