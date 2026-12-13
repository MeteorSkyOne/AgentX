import type { BridgeOutboundQueue } from "./outbound-queue.ts";
import {
  BRIDGE_INTERNAL_ERROR,
  BRIDGE_SERVER_ERROR,
  type BridgeIncomingRequestHandler,
  MAX_BRIDGE_LINE_BYTES,
} from "./protocol.ts";
import { encodeBridgeLine, formatChildRpcErrorPayload } from "./transport-io.ts";

const MAX_QUEUED_HOST_CALLS = 256;
const MAX_QUEUED_HOST_CALL_BYTES = 2 * 1024 * 1024;
const MAX_DEFERRED_ERRORS = 4;
const MAX_DEFERRED_ERROR_BYTES = 4 * 1024 * 1024;

interface QueuedHostCall {
  id: string | number | null;
  method: string;
  params: unknown;
  byteLength: number;
}

export interface ChildRpcGateDeps {
  outbound: BridgeOutboundQueue;
  maxConcurrent: number;
  responseTimeoutMs: number;
  isAliveForResponse: () => boolean;
  isClosing: () => boolean;
  isBroken: () => boolean;
  hasPendingHostRequests: () => boolean;
  scheduleWrite: () => void;
  onInFlightChanged: () => void;
  onResponseSaturation: (reason: string) => void;
  onIncomingRequest: BridgeIncomingRequestHandler;
}

/**
 * Coordinates admission and reliable response delivery for child-initiated `host/*` RPCs.
 * Buffers incoming host calls in a bounded FIFO queue (256 / 2 MiB) so stdout parsing never
 * deadlocks duplex host->child RPC responses while keeping active concurrency & response
 * delivery strictly coupled to stdin write completion (`onSettled`).
 */
export class BridgeChildRpcGate {
  private readonly deps: ChildRpcGateDeps;
  private readonly capacityWaiters = new Set<() => void>();
  private readonly pendingQueue: Array<QueuedHostCall | undefined> = [];
  private pendingHead = 0;
  private pendingBytes = 0;
  private inFlight = 0;
  private deferredErrors = 0;
  private deferredErrorBytes = 0;

  constructor(deps: ChildRpcGateDeps) {
    this.deps = deps;
  }

  get pendingCount(): number {
    return this.pendingQueue.length - this.pendingHead;
  }

  get inFlightCount(): number {
    return this.inFlight + this.pendingCount;
  }

  clearPendingAndNotify(): void {
    this.pendingQueue.length = 0;
    this.pendingHead = 0;
    this.pendingBytes = 0;
    this.deps.onInFlightChanged();
    this.wakeWaiters();
  }

  notifyCapacity(): void {
    if (this.deps.isBroken()) {
      this.clearPendingAndNotify();
      return;
    }
    this.pumpPendingCalls();
    this.wakeWaiters();
  }

  sendBestEffortError(id: string | number | null, code: number, message: string): void {
    if (!this.deps.isAliveForResponse() || this.deps.isBroken()) return;
    const entry = this.deps.outbound.enqueueResponse(
      encodeBridgeLine({ jsonrpc: "2.0", id, error: { code, message } }),
    );
    if (entry) this.deps.scheduleWrite();
  }

  admit(
    id: string | number | null,
    method: string,
    params: unknown,
    byteLength = 256,
  ): void | Promise<void> {
    if (this.deps.isBroken()) return;
    if (this.deps.isClosing() && method !== "host/log") {
      this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
      return;
    }
    if (this.pendingCount === 0 && this.canDispatchNow()) {
      void this.executeAndReply(id, method, params);
      return;
    }
    if (this.canQueue(byteLength)) {
      this.enqueuePending({ id, method, params, byteLength });
      return;
    }
    if (this.deps.hasPendingHostRequests()) {
      this.rejectOverloaded(id);
      return;
    }

    // No pending host->child requests depend on stdout responses: apply safe stdout backpressure
    // until queue space frees, or wake immediately if a host->child request arrives / transport stops.
    return this.waitForCapacity(
      () =>
        this.canQueue(byteLength) ||
        (this.pendingCount === 0 && this.canDispatchNow()) ||
        this.deps.hasPendingHostRequests(),
    ).then((ok) => {
      if (this.deps.isBroken()) return;
      if (!ok) {
        if (this.deps.isClosing() && this.deps.isAliveForResponse() && method !== "host/log") {
          this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
        }
        return;
      }
      if (this.deps.isClosing() && method !== "host/log") {
        this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
        return;
      }
      if (this.pendingCount === 0 && this.canDispatchNow()) {
        void this.executeAndReply(id, method, params);
      } else if (this.canQueue(byteLength)) {
        this.enqueuePending({ id, method, params, byteLength });
      } else {
        this.rejectOverloaded(id);
      }
    });
  }

  private canDispatchNow(): boolean {
    return (
      !this.deps.isBroken() &&
      this.inFlight < this.deps.maxConcurrent &&
      this.deps.outbound.hasResponseHeadroom()
    );
  }

  private canQueue(byteLength: number): boolean {
    return (
      this.pendingCount < MAX_QUEUED_HOST_CALLS &&
      (this.pendingCount === 0 || this.pendingBytes + byteLength <= MAX_QUEUED_HOST_CALL_BYTES)
    );
  }

  private enqueuePending(item: QueuedHostCall): void {
    this.pendingQueue.push(item);
    this.pendingBytes += item.byteLength;
    this.deps.onInFlightChanged();
  }

