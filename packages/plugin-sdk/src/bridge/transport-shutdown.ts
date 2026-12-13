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

export interface TransportShutdownOptions {
  deadlineAt?: number;
  getDeadlineAt?: () => number | undefined;
  onDeadlineChange?: (cb: () => void) => () => void;
}

/**
 * Shared reactive deadline hub for one transport instance so crash-triggered process-group
 * reaping and subsequent disposer/shutdown calls share and dynamically tighten one deadline.
 */
export class BridgeShutdownDeadlineHub {
  private readonly getters: Array<() => number | undefined> = [];
  private readonly listeners = new Set<() => void>();
  private readonly unsubs: Array<() => void> = [];

  attach(options?: TransportShutdownOptions): void {
    if (!options) return;
    if (options.deadlineAt !== undefined) {
      const fixed = options.deadlineAt;
      this.getters.push(() => fixed);
    }
    if (options.getDeadlineAt) {
      this.getters.push(options.getDeadlineAt);
    }
    if (options.onDeadlineChange) {
      this.unsubs.push(options.onDeadlineChange(() => this.notify()));
    }
    this.notify();
  }

  getDeadlineAt(): number | undefined {
    let min: number | undefined;
    for (const get of this.getters) {
      const v = get();
      if (v !== undefined && (min === undefined || v < min)) min = v;
    }
    return min;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    this.listeners.clear();
  }

  reapProcessGroup(pid: number, gracefulKillTimeoutMs: number): Promise<void> {
    return reapBridgeProcessGroup(
      pid,
      gracefulKillTimeoutMs,
      () => this.getDeadlineAt(),
      (cb) => this.subscribe(cb),
    );
  }
}

export function rejectAllPendingRequests(
  pending: Map<number, PendingHostRequest>,
  outbound: BridgeOutboundQueue,
  err: Error,
  queuedOnly = false,
): void {
  for (const [id, entry] of Array.from(pending.entries())) {
    if (queuedOnly && entry.state !== "queued") continue;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    outbound.remove(entry.outboundEntry);
    entry.reject(err);
  }
}

export interface TransportShutdownContext {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  reason: string;
  gracefulKillTimeoutMs: number;
  getDeadlineAt: () => number | undefined;
  onDeadlineChange?: (cb: () => void) => () => void;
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
 * then closes stdin and reaps the detached process group within a reactively tightenable deadline.
 */
export async function executeTransportShutdown(ctx: TransportShutdownContext): Promise<void> {
  const pid = ctx.proc.pid;
  const startedAt = Date.now();
  const getGracefulDeadline = () =>
    computeBridgeGracefulDeadline(ctx.gracefulKillTimeoutMs, ctx.getDeadlineAt(), startedAt);

  ctx.cancelAllPending(ctx.reason);
  ctx.outbound.dropAllEvents();
  ctx.flushDeferredCancels();

  if (!ctx.isExited() && !ctx.isBroken()) {
    while (
      !ctx.isExited() &&
      !ctx.isBroken() &&
      (ctx.hasDeferredCancels() || ctx.outbound.count > 0 || ctx.writer.isSending)
    ) {
      ctx.flushDeferredCancels();
      const rem = getGracefulDeadline() - Date.now();
      if (rem <= 15) break;
      if (ctx.outbound.count > 0) ctx.writer.schedule();
      await ctx.writer.waitForIdleBounded(Math.min(120, rem - 10));
    }

    const rem = getGracefulDeadline() - Date.now();
    if (!ctx.hasDeferredCancels() && !ctx.isBroken() && !ctx.writer.isSending && rem > 15) {
      ctx.enqueueShutdownControl(ctx.reason);
      await ctx.writer.waitForIdleBounded(Math.min(120, Math.floor(rem * 0.4)));
    }
    ctx.outbound.clear();
    ctx.writer.endStdinSafely(ctx.proc);
    const coopWaitMs = Math.max(
      0,
      Math.min(200, Math.floor((getGracefulDeadline() - Date.now()) * 0.25)),
    );
    if (coopWaitMs > 0) {
      const wakeAc = new AbortController();
      const unsub = ctx.onDeadlineChange?.(() => {
        if (getGracefulDeadline() <= Date.now()) wakeAc.abort();
      });
      try {
        await waitForProcessExit(ctx.proc, coopWaitMs, wakeAc.signal);
      } finally {
        unsub?.();
      }
    }
  }

  ctx.clearDeferredCancels();
  ctx.outbound.clear();
  ctx.clearChildRpc();
  const remainingGracefulMs = Math.max(0, startedAt + ctx.gracefulKillTimeoutMs - Date.now());
  await (ctx.crashCleanupPromise ??
    reapBridgeProcessGroup(pid, remainingGracefulMs, ctx.getDeadlineAt, ctx.onDeadlineChange));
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
