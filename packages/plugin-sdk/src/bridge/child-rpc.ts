import type { BridgeOutboundQueue } from "./outbound-queue.ts";
import {
  BRIDGE_INTERNAL_ERROR,
  BRIDGE_SERVER_ERROR,
  type BridgeIncomingRequestHandler,
  MAX_BRIDGE_LINE_BYTES,
} from "./protocol.ts";
import { encodeBridgeLine, formatChildRpcErrorPayload } from "./transport-io.ts";

export interface ChildRpcGateDeps {
  outbound: BridgeOutboundQueue;
  maxConcurrent: number;
  responseTimeoutMs: number;
  isAliveForResponse: () => boolean;
  isClosing: () => boolean;
  scheduleWrite: () => void;
  onInFlightChanged: () => void;
  onResponseSaturation: (reason: string) => void;
  onIncomingRequest: BridgeIncomingRequestHandler;
}

/**
 * Coordinates admission and reliable response delivery for child-initiated `host/*` RPCs.
 * Keeps `inFlightCount` active until the response is written to stdin (or settled on exit),
 * pauses stdout reading when concurrency or outbound response headroom is exhausted, and
 * terminates the transport rather than silently dropping an already-executed RPC response.
 */
export class BridgeChildRpcGate {
  private readonly deps: ChildRpcGateDeps;
  private readonly capacityWaiters = new Set<() => void>();
  private inFlight = 0;

  constructor(deps: ChildRpcGateDeps) {
    this.deps = deps;
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  notifyCapacity(): void {
    if (this.capacityWaiters.size === 0) return;
    for (const wake of Array.from(this.capacityWaiters)) wake();
  }

  sendBestEffortError(id: string | number | null, code: number, message: string): void {
    if (!this.deps.isAliveForResponse()) return;
    const entry = this.deps.outbound.enqueueResponse(
      encodeBridgeLine({ jsonrpc: "2.0", id, error: { code, message } }),
    );
    if (entry) this.deps.scheduleWrite();
  }

  admit(id: string | number | null, method: string, params: unknown): void | Promise<void> {
    if (this.deps.isClosing() && method !== "host/log") {
      this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
      return;
    }
    const hasSlot = () =>
      this.inFlight < this.deps.maxConcurrent && this.deps.outbound.hasResponseHeadroom();
    if (hasSlot()) {
      void this.executeAndReply(id, method, params);
      return;
    }
    return this.waitForCapacity(hasSlot).then((ok) => {
      if (ok) {
        void this.executeAndReply(id, method, params);
      } else if (this.deps.isClosing() && this.deps.isAliveForResponse()) {
        this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
      }
    });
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
        if (predicate()) finish(true);
        else if (!this.deps.isAliveForResponse() || this.deps.isClosing()) finish(false);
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
    if (this.deps.isClosing() && method !== "host/log") {
      this.sendBestEffortError(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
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
    while (this.deps.isAliveForResponse()) {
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
    if (this.deps.isAliveForResponse() && !this.deps.isClosing()) {
      this.deps.onResponseSaturation("Outbound host RPC response queue saturated");
    }
  }
}