  private shiftPending(): QueuedHostCall | undefined {
    while (this.pendingHead < this.pendingQueue.length) {
      const item = this.pendingQueue[this.pendingHead];
      this.pendingQueue[this.pendingHead] = undefined;
      this.pendingHead++;
      if (!item) continue;
      this.pendingBytes = Math.max(0, this.pendingBytes - item.byteLength);
      if (this.pendingHead >= this.pendingQueue.length) {
        this.pendingQueue.length = 0;
        this.pendingHead = 0;
      } else if (this.pendingHead >= 64 && this.pendingHead * 2 >= this.pendingQueue.length) {
        this.pendingQueue.splice(0, this.pendingHead);
        this.pendingHead = 0;
      }
      return item;
    }
    this.pendingQueue.length = 0;
    this.pendingHead = 0;
    return undefined;
  }

  private pumpPendingCalls(): void {
    while (this.pendingCount > 0 && this.canDispatchNow()) {
      const next = this.shiftPending();
      if (!next) break;
      if (this.deps.isClosing() && next.method !== "host/log") {
        this.sendBestEffortError(next.id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
        this.deps.onInFlightChanged();
        continue;
      }
      void this.executeAndReply(next.id, next.method, next.params);
    }
  }

  private rejectOverloaded(id: string | number | null): void {
    if (!this.deps.isAliveForResponse() || this.deps.isBroken()) return;
    const serialized = encodeBridgeLine({
      jsonrpc: "2.0",
      id,
      error: { code: BRIDGE_SERVER_ERROR, message: "Too many concurrent host calls" },
    });
    const neededBytes = Buffer.byteLength(serialized, "utf8");
    if (neededBytes > MAX_BRIDGE_LINE_BYTES) {
      if (!this.deps.isClosing()) {
        this.deps.onResponseSaturation(
          "Overload error response exceeded maximum bridge frame size",
        );
      }
      return;
    }
    const entry = this.deps.outbound.enqueueResponse(serialized);
    if (entry) {
      this.deps.scheduleWrite();
      return;
    }
    if (
      this.deferredErrors < MAX_DEFERRED_ERRORS &&
      this.deferredErrorBytes + neededBytes <= MAX_DEFERRED_ERROR_BYTES
    ) {
      void this.deliverDeferredError(serialized, neededBytes);
      return;
    }
    if (!this.deps.isClosing()) {
      this.deps.onResponseSaturation("Outbound host RPC error response queue saturated");
    }
  }

  private async deliverDeferredError(serialized: string, neededBytes: number): Promise<void> {
    this.deferredErrors++;
    this.deferredErrorBytes += neededBytes;
    this.inFlight++;
    this.deps.onInFlightChanged();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.deferredErrors = Math.max(0, this.deferredErrors - 1);
      this.deferredErrorBytes = Math.max(0, this.deferredErrorBytes - neededBytes);
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.deps.onInFlightChanged();
      this.notifyCapacity();
    };

    try {
      while (this.deps.isAliveForResponse() && !this.deps.isBroken()) {
        const entry = this.deps.outbound.enqueueResponse(serialized, release);
        if (entry) {
          this.deps.scheduleWrite();
          return;
        }
        const ready = await this.waitForCapacity(
          () => this.deps.outbound.hasResponseHeadroom(neededBytes),
          this.deps.responseTimeoutMs,
        );
        if (!ready) break;
      }
      release();
      if (this.deps.isAliveForResponse() && !this.deps.isClosing() && !this.deps.isBroken()) {
        this.deps.onResponseSaturation("Outbound host RPC error response queue saturated");
      }
    } catch {
      release();
    }
  }

  private wakeWaiters(): void {
    if (this.capacityWaiters.size === 0) return;
    for (const wake of Array.from(this.capacityWaiters)) wake();
  }

  private waitForCapacity(predicate: () => boolean, timeoutMs?: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        this.capacityWaiters.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (this.deps.isBroken() || !this.deps.isAliveForResponse() || this.deps.isClosing()) {
          finish(false);
        } else if (predicate()) {
          finish(true);
        }
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => finish(false), Math.max(25, timeoutMs));
      }
      this.capacityWaiters.add(check);
      check();
    });
  }

  private async executeAndReply(
    id: string | number | null,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (this.deps.isBroken()) return;
    if (this.deps.isClosing() && method !== "host/log") {
      this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
      this.deps.onInFlightChanged();
      return;
    }
    this.inFlight++;
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.deps.onInFlightChanged();
      this.notifyCapacity();
    };

    let payload: Record<string, unknown>;
    try {
      const result = await this.deps.onIncomingRequest(method, params);
      payload = { jsonrpc: "2.0", id, result: result ?? null };
    } catch (err) {
      payload = formatChildRpcErrorPayload(id, err);
    }

    if (this.deps.isBroken()) {
      releaseSlot();
      return;
    }

    let serialized = encodeBridgeLine(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BRIDGE_LINE_BYTES) {
      serialized = encodeBridgeLine({
        jsonrpc: "2.0",
        id,
        error: {
          code: BRIDGE_INTERNAL_ERROR,
          message: "Host RPC response exceeded maximum bridge frame size",
        },
      });
    }

    const neededBytes = Buffer.byteLength(serialized, "utf8");
    while (this.deps.isAliveForResponse() && !this.deps.isBroken()) {
      const entry = this.deps.outbound.enqueueResponse(serialized, releaseSlot);
      if (entry) {
        this.deps.scheduleWrite();
        return;
      }
      const spaceReady = await this.waitForCapacity(
        () => this.deps.outbound.hasResponseHeadroom(neededBytes),
        this.deps.responseTimeoutMs,
      );
      if (!spaceReady) break;
    }

    releaseSlot();
    if (this.deps.isAliveForResponse() && !this.deps.isClosing() && !this.deps.isBroken()) {
      this.deps.onResponseSaturation("Outbound host RPC response queue saturated");
    }
  }
}
