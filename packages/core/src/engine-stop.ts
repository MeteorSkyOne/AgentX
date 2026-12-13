import type { PluginLifecycleState } from "@agentx/protocol";
import {
  type ActiveStopEntry,
  type CascadeStopGuard,
  type CascadeTarget,
  type FaultOperation,
  findActiveDependents,
  findCascadeDependents,
  isCascadeGuardValid,
  type RegisteredPlugin,
  resolveDeadlineAt,
  resolveMinDeadline,
} from "./engine-helpers.ts";
import { pruneQueuedStops } from "./engine-queue.ts";
import { PluginLifecycleError } from "./errors.ts";
import type { PluginScope } from "./scope.ts";
import type { ServiceRegistry } from "./services.ts";
import type { Logger, StopPluginOptions } from "./types.ts";

export class ScopeRetirementTracker {
  private readonly waiters = new WeakMap<PluginScope, Set<() => void>>();

  notifyRetired(scope: PluginScope): void {
    const listeners = this.waiters.get(scope);
    if (!listeners) return;
    this.waiters.delete(scope);
    for (const resolve of listeners) resolve();
  }

  raceWithRetirement(
    scope: PluginScope,
    stop: { promise: Promise<void>; entry?: ActiveStopEntry },
  ): { promise: Promise<void>; entry?: ActiveStopEntry } {
    const retired = Promise.withResolvers<void>();
    let listeners = this.waiters.get(scope);
    if (!listeners) {
      listeners = new Set();
      this.waiters.set(scope, listeners);
    }
    listeners.add(retired.resolve);
    stop.promise.catch(() => undefined);
    return {
      ...stop,
      promise: Promise.race([stop.promise, retired.promise]).finally(() => {
        this.waiters.get(scope)?.delete(retired.resolve);
      }),
    };
  }
}

export function getCoalescableTailStop(record: RegisteredPlugin): ActiveStopEntry | undefined {
  if (
    record.tailStop &&
    record.tailStop.queueTail === record.opQueue &&
    record.tailStop.phase !== "done" &&
    !record.tailStop.cascadeGuard
  ) {
    return record.tailStop;
  }
  return undefined;
}

export function finishStopEntry(record: RegisteredPlugin, entry: ActiveStopEntry): void {
  if (entry.phase === "done") return;
  entry.phase = "done";
  entry.acceptedScope = undefined;
  entry.unwindingScope = undefined;
  entry.onCascadeDeadlineTighten = undefined;
  entry.predecessor = undefined;
  pruneQueuedStops(record);
  if (record.currentStop === entry) {
    record.currentStop = undefined;
  }
  if (record.tailStop === entry) {
    record.tailStop = undefined;
  }
}

export function applyDeadlineToStopEntry(entry: ActiveStopEntry, deadlineAt?: number): void {
  if (deadlineAt === undefined || entry.phase === "done") return;
  entry.unwindingScope?.tightenShutdownDeadline(deadlineAt);
  if (entry.phase === "accepted") {
    entry.acceptedScope?.tightenShutdownDeadline(deadlineAt);
  } else if (entry.pendingDeadlineAt === undefined || deadlineAt < entry.pendingDeadlineAt) {
    entry.pendingDeadlineAt = deadlineAt;
    entry.onCascadeDeadlineTighten?.(deadlineAt);
  }
  if (entry.predecessor) {
    if (entry.predecessor.phase === "done") {
      entry.predecessor = undefined;
    } else {
      applyDeadlineToStopEntry(entry.predecessor, deadlineAt);
    }
  }
}

export function acceptStopAndTighten(
  record: RegisteredPlugin,
  entry: ActiveStopEntry,
  deadlineAt?: number,
): number | undefined {
  entry.onCascadeDeadlineTighten = undefined;
  entry.phase = "accepted";
  entry.acceptedScope = record.scope;
  record.scope.tightenShutdownDeadline(deadlineAt);
  record.scope.tightenShutdownDeadline(entry.pendingDeadlineAt);
  return record.scope.shutdownDeadline.current ?? deadlineAt;
}

export function applyOrQueueStopDeadline(record: RegisteredPlugin, deadlineAt?: number): void {
  if (deadlineAt === undefined) return;
  if (record.stopRequestedDuringStart) {
    record.scope.tightenShutdownDeadline(deadlineAt);
  }
  if (record.activeFault) {
    record.activeFault.tightenShutdownDeadline(deadlineAt);
  }
  if (record.currentStop) {
    applyDeadlineToStopEntry(record.currentStop, deadlineAt);
  } else {
    const tailStop = getCoalescableTailStop(record);
    if (tailStop) applyDeadlineToStopEntry(tailStop, deadlineAt);
  }
}

