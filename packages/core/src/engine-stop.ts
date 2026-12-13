import type { PluginLifecycleState } from "@agentx/protocol";
import {
  type ActiveStopEntry,
  findActiveDependents,
  findCascadeDependents,
  type RegisteredPlugin,
} from "./engine-helpers.ts";
import { PluginLifecycleError } from "./errors.ts";
import type { PluginScope } from "./scope.ts";
import type { ServiceRegistry } from "./services.ts";
import type { Logger, StopPluginOptions } from "./types.ts";

export function resolveDeadlineAt(options: StopPluginOptions): number | undefined {
  if (options.deadlineAt !== undefined) return options.deadlineAt;
  if (options.totalTimeoutMs !== undefined && options.totalTimeoutMs > 0) {
    return Date.now() + options.totalTimeoutMs;
  }
  return undefined;
}

export function resolveMinDeadline(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function isStopStronger(
  incoming: StopPluginOptions,
  existing?: { cascade: boolean; force: boolean },
): boolean {
  if (!existing) return false;
  return (
    (Boolean(incoming.cascade) && !existing.cascade) || (Boolean(incoming.force) && !existing.force)
  );
}

export function createStopEntry(
  options: StopPluginOptions,
  strength: { cascade: boolean; force: boolean },
  predecessor?: ActiveStopEntry,
): ActiveStopEntry {
  return {
    promise: Promise.resolve(),
    queueTail: Promise.resolve(),
    strength,
    options,
    phase: "queued",
    predecessor,
  };
}

export function getCoalescableTailStop(record: RegisteredPlugin): ActiveStopEntry | undefined {
  if (
    record.tailStop &&
    record.tailStop.queueTail === record.opQueue &&
    record.tailStop.phase !== "done"
  ) {
    return record.tailStop;
  }
  return undefined;
}

export function finishStopEntry(record: RegisteredPlugin, entry: ActiveStopEntry): void {
  entry.phase = "done";
  entry.acceptedScope = undefined;
  entry.onCascadeDeadlineTighten = undefined;
  entry.predecessor = undefined;
  if (record.currentStop === entry) {
    record.currentStop = undefined;
  }
  if (record.tailStop === entry) {
    record.tailStop = undefined;
  }
}

export function applyDeadlineToStopEntry(entry: ActiveStopEntry, deadlineAt?: number): void {
  if (deadlineAt === undefined || entry.phase === "done") return;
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
  if (record.activeFault || record.stopRequestedDuringStart) {
    record.scope.tightenShutdownDeadline(deadlineAt);
  }
  if (record.currentStop) {
    applyDeadlineToStopEntry(record.currentStop, deadlineAt);
  } else {
    const tailStop = getCoalescableTailStop(record);
    if (tailStop) applyDeadlineToStopEntry(tailStop, deadlineAt);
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

export async function cascadeStopDependents(
  entry: ActiveStopEntry,
  activeDependents: readonly string[],
  options: StopPluginOptions,
  requestedDeadlineAt: number | undefined,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  stopPlugin: (depId: string, options: StopPluginOptions) => Promise<void>,
): Promise<void> {
  entry.phase = "cascading";
  try {
    for (const depId of activeDependents) {
      entry.onCascadeDeadlineTighten = (tighterDeadlineAt) => {
        const depRec = plugins.get(depId);
        if (depRec) applyOrQueueStopDeadline(depRec, tighterDeadlineAt);
      };
      await stopPlugin(depId, {
        ...options,
        deadlineAt: resolveMinDeadline(requestedDeadlineAt, entry.pendingDeadlineAt),
      });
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
  stopPlugin: (depId: string, options: StopPluginOptions) => Promise<void>,
): Promise<void> {
  const provided = new Set(services.list().filter((name) => services.ownerOf(name) === pluginId));
  const activeDependents: string[] = [];
  if (provided.size > 0) {
    for (const [otherId, other] of plugins.entries()) {
      if (otherId === pluginId) continue;
      if (!other.definition.manifest.inject.required.some((req) => provided.has(req))) continue;
      const otherState = other.scope.getState();
      if (
        otherState === "active" ||
        otherState === "starting" ||
        otherState === "draining" ||
        findCascadeDependents(otherId, plugins, services).length > 0
      ) {
        activeDependents.push(otherId);
      }
    }
  }
  for (const depId of activeDependents) {
    const unsub = scope.shutdownDeadline.subscribe(() => {
      const depRec = plugins.get(depId);
      if (depRec) applyOrQueueStopDeadline(depRec, scope.shutdownDeadline.current);
    });
    try {
      const depDeadlineAt = scope.shutdownDeadline.current ?? Date.now() + 2_000;
      await stopPlugin(depId, {
        cascade: true,
        force: true,
        drainTimeoutMs: 250,
        disposeTimeoutMs: 2_000,
        deadlineAt: depDeadlineAt,
      });
    } catch (depErr) {
      logger.warn(`Failed to cascade-stop dependent "${depId}" after "${pluginId}" fault`, {
        pluginId,
        dependentId: depId,
        error: depErr instanceof Error ? depErr.message : String(depErr),
      });
    } finally {
      unsub();
    }
  }
}

export interface ExecutePluginStopDeps {
  plugins: ReadonlyMap<string, RegisteredPlugin>;
  services: ServiceRegistry;
  logger: Logger;
  stopPlugin: (depId: string, options: StopPluginOptions) => Promise<void>;
  transitionState: (
    record: RegisteredPlugin,
    state: PluginLifecycleState,
    error?: string,
  ) => Promise<void>;
}

export async function executePluginStop(
  record: RegisteredPlugin,
  entry: ActiveStopEntry,
  deps: ExecutePluginStopDeps,
): Promise<void> {
  record.currentStop = entry;
  entry.phase = "checking";
  try {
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
            entry,
            orphaned,
            options,
            requestedDeadlineAt,
            deps.plugins,
            deps.stopPlugin,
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

    if (activeDependents.length > 0) {
      if (options.cascade) {
        await cascadeStopDependents(
          entry,
          activeDependents,
          options,
          requestedDeadlineAt,
          deps.plugins,
          deps.stopPlugin,
        );
      } else {
        deps.logger.warn(`Force-stopping plugin "${pluginId}" despite active dependents`, {
          pluginId,
          dependents: activeDependents,
        });
      }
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
