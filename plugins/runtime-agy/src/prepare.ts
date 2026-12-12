import type { RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import {
  type AgyRecord,
  firstNonEmpty,
  isMethodNotFoundAgyError,
  isMissingAgySessionError,
  matchOptionValue,
  optionById,
  optionValues,
  resolveAgyThoughtLevel,
  splitAgyModelEffort,
  strVal,
} from "./model.ts";
import { type AgyRuntimeOptions, buildAgySessionParams, targetAgySessionMode } from "./protocol.ts";
import type { AgyRpcClient, AgyRpcMessage } from "./rpc.ts";

export class StaleAgySessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleAgySessionError";
  }
}

export type AgyRpcWaitResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "aborted" }
  | { kind: "eof" };

/**
 * Concurrently pumps ACP server notifications/requests while awaiting an in-flight RPC
 * promise, guaranteeing an already-dequeued message is NEVER dropped if the RPC settles
 * in the same microtask tick.
 */
export async function awaitAgyRpcWithMessages<T>(params: {
  rpc: AgyRpcClient;
  rpcPromise: Promise<T>;
  signal: AbortSignal;
  onMessage: (msg: AgyRpcMessage) => Promise<void> | void;
}): Promise<AgyRpcWaitResult<T>> {
  const { rpc, rpcPromise, signal, onMessage } = params;
  const rpcDoneAbort = new AbortController();
  let outcome: { kind: "ok"; value: T } | { kind: "error"; error: unknown } | null = null;

  void rpcPromise.then(
    (value) => {
      outcome = { kind: "ok", value };
      rpcDoneAbort.abort();
    },
    (error: unknown) => {
      outcome = { kind: "error", error };
      rpcDoneAbort.abort();
    },
  );

  const loopSignal = AbortSignal.any([signal, rpcDoneAbort.signal]);
  while (!outcome) {
    if (signal.aborted) return { kind: "aborted" };
    const read = await rpc.nextMessage(loopSignal);
    if (read.kind === "message") {
      await onMessage(read.msg);
      if (signal.aborted) return { kind: "aborted" };
      if (outcome) return outcome;
      continue;
    }
    if (signal.aborted) return { kind: "aborted" };
    if (outcome) return outcome;
    if (read.kind === "eof") return { kind: "eof" };
  }
  return outcome;
}

async function bestEffortCloseSession(
  rpc: AgyRpcClient,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  if (!sessionId || rpc.isClosed) return;
  try {
    await rpc.call("session/close", { sessionId }, undefined, timeoutMs);
  } catch {
    // best-effort close before opening/resuming another session
  }
  rpc.clearActiveSession();
}

async function callSessionRpc(params: {
  rpc: AgyRpcClient;
  method: string;
  rpcParams: AgyRecord;
  signal: AbortSignal;
  timeoutMs: number;
  onMessage: (msg: AgyRpcMessage) => Promise<void>;
}): Promise<AgyRecord | undefined> {
  const { rpc, method, rpcParams, signal, timeoutMs, onMessage } = params;
  const rpcPromise = rpc.callMap(method, rpcParams, undefined, timeoutMs);
  const wait = await awaitAgyRpcWithMessages({ rpc, rpcPromise, signal, onMessage });
  if (wait.kind === "aborted") throw new Error(`acp ${method} aborted`);
  if (wait.kind === "eof") {
    throw new Error(
      rpc.stderrText ? `agy acp exited: ${rpc.stderrText}` : `agy acp exited during ${method}`,
    );
  }
  if (wait.kind === "error") throw wait.error;
  return wait.value;
}

/**
 * Ensures the persistent `agy acp` process has the desired ACP session active:
 * opens a fresh session via `session/new`, reuses the active session, or resumes
 * an existing session via `session/resume` with `session/load` fallback.
 */
export async function ensureAgySession(params: {
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  options: AgyRuntimeOptions;
  needsNewSession: boolean;
  desiredRawSessionId: string;
  startupTimeoutMs: number;
  closeSessionTimeoutMs: number;
  signal: AbortSignal;
  onMessage: (msg: AgyRpcMessage) => Promise<void>;
}): Promise<string> {
  const {
    rpc,
    req,
    options,
    needsNewSession,
    desiredRawSessionId,
    startupTimeoutMs,
    closeSessionTimeoutMs,
    signal,
    onMessage,
  } = params;

  await rpc.ensureInitialized(signal, startupTimeoutMs);
  const { activeSessionId } = rpc.sessionState();

  if (needsNewSession || (!desiredRawSessionId && !activeSessionId)) {
    if (activeSessionId) {
      await bestEffortCloseSession(rpc, activeSessionId, closeSessionTimeoutMs);
    }
    const res = await callSessionRpc({
      rpc,
      method: "session/new",
      rpcParams: buildAgySessionParams(req, options, ""),
      signal,
      timeoutMs: startupTimeoutMs,
      onMessage,
    });
    const sid = strVal(res, "sessionId");
    if (!sid) throw new Error("agy acp session/new returned empty sessionId");
    rpc.setActiveSession(sid, res);
    return sid;
  }

  if (!desiredRawSessionId) return activeSessionId;
  if (desiredRawSessionId === activeSessionId) return activeSessionId;

  if (activeSessionId) {
    await bestEffortCloseSession(rpc, activeSessionId, closeSessionTimeoutMs);
  }

  const sessionParams = buildAgySessionParams(req, options, desiredRawSessionId);
  let res: AgyRecord | undefined;
  try {
    res = await callSessionRpc({
      rpc,
      method: "session/resume",
      rpcParams: sessionParams,
      signal,
      timeoutMs: startupTimeoutMs,
      onMessage,
    });
  } catch (resumeErr) {
    if (signal.aborted || rpc.isClosed) throw resumeErr;
    try {
      res = await callSessionRpc({
        rpc,
        method: "session/load",
        rpcParams: sessionParams,
        signal,
        timeoutMs: startupTimeoutMs,
        onMessage,
      });
    } catch (loadErr) {
      if (signal.aborted || rpc.isClosed) throw loadErr;
      const resumeMissing = isMissingAgySessionError(resumeErr);
      const loadMissing = isMissingAgySessionError(loadErr);
      const resumeUnsupported = isMethodNotFoundAgyError(resumeErr);
      const loadUnsupported = isMethodNotFoundAgyError(loadErr);
      const confirmedMissing =
        (resumeMissing && (loadMissing || loadUnsupported)) || (resumeUnsupported && loadMissing);
      if (confirmedMissing) {
        const primary = resumeMissing ? resumeErr : loadErr;
        const msg = primary instanceof Error ? primary.message : String(primary);
        throw new StaleAgySessionError(msg);
      }
      throw resumeUnsupported ? loadErr : resumeErr;
    }
  }

  const sid = strVal(res, "sessionId") || desiredRawSessionId;
  rpc.setActiveSession(sid, res);
  return sid;
}

