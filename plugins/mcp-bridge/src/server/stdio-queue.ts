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

export function parseCancelledRequestId(raw: string): string | number | null {
  if (!raw.includes("notifications/cancelled")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.method !== "notifications/cancelled") return null;
    const params = rec.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) return null;
    const reqId = (params as Record<string, unknown>).requestId;
    return typeof reqId === "string" || typeof reqId === "number" ? reqId : null;
  } catch {
    return null;
  }
}

export function extractExactRequestId(raw: string): string | number | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const id = (parsed as Record<string, unknown>).id;
    return typeof id === "string" || typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

/**
 * Explicit FIFO serialized output queue with exact byte/count accounting, progress notifications,
 * immediate memory release on abort, and synchronous mid-frame truncation detection.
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

  enqueue(payload: unknown): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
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
