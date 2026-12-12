import type { PluginLifecycleState } from "@agentx/protocol";
import type { Disposer, DrainHandler, Logger } from "./types.ts";

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

export interface DisposeReport {
  disposedCount: number;
  errors: Array<{ index: number; error: unknown }>;
}

/**
 * Tracks a single plugin's lifecycle state, reversible effects, and drain handlers.
 * Effects are always unwound in strict LIFO order with per-disposer error & timeout isolation.
 */
export class PluginScope {
  readonly pluginId: string;
  private state: PluginLifecycleState = "registered";
  private lastError?: string;
  private readonly disposers: Disposer[] = [];
  private readonly drainHandlers: DrainHandler[] = [];
  private readonly logger: Logger;

  constructor(pluginId: string, logger: Logger) {
    this.pluginId = pluginId;
    this.logger = logger;
  }

  getState(): PluginLifecycleState {
    return this.state;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  setState(next: PluginLifecycleState, error?: string): void {
    this.state = next;
    this.lastError = error;
  }

  addDisposer(disposer: Disposer): void {
    this.disposers.push(disposer);
  }

  addDrainHandler(handler: DrainHandler): void {
    this.drainHandlers.push(handler);
  }

  get effectCount(): number {
    return this.disposers.length;
  }

  async drain(options: { force?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.drainHandlers.length === 0) return;
    const force = options.force ?? false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            controller.abort(new Error(`Drain timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;

    try {
      const handlers = [...this.drainHandlers];
      await Promise.all(
        handlers.map(async (handler) => {
          try {
            await Promise.race([
              Promise.resolve(handler({ force, signal: controller.signal })),
              new Promise<void>((resolve) => {
                if (controller.signal.aborted) {
                  resolve();
                  return;
                }
                controller.signal.addEventListener("abort", () => resolve(), { once: true });
              }),
            ]);
          } catch (err) {
            this.logger.warn("Plugin drain handler failed", {
              pluginId: this.pluginId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      this.drainHandlers.length = 0;
    }
  }

  async disposeEffects(timeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS): Promise<DisposeReport> {
    const errors: Array<{ index: number; error: unknown }> = [];
    let disposedCount = 0;

    // Drain the stack in strict LIFO order; isolate every disposer so one failure never leaks others.
    while (this.disposers.length > 0) {
      const index = this.disposers.length - 1;
      const disposer = this.disposers.pop();
      if (!disposer) continue;
      try {
        await runDisposerWithTimeout(disposer, timeoutMs);
        disposedCount++;
      } catch (error) {
        errors.push({ index, error });
        this.logger.error("Plugin effect disposer failed during LIFO cleanup", {
          pluginId: this.pluginId,
          effectIndex: index,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.drainHandlers.length = 0;
    return { disposedCount, errors };
  }
}

async function runDisposerWithTimeout(disposer: Disposer, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    await disposer();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(disposer()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Effect disposer timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