/**
 * Dynamically reconciles mode, model, and thought_level on the active ACP session
 * without restarting the subprocess.
 */
export async function reconcileAgyConfig(params: {
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  options: AgyRuntimeOptions;
  signal: AbortSignal;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const { rpc, req, options, signal, pushEvent } = params;
  let state = rpc.sessionState();
  const sid = state.activeSessionId;
  if (!sid) return;

  // 1. Permission mode (`mode` config option or `session/set_mode`) — FAIL CLOSED so a
  //    resumed `auto` session can never run when the agent requires `accept-edits` or `plan`.
  const targetMode = targetAgySessionMode(req, options);
  const modeOpt = optionById(state.configOptions, "mode");
  if (modeOpt) {
    const matched = matchOptionValue(modeOpt, targetMode);
    if (!matched) {
      throw new Error(
        `Antigravity session does not support permission mode "${targetMode}" (available: ${optionValues(modeOpt).join(", ")})`,
      );
    }
    if (matched !== modeOpt.currentValue) {
      const res = await rpc.callMap(
        "session/set_config_option",
        { sessionId: sid, configId: "mode", value: matched },
        signal,
        15_000,
      );
      rpc.updateConfigFromResult(res);
      const after = optionById(rpc.sessionState().configOptions, "mode");
      if (after?.currentValue && after.currentValue !== matched) {
        throw new Error(
          `Antigravity permission mode switch to "${matched}" did not take effect (still "${after.currentValue}")`,
        );
      }
    }
  } else if (targetMode && targetMode !== state.currentModeId) {
    const res = await rpc.callMap(
      "session/set_mode",
      { sessionId: sid, modeId: targetMode },
      signal,
      15_000,
    );
    rpc.updateConfigFromResult(res);
    const afterMode = rpc.sessionState().currentModeId;
    if (afterMode && afterMode !== targetMode) {
      throw new Error(
        `Antigravity permission mode switch to "${targetMode}" did not take effect (still "${afterMode}")`,
      );
    }
  }

  // 2. Model (`model` config option or `session/set_model`).
  state = rpc.sessionState();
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

  // 3. Thought level (`thought_level` options depend on the selected model).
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
}

/**
 * Waits for an aborted `session/prompt` RPC to settle (declining any late/queued permission
 * requests) up to `timeoutMs`; returns false if caller must recycle the subprocess.
 */
export async function synchronizeAgyPromptCancel(params: {
  rpc: AgyRpcClient;
  promptPromise: Promise<AgyRecord | undefined>;
  timeoutMs: number;
  declinePermission: (reqId: string | number) => Promise<void>;
}): Promise<boolean> {
  const { rpc, promptPromise, timeoutMs, declinePermission } = params;
  if (rpc.isClosed) return true;

  const drainQueuedRequests = async () => {
    for (const msg of rpc.drainPendingMessages()) {
      if (msg.method === "session/request_permission" && msg.idPresent && msg.id !== undefined) {
        await declinePermission(msg.id);
      } else if (msg.idPresent && msg.id !== undefined) {
        await rpc.respondError(msg.id, -32601, `Method not found: ${msg.method}`).catch(() => {});
      }
    }
  };

  await drainQueuedRequests();
  const timerAbort = new AbortController();
  const timer = setTimeout(() => timerAbort.abort(), Math.max(0, timeoutMs));
  timer.unref?.();
  try {
    const wait = await awaitAgyRpcWithMessages({
      rpc,
      rpcPromise: promptPromise,
      signal: timerAbort.signal,
      onMessage: async (msg) => {
        if (msg.method === "session/request_permission" && msg.idPresent && msg.id !== undefined) {
          await declinePermission(msg.id);
        } else if (msg.idPresent && msg.id !== undefined) {
          await rpc.respondError(msg.id, -32601, `Method not found: ${msg.method}`).catch(() => {});
        }
      },
    });
    await drainQueuedRequests();
    return wait.kind === "ok" || wait.kind === "error" || wait.kind === "eof";
  } finally {
    clearTimeout(timer);
  }
}
