export interface QueuedOutputItem {
  serialized: string;
  byteLength: number;
  resolve: () => void;
}

export type StdioWriteLineFn = (
  line: string,
  signal?: AbortSignal,
  onProgress?: (bytesWritten: number) => void,
) => void | Promise<void>;

export {
  type ClassifiedStdioLine,
  ControlResponseBuffer,
  classifyIncomingStdioLine,
  type PendingControlResponse,
  typedRequestKey,
} from "./stdio-classify.ts";

import { typedRequestKey } from "./stdio-classify.ts";

interface IndexedSlot<T> {
  value: T;
  key: string | null;
  byteLength: number;
  cancelled: boolean;
}

/**
 * Amortized O(1) FIFO queue with O(1) typed request-ID cancellation lookup and exact byte accounting.
 * Used both for admitted-pending ordinary requests and parse-once deferred input frames so
 * incoming lines are never re-parsed or linearly scanned on backpressure wakeups.
 */
export class IndexedInputQueue<T> {
  private slots: Array<IndexedSlot<T>> = [];
  private head = 0;
  private activeCount = 0;
  private activeBytes = 0;
  private readonly byKey = new Map<string, Array<IndexedSlot<T>>>();

  get length(): number {
    return this.activeCount;
  }

  get bytes(): number {
    return this.activeBytes;
  }

  canAccept(byteLength: number, maxCount: number, maxBytes: number): boolean {
    return (
      this.activeCount < maxCount &&
      (this.activeCount === 0 || this.activeBytes + byteLength <= maxBytes)
    );
  }

  isFull(maxCount: number, maxBytes: number): boolean {
    return this.activeCount >= maxCount || this.activeBytes >= maxBytes;
  }

  push(value: T, byteLength: number, requestId: string | number | null): void {
    const key = requestId === null ? null : typedRequestKey(requestId);
    const slot: IndexedSlot<T> = { value, key, byteLength, cancelled: false };
    this.slots.push(slot);
    this.activeCount++;
    this.activeBytes += byteLength;
    if (key !== null) {
      let list = this.byKey.get(key);
      if (!list) {
        list = [];
        this.byKey.set(key, list);
      }
      list.push(slot);
    }
  }

  peek(): T | undefined {
    this.skipCancelled();
    return this.slots[this.head]?.value;
  }

  shift(): T | undefined {
    this.skipCancelled();
    const slot = this.slots[this.head];
    if (!slot) return undefined;
    this.head++;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.activeBytes = Math.max(0, this.activeBytes - slot.byteLength);
    if (slot.key !== null) this.unlinkKey(slot.key, slot);
    if (this.head >= 64 && this.head * 2 >= this.slots.length) {
      this.slots = this.slots.slice(this.head);
      this.head = 0;
    }
    return slot.value;
  }

  cancelById(requestId: string | number): boolean {
    const key = typedRequestKey(requestId);
    const list = this.byKey.get(key);
    if (!list || list.length === 0) return false;
    const slot = list.shift();
    if (list.length === 0) this.byKey.delete(key);
    if (!slot || slot.cancelled) return false;
    slot.cancelled = true;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.activeBytes = Math.max(0, this.activeBytes - slot.byteLength);
    return true;
  }

  clear(): void {
    this.slots = [];
    this.head = 0;
    this.activeCount = 0;
    this.activeBytes = 0;
    this.byKey.clear();
  }

  private skipCancelled(): void {
    while (this.head < this.slots.length && this.slots[this.head]?.cancelled) {
      this.head++;
    }
    if (this.head >= 64 && this.head * 2 >= this.slots.length) {
      this.slots = this.slots.slice(this.head);
      this.head = 0;
    }
  }

  private unlinkKey(key: string, target: IndexedSlot<T>): void {
    const list = this.byKey.get(key);
    if (!list) return;
    const idx = list.indexOf(target);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.byKey.delete(key);
  }
}

/**
 * Waits until `isDone()` becomes true or `signal` aborts, guarded by a progress-resetting
 * stall timer and an optional hard upper-bound timer.
 */