export function bindInFlightUnwindingScope(
  record: RegisteredPlugin,
  options: StopPluginOptions,
  deadlineAt: number | undefined,
  cascadeGuard?: CascadeStopGuard,
): Pick<PluginScope, "tightenShutdownDeadline"> | undefined {
  const canTouchRunningScope = !cascadeGuard || record.scope === cascadeGuard.expectedScope;
  if (!canTouchRunningScope) return undefined;

  record.activeNotificationDeadline?.tighten(Date.now());

  let unwindingScope: Pick<PluginScope, "tightenShutdownDeadline"> | undefined;
  if (
    record.activeFault &&
    (Boolean(cascadeGuard) || record.activeFault.queueTail === record.opQueue)
  ) {
    record.activeFault.tightenShutdownDeadline(deadlineAt);
    unwindingScope = record.activeFault;
  }
  if (
    record.currentStop?.phase === "accepted" &&
    record.currentStop.cascadeGuard !== undefined &&
    record.currentStop.acceptedScope === record.scope &&
    (Boolean(cascadeGuard) ||
      (record.runningOpTail !== undefined && record.runningOpTail === record.opQueue))
  ) {
    applyDeadlineToStopEntry(record.currentStop, deadlineAt);
    unwindingScope = record.currentStop.acceptedScope;
  }
  if (record.scope.getState() === "starting") {
    record.scope.tightenShutdownDeadline(deadlineAt);
    if (!record.stopRequestedDuringStart) {
      record.stopRequestedDuringStart = true;
      void record.scope.quiesce({ timeoutMs: options.quiesceTimeoutMs, deadlineAt });
    }
    unwindingScope = record.scope;
  }
  return unwindingScope;
}

export function preparePluginsForShutdown(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  options: StopPluginOptions,
  deadlineAt: number | undefined,
): void {
  for (const record of plugins.values()) {
    record.activeNotificationDeadline?.tighten(Date.now());
    const state = record.scope.getState();
    if (state === "registered") {
      record.scope.tightenShutdownDeadline(deadlineAt);
    } else if (state === "starting") {
      record.stopRequestedDuringStart = true;
      record.scope.tightenShutdownDeadline(deadlineAt);
      void record.scope.quiesce({ timeoutMs: options.quiesceTimeoutMs, deadlineAt });
    } else if (
      deadlineAt !== undefined &&
      (record.activeFault ||
        record.stopRequestedDuringStart ||
        record.currentStop?.phase === "accepted" ||
        record.currentStop?.phase === "cascading")
    ) {
      applyOrQueueStopDeadline(record, deadlineAt);
    }
  }
}

export function upgradePendingForceCascade(
  entry: ActiveStopEntry,
  options: StopPluginOptions,
): void {
  if (options.cascade && entry.strength.force && entry.phase === "queued") {
    entry.options.cascade = true;
    entry.strength.cascade = true;
  }
}

export type StopCascadeDependentFn = (
  depId: string,
  options: StopPluginOptions,
  guard: CascadeStopGuard,
) => { promise: Promise<void>; entry?: ActiveStopEntry };

export async function cascadeStopDependents(
  rootPluginId: string,
  entry: ActiveStopEntry,
  targets: readonly CascadeTarget[],
  options: StopPluginOptions,
  requestedDeadlineAt: number | undefined,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  stopDependent: StopCascadeDependentFn,
): Promise<void> {
  entry.phase = "cascading";
  try {
    for (const target of targets) {
      const depRec = plugins.get(target.pluginId);
      if (!depRec || depRec.scope !== target.expectedScope) continue;
      const started = stopDependent(
        target.pluginId,
        {
          ...options,
          deadlineAt: resolveMinDeadline(requestedDeadlineAt, entry.pendingDeadlineAt),
        },
        { expectedScope: target.expectedScope, rootPluginId },
      );
      entry.onCascadeDeadlineTighten = (tighterDeadlineAt) => {
        if (started.entry) {
          applyDeadlineToStopEntry(started.entry, tighterDeadlineAt);
        } else if (depRec.scope === target.expectedScope) {
          applyOrQueueStopDeadline(depRec, tighterDeadlineAt);
        }
      };
      await started.promise;
    }
  } catch (err) {
    entry.pendingDeadlineAt = undefined;
    throw err;
  } finally {
    entry.onCascadeDeadlineTighten = undefined;
  }
}

export async function cascadeFaultDependents(
  pluginId: string,
  scope: PluginScope,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
  logger: Logger,
  stopDependent: StopCascadeDependentFn,
): Promise<void> {
  const cascadeTargets = findCascadeDependents(pluginId, plugins, services);
  for (const target of cascadeTargets) {
    const depRec = plugins.get(target.pluginId);
    if (!depRec || depRec.scope !== target.expectedScope) continue;
    let activeChildEntry: ActiveStopEntry | undefined;
    const unsub = scope.shutdownDeadline.subscribe(() => {
      if (activeChildEntry) {
        applyDeadlineToStopEntry(activeChildEntry, scope.shutdownDeadline.current);
      } else if (depRec.scope === target.expectedScope) {
        applyOrQueueStopDeadline(depRec, scope.shutdownDeadline.current);
      }
    });
    try {
      const depDeadlineAt = scope.shutdownDeadline.current ?? Date.now() + 2_000;
      const started = stopDependent(
        target.pluginId,
        {
          cascade: true,
          force: true,
          drainTimeoutMs: 250,
          disposeTimeoutMs: 2_000,
          deadlineAt: depDeadlineAt,
        },
        { expectedScope: target.expectedScope, rootPluginId: pluginId },
      );
      activeChildEntry = started.entry;
      await started.promise;
    } catch (depErr) {
      logger.warn(
        `Failed to cascade-stop dependent "${target.pluginId}" after "${pluginId}" fault`,
        {
          pluginId,
          dependentId: target.pluginId,
          error: depErr instanceof Error ? depErr.message : String(depErr),
        },
      );
    } finally {
      unsub();
    }
  }
}

