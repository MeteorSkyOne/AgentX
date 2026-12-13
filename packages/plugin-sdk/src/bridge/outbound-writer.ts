import type { Subprocess } from "bun";
import type { BridgeOutboundQueue, OutboundEntry } from "./outbound-queue.ts";

export interface OutboundWriterCallbacks {
  getProc: () => Subprocess<"pipe", "pipe", "pipe"> | null;
  isExited: () => boolean;
  beforeSendEntry: (entry: OutboundEntry) => boolean;
  afterSendEntry: (entry: OutboundEntry) => void;
  onWriteError?: (err: unknown) => void;
}

/**
 * Serialized async stdin pump for `OutOfProcessTransport`.
 * Awaits Bun `FileSink.write()` and `FileSink.flush()` Promises so kernel pipe backpressure
 * halts outbound draining instead of buffering unbounded frames inside FileSink.
 */
export class BridgeOutboundWriter {
  private readonly queue: BridgeOutboundQueue;
  private readonly callbacks: OutboundWriterCallbacks;
  private readonly idleWaiters = new Set<() => void>();
  private pumping = false;
  private scheduled = false;
  private sendingEntry: OutboundEntry | null = null;

  constructor(queue: BridgeOutboundQueue, callbacks: OutboundWriterCallbacks) {
    this.queue = queue;
    this.callbacks = callbacks;
  }

  get isSending(): boolean {
    return this.sendingEntry !== null;
  }

  schedule(): void {
    if (this.pumping || this.scheduled || !this.callbacks.getProc() || this.callbacks.isExited()) {
      return;
    }
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      void this.pump();
    });
  }

  async waitForIdleBounded(timeoutMs: number): Promise<void> {
    if (!this.pumping && !this.scheduled && this.queue.count === 0) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.idleWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(10, timeoutMs));
      this.idleWaiters.add(finish);
    });
  }

  endStdinSafely(proc: Subprocess<"pipe", "pipe", "pipe">): void {
    try {
      const endRes = proc.stdin.end();
      if (endRes instanceof Promise) {
        endRes.catch(() => undefined);
      }
    } catch {
      // Already closed.
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.callbacks.isExited()) {
        const proc = this.callbacks.getProc();
        if (!proc) break;
        const entry = this.queue.shift();
        if (!entry) break;
        if (entry.cancelled || !this.callbacks.beforeSendEntry(entry)) {
          entry.serialized = "";
          const cb = entry.onSettled;
          entry.onSettled = undefined;
          cb?.();
          continue;
        }
        const payload = entry.serialized;
        entry.serialized = "";
        this.sendingEntry = entry;
        let wrote = false;
        try {
          const written = proc.stdin.write(payload);
          if (written instanceof Promise) {
            await written;
          }
          if (this.callbacks.isExited()) break;
          const flushed = proc.stdin.flush();
          if (flushed instanceof Promise) {
            await flushed;
          }
          wrote = true;
        } catch (err) {
          // Notify transport immediately on EPIPE / broken pipe so dead stdin cannot keep running host calls.
          this.callbacks.onWriteError?.(err);
          break;
        } finally {
          this.sendingEntry = null;
          const cb = entry.onSettled;
          entry.onSettled = undefined;
          cb?.();
        }
        if (wrote) {
          this.callbacks.afterSendEntry(entry);
        }
      }
    } finally {
      this.sendingEntry = null;
      this.pumping = false;
      if (this.callbacks.getProc() && !this.callbacks.isExited() && this.queue.count > 0) {
        this.schedule();
      } else {
        for (const wake of Array.from(this.idleWaiters)) {
          this.idleWaiters.delete(wake);
          wake();
        }
      }
    }
  }
}
