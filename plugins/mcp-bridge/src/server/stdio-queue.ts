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

export type ClassifiedStdioLine =
  | { kind: "cancel"; requestId: string | number; raw: string; byteLength: number }
  | { kind: "ordinary"; id: string | number | null; raw: string; byteLength: number };

/**
 * Classifies an incoming NDJSON frame using parsed JSON-RPC 2.0 envelope semantics.
 * Only strict JSON-RPC 2.0 `notifications/cancelled` notifications (no `id` member, valid
 * string/number `params.requestId`, handling JSON string escapes like `\/`) enter the
 * priority cancellation path; all other frames route through ordinary protocol handling.
 */
export function classifyIncomingStdioLine(trimmed: string): ClassifiedStdioLine {
  const byteLength = Buffer.byteLength(trimmed, "utf8");
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const hasId = Object.hasOwn(rec, "id");
      if (
        !hasId &&
        rec.jsonrpc === "2.0" &&
        rec.method === "notifications/cancelled" &&
        rec.params &&
        typeof rec.params === "object" &&
        !Array.isArray(rec.params)
      ) {
        const reqId = (rec.params as Record<string, unknown>).requestId;
        if (typeof reqId === "string" || typeof reqId === "number") {
          return { kind: "cancel", requestId: reqId, raw: trimmed, byteLength };
        }
      }
      const id =
        hasId && (typeof rec.id === "string" || typeof rec.id === "number") ? rec.id : null;
      return { kind: "ordinary", id, raw: trimmed, byteLength };
    }
  } catch {
    // Malformed JSON -> route to ordinary protocol server for standard -32700 Parse error
  }
  return { kind: "ordinary", id: null, raw: trimmed, byteLength };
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
