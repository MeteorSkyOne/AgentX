import type { Disposer, Logger } from "./types.ts";

type Listener = (payload: unknown) => void | Promise<void>;

interface Subscription {
  pluginId: string;
  handler: Listener;
}

export class EventBus {
  private readonly listeners = new Map<string, Set<Subscription>>();
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  subscribe(eventName: string, pluginId: string, handler: Listener): Disposer {
    let bucket = this.listeners.get(eventName);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(eventName, bucket);
    }
    const sub: Subscription = { pluginId, handler };
    bucket.add(sub);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      bucket?.delete(sub);
      if (bucket && bucket.size === 0) {
        this.listeners.delete(eventName);
      }
    };
  }

  async emit(eventName: string, payload: unknown): Promise<void> {
    const bucket = this.listeners.get(eventName);
    if (!bucket || bucket.size === 0) return;

    const snapshot = Array.from(bucket);
    await Promise.all(
      snapshot.map(async (sub) => {
        try {
          await sub.handler(payload);
        } catch (err) {
          this.logger.error(`Event listener failed for "${eventName}"`, {
            pluginId: sub.pluginId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  listenerCount(eventName?: string): number {
    if (eventName) {
      return this.listeners.get(eventName)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.listeners.values()) {
      total += bucket.size;
    }
    return total;
  }
}
