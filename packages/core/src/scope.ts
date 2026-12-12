import type { PluginLifecycleState } from "@agentx/protocol";
import { PluginLifecycleError } from "./errors.ts";
import type { Disposer, DrainHandler, Logger, QuiesceHandler } from "./types.ts";

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

export interface DisposeReport {
  disposedCount: number;
  errors: Array<{ index: number; error: unknown }>;
}

/**
 * Tracks one activation generation of a plugin: lifecycle state, quiesce/drain hooks,
 * and reversible effects. Once closed, no further effects may be attached to this scope.
 */
export class PluginScope {
  readonly pluginId: string;
  private state: PluginLifecycleState = "registered";
  private lastError?: string;
  private closed = false;
  private readonly abortController = new AbortController();
  private readonly disposers: Disposer[] = [];
  private readonly quiesceHandlers: QuiesceHandler[] = [];
  private readonly drainHandlers: DrainHandler[] = [];
  private readonly logger: Logger;

  constructor(pluginId: string, logger: Logger) {
    this.pluginId = pluginId;
    this.logger = logger;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isClosed(): boolean {
    return this.closed;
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

  assertOpen(action: string): void {
    if (this.closed) {
      throw new PluginLifecycleError(
        this.pluginId,
        `Cannot ${action} on closed scope for plugin "${this.pluginId}"`,
      );
    }
  }

  addDisposer(disposer: Disposer): void {
    if (this.closed) {
      // Immediately unwind any stray resource registered after closure.
      void Promise.resolve(disposer()).catch((err) => {
        this.logger.error("Failed to immediately dispose late effect on closed scope", {
          pluginId: this.pluginId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      throw new PluginLifecycleError(
        this.pluginId,
        `Cannot register effect on closed scope for plugin "${this.pluginId}"`,
      );
    }
    this.disposers.push(disposer);
  }

  addQuiesceHandler(handler: QuiesceHandler): void {
    this.assertOpen("register quiesce handler");
    this.quiesceHandlers.push(handler);
  }

  addDrainHandler(handler: DrainHandler): void {
    this.assertOpen("register drain handler");
    this.drainHandlers.push(handler);
  }

  get effectCount(): number {
    return this.disposers.length;
  }

  /** Phase 1: Immediately signal shutdown and run quiesce hooks to reject new work. */
  async quiesce(): Promise<void> {
    this.closed = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(`Plugin "${this.pluginId}" is stopping`));
    }
    if (this.quiesceHandlers.length === 0) return;
    const handlers = [...this.quiesceHandlers];
    this.quiesceHandlers.length = 0;

    await Promise.all(
      handlers.map(async (handler) => {
        try {
          await handler();
        } catch (err) {
          this.logger.warn("Plugin quiesce handler failed", {
            pluginId: this.pluginId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  /** Phase 2: Wait for already-accepted work to finish (or cancel if force=true). */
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
      this.drainHandlers.length = 0;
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
    }
  }

  /** Phase 3: Unwind all registered effects in strict LIFO order with per-disposer isolation. */
  async disposeEffects(timeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS): Promise<DisposeReport> {
    this.closed = true;
    const errors: Array<{ index: number; error: unknown }> = [];
    let disposedCount = 0;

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

    this.quiesceHandlers.length = 0;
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
  const disposerPromise = Promise.resolve().then(() => disposer());
  // Prevent unhandled rejection if a runaway disposer settles with an error after timing out.
  disposerPromise.catch(() => {});
  try {
    await Promise.race([
      disposerPromise,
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
