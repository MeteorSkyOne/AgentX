import type { ManagedProcess, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { resolveAgyActiveSessionId, runAgyBackgroundTurn } from "./background-turns.ts";
import type { AgyBrainMonitor } from "./brain-monitor.ts";
import { type AgyRecord, strVal } from "./model.ts";
import type { AgyPermissionTracker } from "./permissions.ts";
import { encodeAgyProviderSessionId } from "./protocol.ts";
import type { AgyRpcClient } from "./rpc.ts";
import { type AgyTurnState, buildAgyUsage, finishAgyGoal, flushAgyRemaining } from "./updates.ts";

export function finishAgyTurn(params: {
  state: AgyTurnState;
  result: AgyRecord | undefined;
  err: unknown;
  interruptSent: boolean;
  rpc: AgyRpcClient;
  fallbackModel: string;
  pushEvent: (ev: RuntimeEvent) => void;
}): void {
  const { state, result, err, interruptSent, rpc, fallbackModel, pushEvent } = params;
  for (const ev of flushAgyRemaining(state)) pushEvent(ev);

  const durationMs = Math.max(0, Date.now() - state.startedAtMs);
  const stopReason = strVal(result, "stopReason").trim().toLowerCase();
  if (stopReason === "cancelled" || stopReason === "canceled" || interruptSent) {
    finishAgyGoal(state, "cancelled");
    pushEvent({ type: "canceled" });
    return;
  }
  if (err !== undefined) {
    const msg = err instanceof Error ? err.message : String(err);
    pushEvent({ type: "failed", error: msg });
    return;
  }

  const modelId = rpc.sessionState().currentModelId || fallbackModel.trim();
  const ctxUsage = state.contextUsage ?? rpc.contextUsage();
  const usage = buildAgyUsage(result, modelId, durationMs, ctxUsage);
  const goal = finishAgyGoal(state, stopReason, usage?.totalTokens);
  pushEvent({
    type: "completed",
    text: state.text,
    usage,
    goal,
    plan: state.plan,
  });
}

export function adoptAgyBackgroundTurn(params: {
  monitor?: AgyBrainMonitor;
  managed: ManagedProcess;
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  runtimeOptions: { permissionMode?: string; backgroundTurnIdleTimeoutMs?: number };
  permissions: AgyPermissionTracker;
  closeSignal: AbortSignal;
  signal?: AbortSignal;
  setTurnAbort: (ac: AbortController | null) => void;
  resetTurnState: () => void;
  setSessionIds: (rawSid: string, providerSid: string) => void;
  isInterrupted: () => boolean;
  onPhaseChange: (phase: "idle" | "running") => void;
  pushEvent: (ev: RuntimeEvent) => void;
  trackActiveSend: (p: Promise<void>) => void;
}): void {
  const adopted = params.monitor?.adoptTurn();
  if (!adopted) throw new Error("No claimed Antigravity background turn to adopt");
  const turnAbort = new AbortController();
  params.setTurnAbort(turnAbort);
  const combined = AbortSignal.any(
    params.signal
      ? [params.signal, params.closeSignal, turnAbort.signal]
      : [params.closeSignal, turnAbort.signal],
  );
  if (combined.aborted) {
    adopted.stream.closeInput();
    params.monitor?.finishBackgroundTurn(adopted.stream);
    adopted.releaseTurn();
    params.setTurnAbort(null);
    throw new Error("Background turn adoption aborted");
  }
  params.resetTurnState();
  const activeSid = resolveAgyActiveSessionId(params.rpc, params.monitor?.activeSessionId());
  if (activeSid) {
    params.setSessionIds(
      activeSid,
      encodeAgyProviderSessionId(activeSid, params.req.workspacePath),
    );
  }
  const p = Promise.resolve()
    .then(() =>
      runAgyBackgroundTurn({
        managed: params.managed,
        rpc: params.rpc,
        req: params.req,
        runtimeOptions: params.runtimeOptions,
        permissions: params.permissions,
        stream: adopted.stream,
        activeSessionId: activeSid,
        idleTimeoutMs: params.runtimeOptions.backgroundTurnIdleTimeoutMs,
        signal: combined,
        isInterrupted: params.isInterrupted,
        onFinishStream: () => params.monitor?.finishBackgroundTurn(adopted.stream),
        releaseTurn: adopted.releaseTurn,
        onKickPending: () => params.monitor?.kickPending(),
        onPhaseChange: params.onPhaseChange,
        pushEvent: params.pushEvent,
      }),
    )
    .finally(() => {
      params.setTurnAbort(null);
    });
  params.trackActiveSend(p);
}
