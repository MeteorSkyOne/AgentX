import type { Subprocess } from "bun";
import type { BridgeChildRpcGate } from "./child-rpc.ts";
import type { BridgeOutboundQueue, OutboundEntry } from "./outbound-queue.ts";
import type { BridgeOutboundWriter } from "./outbound-writer.ts";
import {
  BRIDGE_INVALID_REQUEST,
  BRIDGE_SERVER_ERROR,
  type BridgeIncomingNotificationHandler,
  type BridgeProcessTrackerLike,
  BridgeRpcError,
  redactBridgeSecrets,
} from "./protocol.ts";
import {
  computeBridgeGracefulDeadline,
  parseBridgeIncomingFrame,
  reapBridgeProcessGroup,
  waitForProcessExit,
} from "./transport-io.ts";

export interface PendingHostRequest {
  state: "queued" | "sending" | "sent";
  outboundEntry: OutboundEntry;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export interface TransportShutdownContext {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  reason: string;
  gracefulKillTimeoutMs: number;
  deadlineAt?: number;
  crashCleanupPromise?: Promise<void>;
  processTracker?: BridgeProcessTrackerLike;
  outbound: BridgeOutboundQueue;
  writer: BridgeOutboundWriter;
  isExited: () => boolean;
  isBroken: () => boolean;
  hasDeferredCancels: () => boolean;
  cancelAllPending: (reason: string) => void;
  flushDeferredCancels: () => void;
  clearDeferredCancels: () => void;
  enqueueShutdownControl: (reason: string) => void;
  clearChildRpc: () => void;
}

/**
 * Cooperatively flushes pending/deferred cancellations before sending `plugin/shutdown`,
 * then closes stdin and reaps the detached process group within a single unified deadline.
 */
export async function executeTransportShutdown(ctx: TransportShutdownContext): Promise<void> {
  const pid = ctx.proc.pid;

  ctx.cancelAllPending(ctx.reason);
  ctx.outbound.dropAllEvents();
  ctx.flushDeferredCancels();

  const gracefulDeadline = computeBridgeGracefulDeadline(ctx.gracefulKillTimeoutMs, ctx.deadlineAt);
  if (!ctx.isExited() && !ctx.isBroken()) {
    while (
      !ctx.isExited() &&
      !ctx.isBroken() &&
      (ctx.hasDeferredCancels() || ctx.outbound.count > 0 || ctx.writer.isSending)
    ) {
      ctx.flushDeferredCancels();
      const rem = gracefulDeadline - Date.now();
      if (rem <= 15) break;
      if (ctx.outbound.count > 0) ctx.writer.schedule();
      await ctx.writer.waitForIdleBounded(Math.min(120, rem - 10));
    }

    const rem = gracefulDeadline - Date.now();
    if (!ctx.hasDeferredCancels() && !ctx.isBroken() && !ctx.writer.isSending && rem > 15) {
      ctx.enqueueShutdownControl(ctx.reason);
      await ctx.writer.waitForIdleBounded(Math.min(120, Math.floor(rem * 0.4)));
    }
    ctx.outbound.clear();
    ctx.writer.endStdinSafely(ctx.proc);
    const coopWaitMs = Math.max(
      0,
      Math.min(200, Math.floor((gracefulDeadline - Date.now()) * 0.25)),
    );
    if (coopWaitMs > 0) await waitForProcessExit(ctx.proc, coopWaitMs);
  }

  ctx.clearDeferredCancels();
  ctx.outbound.clear();
  ctx.clearChildRpc();
  await (ctx.crashCleanupPromise ??
    reapBridgeProcessGroup(pid, Math.max(0, gracefulDeadline - Date.now()), ctx.deadlineAt));
  ctx.processTracker?.unregister(pid);
}

export function waitForSignalOrCondition(
  waiters: Set<() => void>,
  isDone: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (isDone() || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const check = () => {
      if (settled) return;
      if (signal?.aborted || isDone()) {
        settled = true;
        waiters.delete(check);
        signal?.removeEventListener("abort", check);
        resolve();
      }
    };
    waiters.add(check);
    signal?.addEventListener("abort", check, { once: true });
    check();
  });
}

export function dispatchBridgeIncomingLine(
  trimmed: string,
  deps: {
    childRpc: BridgeChildRpcGate;
    pending: Map<number, PendingHostRequest>;
    secretsToRedact: readonly string[];
    onIncomingNotification?: BridgeIncomingNotificationHandler;
    notifyInFlightWaiters: () => void;
  },
): void | Promise<void> {
  const frame = parseBridgeIncomingFrame(trimmed, BRIDGE_SERVER_ERROR);
  if (!frame) return;
  if (frame.kind === "invalid_request_id") {
    deps.childRpc.sendBestEffortError(null, BRIDGE_INVALID_REQUEST, "Invalid Request");
    return;
  }
  if (frame.kind === "notification") {
    try {
      deps.onIncomingNotification?.(frame.method, frame.params);
    } catch {}
    return;
  }
  if (frame.kind === "request") {
    return deps.childRpc.admit(
      frame.id,
      frame.method,
      frame.params,
      Buffer.byteLength(trimmed, "utf8"),
    );
  }
  const entry = deps.pending.get(frame.id);
  if (!entry) return;
  deps.pending.delete(frame.id);
  clearTimeout(entry.timer);
  entry.cleanupAbort?.();
  if (frame.kind === "response_error") {
    entry.reject(
      new BridgeRpcError(frame.code, redactBridgeSecrets(frame.message, deps.secretsToRedact)),
    );
  } else {
    entry.resolve(frame.result);
  }
  deps.notifyInFlightWaiters();
}
