import type { ContextUsage, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { applyPiEvent, createPiTurnState } from "./events.ts";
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

export type RpcWaitResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "aborted" }
  | { kind: "eof" };

/**
 * Concurrently pumps pi stdout events (such as pre-response `extension_ui_request` dialogs
 * or `compaction_start`) while waiting for an in-flight RPC command to settle.
 */
export async function awaitRpcWithEvents<T>(params: {
  rpc: PiRpcClient;
  rpcPromise: Promise<T>;
  signal: AbortSignal;
  onEvent: (rec: PiRecord) => Promise<void> | void;
}): Promise<RpcWaitResult<T>> {
  const { rpc, rpcPromise, signal, onEvent } = params;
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
    const read = await rpc.nextEvent(loopSignal);
    if (read.kind === "event") {
      // Never drop an event already dequeued from rpc.inbox even if rpcPromise settled in the same tick.
      await onEvent(read.rec);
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

/**
 * Brings a persistent pi process in line with the current turn request:
 * resets session via `new_session` if context was cleared (failing explicitly if
 * an extension vetoes the switch), then syncs model, `/agentx-mode`, and thinking level.
 */
export async function preparePiTurn(params: {
  rpc: PiRpcClient;
  req: StartSessionRequest;
  needsNewSession: boolean;
  extensionEnabled: boolean;
  signal: AbortSignal;
  pushEvent: (ev: RuntimeEvent) => void;
  onUIRequest: (rec: PiRecord, aborted: boolean) => Promise<void>;
}): Promise<PreparePiTurnResult> {
  const { rpc, req, needsNewSession, extensionEnabled, signal, pushEvent, onUIRequest } = params;
  const out: PreparePiTurnResult = {};

  if (needsNewSession) {
    const switchPromise = rpc.callMap({ type: "new_session" });
    const switchWait = await awaitRpcWithEvents({
      rpc,
      rpcPromise: switchPromise,
      signal,
      onEvent: async (rec) => {
        if (strVal(rec, "type") === "extension_ui_request") {
          await onUIRequest(rec, signal.aborted);
        }
      },
    });
    if (switchWait.kind === "aborted") {
      throw new Error("pi new_session aborted");
    }
    if (switchWait.kind === "eof") {
      throw new Error(
        rpc.stderrText ? `pi exited: ${rpc.stderrText}` : "pi exited during new_session",
      );
    }
    if (switchWait.kind === "error") throw switchWait.error;
    if (switchWait.value?.cancelled === true) {
      throw new Error(
        "pi new_session was cancelled by an extension; refusing to reuse previous session context",
      );
    }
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
 * Formats a completed `/compact` RPC response or non-fatal `Nothing to compact` response
 * into the appropriate terminal RuntimeEvent.
 */
export async function finalizePiCompactResult(params: {
  result?: PiRecord;
  error?: unknown;
  startedAtMs: number;
  getContextUsage: () => Promise<ContextUsage | null>;
}): Promise<RuntimeEvent> {
  const { result, error, startedAtMs, getContextUsage } = params;
  if (error !== undefined) {
    if (error instanceof PiRpcError && error.message.toLowerCase().includes("nothing to compact")) {
      return { type: "completed", text: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { type: "failed", error: `compact: ${message}` };
  }
  const before = numVal(result, "tokensBefore");
  const after = numVal(result, "estimatedTokensAfter");
  let text =
    before !== undefined && after !== undefined
      ? `Context compacted (${before} -> ~${after} tokens).`
      : "Context compacted.";
  const summary = strVal(result, "summary").trim();
  if (summary) text += `\n\n${summary}`;
  const context = (await getContextUsage()) ?? undefined;
  const usage = new PiUsageAccumulator().toRuntimeUsage(Date.now() - startedAtMs, context);
  return { type: "completed", text, usage };
}

/**
 * Runs a `/compact` RPC concurrently with event pumping, and synchronizes abort/recycle on cancel.
 */
export async function runPiCompactTurn(params: {
  rpc: PiRpcClient;
  instructions: string;
  signal: AbortSignal;
  interruptTimeoutMs: number;
  isInterrupted: () => boolean;
  interrupt: () => Promise<void>;
  cancelDialogs: () => Promise<void>;
  declineDialog: (rec: PiRecord) => Promise<void>;
  onUIRequest: (rec: PiRecord, aborted: boolean) => Promise<void>;
  onRecycle: () => Promise<void>;
  getContextUsage: () => Promise<ContextUsage | null>;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const {
    rpc,
    instructions,
    signal,
    interruptTimeoutMs,
    isInterrupted,
    interrupt,
    cancelDialogs,
    declineDialog,
    onUIRequest,
    onRecycle,
    getContextUsage,
    pushEvent,
  } = params;
  const cmd: PiRecord = { type: "compact" };
  if (instructions) cmd.customInstructions = instructions;
  const startedAtMs = Date.now();
  const compactPromise = rpc.callMap(cmd);
  let sawCompactionEnd = false;
  const state = createPiTurnState();

  const waitRes = await awaitRpcWithEvents({
    rpc,
    rpcPromise: compactPromise,
    signal,
    onEvent: async (rec) => {
      if (strVal(rec, "type") === "extension_ui_request") {
        await onUIRequest(rec, signal.aborted);
        return;
      }
      if (strVal(rec, "type") === "compaction_end") sawCompactionEnd = true;
      for (const ev of applyPiEvent(rec, state).events) pushEvent(ev);
    },
  });

  if (waitRes.kind === "aborted" || signal.aborted || isInterrupted()) {
    await interrupt();
    await cancelDialogs();
    const confirmed = await synchronizePiCompactCancel({
      rpc,
      compactPromise,
      alreadyEnded: sawCompactionEnd,
      timeoutMs: interruptTimeoutMs,
      declineDialog,
    });
    if (!confirmed) await onRecycle().catch(() => {});
    pushEvent({ type: "canceled" });
    return;
  }
  if (waitRes.kind === "eof") {
    const detail = rpc.stderrText ? `pi exited: ${rpc.stderrText}` : "pi exited";
    pushEvent({ type: "failed", error: `compact: ${detail}` });
    return;
  }
  const ev = await finalizePiCompactResult({
    result: waitRes.kind === "ok" ? waitRes.value : undefined,
    error: waitRes.kind === "error" ? waitRes.error : undefined,
    startedAtMs,
    getContextUsage,
  });
  pushEvent(ev);
}

/**
 * Waits for an aborted `/compact` RPC or `compaction_end` to confirm termination
 * (declining any late dialog requests) up to `timeoutMs`; returns false if the
 * caller must recycle the process.
 */
export async function synchronizePiCompactCancel(params: {
  rpc: PiRpcClient;
  compactPromise: Promise<PiRecord | undefined>;
  alreadyEnded: boolean;
  timeoutMs: number;
  declineDialog: (rec: PiRecord) => Promise<void>;
}): Promise<boolean> {
  const { rpc, compactPromise, alreadyEnded, timeoutMs, declineDialog } = params;
  if (alreadyEnded || rpc.isClosed) return true;

  const timerAbort = new AbortController();
  const timer = setTimeout(() => timerAbort.abort(), Math.max(0, timeoutMs));
  try {
    const waitRes = await awaitRpcWithEvents({
      rpc,
      rpcPromise: compactPromise,
      signal: timerAbort.signal,
      onEvent: async (rec) => {
        if (strVal(rec, "type") === "extension_ui_request") {
          await declineDialog(rec);
        }
      },
    });
    return waitRes.kind === "ok" || waitRes.kind === "error" || waitRes.kind === "eof";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drains pi events after `abort` until `agent_settled` confirms the turn boundary
 * (declining any queued/late dialog requests); returns false if caller must recycle.
 */
export async function synchronizePiRunningCancel(params: {
  rpc: PiRpcClient;
  timeoutMs: number;
  declineDialog: (rec: PiRecord) => Promise<void>;
}): Promise<boolean> {
  const { rpc, timeoutMs, declineDialog } = params;
  if (rpc.isClosed) return true;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const read = await rpc.nextEvent(undefined, remaining);
    if (read.kind === "eof") return true;
    if (read.kind === "timeout") return false;
    if (read.kind === "event") {
      const type = strVal(read.rec, "type");
      if (type === "extension_ui_request") {
        await declineDialog(read.rec);
        continue;
      }
      if (type === "agent_settled") return true;
    }
  }
}
