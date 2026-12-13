import type { PluginLifecycleState } from "@agentx/protocol";
import { PluginLifecycleError } from "./errors.ts";
import type { Disposer, DrainHandler, Logger, QuiesceHandler } from "./types.ts";

const DEFAULT_QUIESCE_TIMEOUT_MS = 2_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

export interface DisposeReport {
  disposedCount: number;
  errors: Array<{ index: number; error: unknown }>;
}

export interface PhaseTimeoutOptions {
  timeoutMs?: number;
  deadlineAt?: number;
}

/**
 * Shared mutable deadline for one plugin activation's shutdown/rollback lifecycle.
 * Allows concurrent stop/shutdown calls to tighten an already-running phase immediately.
 */
export class DeadlineTracker {
  private deadlineAt?: number;
  private readonly listeners = new Set<() => void>();

  constructor(deadlineAt?: number) {
    this.deadlineAt = deadlineAt;
  }

  get current(): number | undefined {
    return this.deadlineAt;
  }

  tighten(nextDeadlineAt?: number): void {
    if (nextDeadlineAt === undefined) return;
    if (this.deadlineAt === undefined || nextDeadlineAt < this.deadlineAt) {
      this.deadlineAt = nextDeadlineAt;
      for (const listener of Array.from(this.listeners)) {
        listener();
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Tracks one activation generation of a plugin: lifecycle state, quiesce/drain hooks,
 * and reversible effects. Once closed, no further effects may be attached to this scope.
 */
export class PluginScope {
  readonly pluginId: string;
  readonly shutdownDeadline = new DeadlineTracker();
  private activeDisposerDeadlineAt?: number;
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

  getEffectiveShutdownDeadlineAt(): number | undefined {
    return minDefined(this.shutdownDeadline.current, this.activeDisposerDeadlineAt);
  }

  onShutdownDeadlineChange(listener: () => void): () => void {
    return this.shutdownDeadline.subscribe(listener);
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

  tightenShutdownDeadline(deadlineAt?: number): void {
    this.shutdownDeadline.tighten(deadlineAt);
  }

  /** Phase 1: Immediately signal shutdown and run quiesce hooks within the remaining budget. */
  async quiesce(options: PhaseTimeoutOptions = {}): Promise<void> {
    this.shutdownDeadline.tighten(options.deadlineAt);
    this.closed = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(`Plugin "${this.pluginId}" is stopping`));
    }
    if (this.quiesceHandlers.length === 0) return;
    const handlers = [...this.quiesceHandlers];
    this.quiesceHandlers.length = 0;

    const baseTimeout = options.timeoutMs ?? DEFAULT_QUIESCE_TIMEOUT_MS;
    await Promise.all(
      handlers.map(async (handler) => {
        try {
          await runBounded(handler, baseTimeout, this.shutdownDeadline, "Quiesce handler");
        } catch (err) {
          this.logger.warn("Plugin quiesce handler failed", {
            pluginId: this.pluginId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  /** Phase 2: Wait for already-accepted work to finish (or cancel if force=true) within remaining budget. */
  async drain(
    options: { force?: boolean; timeoutMs?: number; deadlineAt?: number } = {},
  ): Promise<void> {
    this.shutdownDeadline.tighten(options.deadlineAt);
    if (this.drainHandlers.length === 0) return;
    const force = options.force ?? false;
    const baseTimeout = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const opDeadline = baseTimeout > 0 ? Date.now() + baseTimeout : undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const armAbort = () => {
      if (controller.signal.aborted) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const effective = minDefined(opDeadline, this.shutdownDeadline.current);
      if (effective === undefined) return;
      const remaining = effective - Date.now();
      if (remaining <= 0) {
        controller.abort(new Error("Drain timed out: shutdown deadline exceeded"));
        return;
      }
      timer = setTimeout(() => {
        controller.abort(new Error(`Drain timed out after ${remaining}ms`));
      }, remaining);
    };

    const unsub = this.shutdownDeadline.subscribe(armAbort);
    armAbort();

    try {
      const handlers = [...this.drainHandlers];
      this.drainHandlers.length = 0;
      await Promise.all(
        handlers.map(async (handler) => {
          try {
            await runBounded(
              () => handler({ force, signal: controller.signal }),
              baseTimeout,
              this.shutdownDeadline,
              "Drain handler",
            );
          } catch (err) {
            this.logger.warn("Plugin drain handler failed", {
              pluginId: this.pluginId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );
    } finally {
      unsub();
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Phase 3: Unwind all registered effects in strict LIFO order, recalculating remaining budget before each disposer. */
  async disposeEffects(
    timeoutOrOptions: number | PhaseTimeoutOptions = DEFAULT_DISPOSE_TIMEOUT_MS,
  ): Promise<DisposeReport> {
    this.closed = true;
    const baseTimeout =
      typeof timeoutOrOptions === "number"
        ? timeoutOrOptions
        : (timeoutOrOptions.timeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS);
    const deadlineAt =
      typeof timeoutOrOptions === "number" ? undefined : timeoutOrOptions.deadlineAt;
    this.shutdownDeadline.tighten(deadlineAt);

    const errors: Array<{ index: number; error: unknown }> = [];
    let disposedCount = 0;

    while (this.disposers.length > 0) {
      const index = this.disposers.length - 1;
      const disposer = this.disposers.pop();
      if (!disposer) continue;
      try {
        this.activeDisposerDeadlineAt = baseTimeout > 0 ? Date.now() + baseTimeout : undefined;
        await runBounded(disposer, baseTimeout, this.shutdownDeadline, "Effect disposer");
        disposedCount++;
      } catch (error) {
        errors.push({ index, error });
        this.logger.error("Plugin effect disposer failed during LIFO cleanup", {
          pluginId: this.pluginId,
          effectIndex: index,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.activeDisposerDeadlineAt = undefined;
      }
    }

    this.quiesceHandlers.length = 0;
    this.drainHandlers.length = 0;
    return { disposedCount, errors };
  }
}

function minDefined(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Runs a cleanup or lifecycle callback bounded by both a per-operation timeout and a shared
 * reactive DeadlineTracker. Synchronous callbacks always complete immediately; tightening the
 * tracker dynamically reschedules or immediately times out any in-flight async wait.
 */
export async function runBounded(
  fn: () => void | Promise<void>,
  baseTimeoutMs: number,
  deadline: DeadlineTracker | undefined,
  label: string,
): Promise<void> {
  const result = fn();
  if (!isPromiseLike(result)) return;

  const tracked = Promise.resolve(result);
  // Prevent unhandled rejection if a runaway async operation settles with an error after timing out.
  tracked.catch(() => {});

  const opDeadline = baseTimeoutMs > 0 ? Date.now() + baseTimeoutMs : undefined;
  const effectiveNow = minDefined(opDeadline, deadline?.current);

  if (effectiveNow !== undefined && effectiveNow - Date.now() <= 0) {
    // Allow already-resolved microtasks to complete while immediately timing out pending operations.
    await Promise.race([
      tracked,
      Promise.resolve().then(() => {
        throw new Error(`${label} timed out: shutdown deadline exceeded`);
      }),
    ]);
    return;
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsub: (() => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsub?.();
      unsub = undefined;
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const arm = () => {
      if (settled) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const effective = minDefined(opDeadline, deadline?.current);
      if (effective === undefined) return;
      const remaining = effective - Date.now();
      if (remaining <= 0) {
        finishReject(new Error(`${label} timed out: shutdown deadline exceeded`));
        return;
      }
      timer = setTimeout(() => {
        finishReject(new Error(`${label} timed out after ${remaining}ms`));
      }, remaining);
    };

    if (deadline) {
      unsub = deadline.subscribe(arm);
    }
    arm();

    tracked.then(finishResolve, finishReject);
  });
}
