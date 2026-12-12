import type { BackgroundTurnOfferOptions } from "@agentx/plugin-sdk";

export type ClaudeBackgroundTurnOffer = (
  sessionKey: string,
  options?: BackgroundTurnOfferOptions,
) => boolean;

const MAX_DETACHED_TURNS_PER_KEY = 32;

/**
 * Holds already-completed Claude background turns (raw stream-json lines up through `result`)
 * decoupled from `ManagedProcess`'s turn lock so a preparing foreground run never deadlocks
 * and completed background replies are preserved across foreground turns on the same PID.
 */
export class DetachedBackgroundQueue {
  private readonly queues = new Map<string, string[][]>();
  private readonly offered = new Set<string>();

  enqueue(sessionKey: string, lines: string[]): void {
    let list = this.queues.get(sessionKey);
    if (!list) {
      list = [];
      this.queues.set(sessionKey, list);
    }
    if (list.length >= MAX_DETACHED_TURNS_PER_KEY) {
      list.shift();
    }
    list.push(lines);
  }

  hasPending(sessionKey: string): boolean {
    return this.offered.has(sessionKey) || (this.queues.get(sessionKey)?.length ?? 0) > 0;
  }

  offerNextIfIdle(sessionKey: string, offer: ClaudeBackgroundTurnOffer): boolean {
    if (this.offered.has(sessionKey)) return true;
    const list = this.queues.get(sessionKey);
    if (!list || list.length === 0) return false;

    this.offered.add(sessionKey);
    let accepted = false;
    try {
      accepted = offer(sessionKey, { detached: true });
    } catch {
      accepted = false;
    }
    if (!accepted) {
      this.offered.delete(sessionKey);
      // Host explicitly declined (e.g. member removed or shutting down): drop stale detached turns.
      this.queues.delete(sessionKey);
      return false;
    }
    return true;
  }

  adopt(sessionKey: string): string[] | null {
    if (!this.offered.has(sessionKey)) return null;
    this.offered.delete(sessionKey);
    const list = this.queues.get(sessionKey);
    const lines = list?.shift() ?? null;
    if (list && list.length === 0) {
      this.queues.delete(sessionKey);
    }
    return lines;
  }

  /** Drops ALL queued and offered detached turns for `sessionKey` (used on cancel/abandon/removal). */
  clearKey(sessionKey: string): void {
    this.offered.delete(sessionKey);
    this.queues.delete(sessionKey);
  }

  clearAll(): void {
    this.queues.clear();
    this.offered.clear();
  }
}

export type LineReadResult =
  | { kind: "line"; line: string }
  | { kind: "eof" }
  | { kind: "aborted" }
  | { kind: "timeout" };

export interface SharedLineStream {
  lines: string[];
  ended: boolean;
  waiter: (() => void) | null;
  sessionId: string;
  claimTimeoutMs: number;
  offerBackgroundTurn: ClaudeBackgroundTurnOffer;
  detachedTurns?: DetachedBackgroundQueue;
  /** True when a streaming turn claimed the process behind an earlier detached turn and awaits its offer. */
  streamingOfferDeferred: boolean;
  onRecycle: () => Promise<void>;
}

export async function readNextStreamLine(
  stream: SharedLineStream,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<LineReadResult> {
  if (signal?.aborted) return { kind: "aborted" };
  while (stream.lines.length === 0) {
    if (signal?.aborted) return { kind: "aborted" };
    if (stream.ended) return { kind: "eof" };

    const outcome = await new Promise<"wake" | "aborted" | "timeout">((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (result: "wake" | "aborted" | "timeout") => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (stream.waiter === onWake) {
          stream.waiter = null;
        }
        resolve(result);
      };

      const onAbort = () => finish("aborted");
      const onWake = () => finish("wake");

      stream.waiter = onWake;
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => finish("timeout"), Math.max(0, timeoutMs));
      }
    });

    if (outcome === "aborted") return { kind: "aborted" };
    if (outcome === "timeout") return { kind: "timeout" };
  }

  const line = stream.lines.shift();
  return line !== undefined ? { kind: "line", line } : { kind: "eof" };
}