export function waitWithStallTimers(params: {
  signal: AbortSignal;
  isDone: () => boolean;
  stallTimeoutMs: number;
  stallReason: string;
  maxTimeoutMs?: number;
  maxReason?: string;
  registerWatchers: (check: () => void, onProgress: () => void) => void;
  clearWatchers: () => void;
  onTimeout: (reason: string) => void;
}): Promise<void> {
  if (params.isDone() || params.signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      params.clearWatchers();
      params.signal.removeEventListener("abort", finish);
      resolve();
    };

    const resetStallTimer = () => {
      if (settled) return;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        params.onTimeout(params.stallReason);
        finish();
      }, params.stallTimeoutMs);
    };

    params.registerWatchers(() => {
      if (params.isDone()) finish();
    }, resetStallTimer);
    params.signal.addEventListener("abort", finish, { once: true });

    if (params.isDone() || params.signal.aborted) {
      finish();
      return;
    }
    resetStallTimer();
    if (params.maxTimeoutMs !== undefined && params.maxReason) {
      const hardReason = params.maxReason;
      hardTimer = setTimeout(() => {
        params.onTimeout(hardReason);
        finish();
      }, params.maxTimeoutMs);
    }
  });
}

/**
 * Explicit FIFO serialized output queue with exact byte/count accounting, capacity gating,
 * progress notifications, immediate memory release on abort, and synchronous truncation detection.
 */
export class StdioOutputQueue {
  private readonly queue: QueuedOutputItem[] = [];
  private activeItem: QueuedOutputItem | null = null;
  private activeBytesWritten = 0;
  private queuedBytes = 0;
  private pumping = false;
  private truncated = false;

  constructor(
    private readonly writeLine: StdioWriteLineFn,
    private readonly signal: AbortSignal,
    private readonly hooks: {
      onProgress: () => void;
      onCapacityChange: () => void;
      onDrainCheck: () => void;
      onFatalWriteError: (reason: string) => void;
    },
  ) {}

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  get pendingCount(): number {
    return this.queue.length + (this.activeItem ? 1 : 0);
  }

  get hasPending(): boolean {
    return this.queue.length > 0 || this.activeItem !== null;
  }

  get truncatedFrame(): boolean {
    return this.truncated;
  }

  canEnqueue(extraBytes: number, maxBytes: number, maxMessages: number): boolean {
    if (this.pendingCount === 0) return true;
    if (this.pendingCount >= maxMessages) return false;
    if (this.queuedBytes + extraBytes > maxBytes) return false;
    return true;
  }

  enqueue(payload: unknown): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    return this.enqueueSerialized(serialized, byteLength);
  }

  enqueueSerialized(serialized: string, byteLength: number): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.queue.push({ serialized, byteLength, resolve });
      this.queuedBytes += byteLength;
      void this.pump();
    });
  }

  /**
   * Synchronously records whether an in-progress frame was truncated and releases all unstarted
   * serialized frames immediately so large buffered payloads are freed on abort/shutdown.
   */
  abortAndClear(): void {
    if (
      this.activeItem &&
      this.activeBytesWritten > 0 &&
      this.activeBytesWritten < this.activeItem.byteLength
    ) {
      this.truncated = true;
    }
    while (this.queue.length > 0) {
      const dropped = this.queue.shift();
      if (dropped) {
        this.queuedBytes = Math.max(0, this.queuedBytes - dropped.byteLength);
        dropped.resolve();
      }
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && !this.signal.aborted) {
        const item = this.queue.shift();
        if (!item) break;
        this.activeItem = item;
        this.activeBytesWritten = 0;
        try {
          await this.writeLine(item.serialized, this.signal, (n) => {
            if (n > 0) {
              this.activeBytesWritten += n;
              this.hooks.onProgress();
            }
          });
          if (this.signal.aborted) {
            if (this.activeBytesWritten > 0 && this.activeBytesWritten < item.byteLength) {
              this.truncated = true;
            }
          } else {
            this.hooks.onProgress();
          }
        } catch (err) {
          if (this.activeBytesWritten > 0 && this.activeBytesWritten < item.byteLength) {
            this.truncated = true;
          }
          const msg = err instanceof Error ? err.message : "Stdio write failed";
          this.hooks.onFatalWriteError(msg);
        } finally {
          this.activeItem = null;
          this.activeBytesWritten = 0;
          this.queuedBytes = Math.max(0, this.queuedBytes - item.byteLength);
          item.resolve();
          this.hooks.onCapacityChange();
          this.hooks.onDrainCheck();
        }
      }
    } finally {
      this.pumping = false;
      this.hooks.onDrainCheck();
    }
  }
}
