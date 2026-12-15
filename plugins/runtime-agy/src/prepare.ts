import type { ContextUsage, ManagedProcess, StartSessionRequest } from "@agentx/plugin-sdk";
import {
  type AgyRecord,
  isMethodNotFoundAgyError,
  isMissingAgySessionError,
  strVal,
} from "./model.ts";
import {
  type AgyRuntimeOptions,
  buildAgySessionParams,
  usablePreviousAgySessionId,
} from "./protocol.ts";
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
  onSessionActivated?: (sessionId: string, resumed: boolean) => void;
  onSessionClosed?: () => void;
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
    onSessionActivated,
    onSessionClosed,
  } = params;

  await rpc.ensureInitialized(signal, startupTimeoutMs);
  const { activeSessionId } = rpc.sessionState();

  if (needsNewSession || (!desiredRawSessionId && !activeSessionId)) {
    if (activeSessionId) {
      onSessionClosed?.();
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
    onSessionActivated?.(sid, false);
    return sid;
  }

  if (!desiredRawSessionId) {
    onSessionActivated?.(activeSessionId, false);
    return activeSessionId;
  }
  if (desiredRawSessionId === activeSessionId) {
    onSessionActivated?.(activeSessionId, false);
    return activeSessionId;
  }

  if (activeSessionId) {
    onSessionClosed?.();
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
      const resumeMissing = isMissingAgySessionError(resumeErr, desiredRawSessionId);
      const loadMissing = isMissingAgySessionError(loadErr, desiredRawSessionId);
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
  onSessionActivated?.(sid, true);
  return sid;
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

export async function probeAgyContextUsage(params: {
  managed: ManagedProcess;
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  options: AgyRuntimeOptions;
  startupTimeoutMs: number;
  closeSessionTimeoutMs: number;
  closeSignal: AbortSignal;
  signal?: AbortSignal;
  onMessage: (msg: AgyRpcMessage) => Promise<void>;
  onSessionActivated?: (sessionId: string, resumed: boolean) => void;
  onSessionClosed?: () => void;
}): Promise<ContextUsage | null> {
  const {
    managed,
    rpc,
    req,
    options,
    startupTimeoutMs,
    closeSessionTimeoutMs,
    closeSignal,
    signal,
    onMessage,
    onSessionActivated,
    onSessionClosed,
  } = params;
  if (rpc.isClosed || !managed.isAlive) return null;

  const combined = signal ? AbortSignal.any([signal, closeSignal]) : closeSignal;
  if (combined.aborted) return null;

  let releaseTurn: (() => void) | undefined;
  try {
    releaseTurn = await managed.acquireTurn(combined);
  } catch {
    return null;
  }

  try {
    rpc.discardStaleMessages();
    const cached = rpc.contextUsage();
    const { activeSessionId } = rpc.sessionState();
    const prevRaw = usablePreviousAgySessionId(req.previousSessionId, req.workspacePath);
    if (cached && (!prevRaw || activeSessionId === prevRaw)) {
      return cached;
    }
    if (!prevRaw) return null;

    try {
      await ensureAgySession({
        rpc,
        req,
        options,
        needsNewSession: false,
        desiredRawSessionId: prevRaw,
        startupTimeoutMs,
        closeSessionTimeoutMs,
        signal: combined,
        onMessage,
        onSessionActivated,
        onSessionClosed,
      });
    } catch (err) {
      if (err instanceof StaleAgySessionError) return null;
      return rpc.contextUsage() ?? null;
    }

    // Wait briefly for `agy acp` to deliver its initial `usage_update` notification.
    const deadline = Date.now() + 500;
    while (!rpc.contextUsage() && !combined.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const read = await rpc.nextMessage(combined, remaining);
      if (read.kind !== "message") break;
      await onMessage(read.msg);
    }
    rpc.discardStaleMessages();
    return rpc.contextUsage() ?? null;
  } finally {
    releaseTurn();
  }
}