export interface ExecutePluginStopDeps {
  plugins: ReadonlyMap<string, RegisteredPlugin>;
  services: ServiceRegistry;
  logger: Logger;
  stopDependent: StopCascadeDependentFn;
  transitionState: (
    record: RegisteredPlugin,
    state: PluginLifecycleState,
    error?: string,
  ) => Promise<void>;
}

export async function executePluginFault(
  record: RegisteredPlugin,
  scope: PluginScope,
  error: string,
  deps: ExecutePluginStopDeps,
  fault?: FaultOperation,
): Promise<void> {
  if (record.scope !== scope || scope.getState() !== "active") return;
  const pluginId = record.definition.manifest.id;
  deps.logger.error(`Plugin "${pluginId}" reported a runtime fault; unwinding capabilities`, {
    pluginId,
    error,
  });
  (fault ?? record.activeFault)?.accept(scope);
  scope.setState("draining", error);
  await scope.quiesce({ timeoutMs: 250 });
  await cascadeFaultDependents(
    pluginId,
    scope,
    deps.plugins,
    deps.services,
    deps.logger,
    deps.stopDependent,
  );
  await scope.disposeEffects({ timeoutMs: 2_000 });
  await deps.transitionState(record, "failed", error);
}

export async function executePluginStop(
  record: RegisteredPlugin,
  entry: ActiveStopEntry,
  deps: ExecutePluginStopDeps,
  activeShutdownDeadlineAt?: number,
): Promise<void> {
  entry.pendingDeadlineAt = resolveMinDeadline(entry.pendingDeadlineAt, activeShutdownDeadlineAt);
  try {
    if (
      entry.cascadeGuard &&
      !isCascadeGuardValid(record, entry.cascadeGuard, deps.plugins, deps.services)
    ) {
      return;
    }

    record.currentStop = entry;
    entry.unwindingScope = undefined;
    entry.phase = "checking";
    pruneQueuedStops(record);

    const options = entry.options;
    const pluginId = record.definition.manifest.id;
    const state = record.scope.getState();
    const requestedDeadlineAt = resolveMinDeadline(
      resolveDeadlineAt(options),
      entry.pendingDeadlineAt,
    );
    if (state === "stopped" || state === "registered") {
      if (options.cascade) {
        const orphaned = findCascadeDependents(pluginId, deps.plugins, deps.services);
        if (orphaned.length > 0) {
          await cascadeStopDependents(
            pluginId,
            entry,
            orphaned,
            options,
            requestedDeadlineAt,
            deps.plugins,
            deps.stopDependent,
          );
        }
      }
      return;
    }

    const activeDependents = findActiveDependents(pluginId, deps.plugins, deps.services);
    if (activeDependents.length > 0 && !options.cascade && !options.force) {
      throw new PluginLifecycleError(
        pluginId,
        `Cannot stop plugin "${pluginId}" while active dependents require its services: ${activeDependents.join(", ")}`,
      );
    }

    if (options.cascade) {
      const cascadeTargets = findCascadeDependents(pluginId, deps.plugins, deps.services);
      if (cascadeTargets.length > 0) {
        await cascadeStopDependents(
          pluginId,
          entry,
          cascadeTargets,
          options,
          requestedDeadlineAt,
          deps.plugins,
          deps.stopDependent,
        );
      }
    } else if (activeDependents.length > 0) {
      deps.logger.warn(`Force-stopping plugin "${pluginId}" despite active dependents`, {
        pluginId,
        dependents: activeDependents,
      });
    }

    // Stop request and dependent cascade succeeded: now commit deadline onto PluginScope.
    const deadlineAt = acceptStopAndTighten(record, entry, requestedDeadlineAt);

    // Three-phase shutdown: Quiesce (reject new work) -> Drain (finish in-flight) -> Dispose (LIFO).
    await deps.transitionState(record, "draining");
    await record.scope.quiesce({ timeoutMs: options.quiesceTimeoutMs, deadlineAt });
    await record.scope.drain({
      force: options.force ?? false,
      timeoutMs: options.drainTimeoutMs,
      deadlineAt,
    });

    const report = await record.scope.disposeEffects({
      timeoutMs: options.disposeTimeoutMs,
      deadlineAt,
    });
    if (report.errors.length > 0) {
      deps.logger.warn(
        `Plugin "${pluginId}" stopped with ${report.errors.length} cleanup error(s)`,
        { pluginId },
      );
    }
    await deps.transitionState(record, "stopped");
  } finally {
    finishStopEntry(record, entry);
  }
}
