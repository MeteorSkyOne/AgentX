import type { Permission, PluginLifecycleState } from "@agentx/protocol";
import { PluginDependencyError } from "./errors.ts";
import type { EventBus } from "./events.ts";
import { type PluginScope, runBounded } from "./scope.ts";
import { resolveStartOrder, type ServiceRegistry } from "./services.ts";
import type { Logger, PluginDefinition, PluginSnapshot, StopPluginOptions } from "./types.ts";

export interface RegisteredPlugin {
  definition: PluginDefinition<unknown>;
  scope: PluginScope;
  permissions: ReadonlySet<Permission>;
  /** Serializes start / stop / reload / fault operations for this plugin to eliminate races. */
  opQueue: Promise<void>;
  /** Shared in-flight stop promise so concurrent stopPlugin() calls coalesce cleanly. */
  activeStop?: Promise<void>;
  /** Semantic strength of activeStop so stronger cascade/force stops are not silently downgraded. */
  activeStopOptions?: { cascade: boolean; force: boolean };
  /** Mutable options of the currently queued stop so a concurrent cascade can upgrade an unstarted force stop. */
  activeStopMutableOptions?: StopPluginOptions;
  /** Shared in-flight fault promise so concurrent faults coalesce and stop/shutdown can tighten its deadline. */
  activeFault?: Promise<void>;
  /** True once an active stop request has passed dependency checks (and cascade) and entered teardown. */
  stopAccepted: boolean;
  /** True while cascading dependent stops so new dependents cannot activate before scope deadline commits. */
  stopCascading: boolean;
  /** Earlier deadline queued while activeStop is awaiting dependency checks or dependent cascade. */
  pendingStopDeadlineAt?: number;
  /** Propagates tighter stop deadlines to the currently cascading dependent without mutating own scope. */
  onCascadeDeadlineTighten?: (deadlineAt: number) => void;
  /** Set when stopPlugin() is requested while setup() is still running. */
  stopRequestedDuringStart: boolean;
}

export const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (msg, meta) => console.warn(msg, meta ?? ""),
  error: (msg, meta) => console.error(msg, meta ?? ""),
};

export const DEFAULT_STATE_EVENT_TIMEOUT_MS = 1_000;

export function resolveDeadlineAt(options: StopPluginOptions): number | undefined {
  if (options.deadlineAt !== undefined) return options.deadlineAt;
  if (options.totalTimeoutMs !== undefined && options.totalTimeoutMs > 0) {
    return Date.now() + options.totalTimeoutMs;
  }
  return undefined;
}

export function buildPluginSnapshot(record: RegisteredPlugin): PluginSnapshot {
  const m = record.definition.manifest;
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    state: record.scope.getState(),
    provides: [...m.provides],
    requiredServices: [...m.inject.required],
    optionalServices: [...m.inject.optional],
    permissions: [...m.permissions],
    error: record.scope.getLastError(),
  };
}

export function findActiveDependents(
  pluginId: string,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): string[] {
  const provided = new Set(services.list().filter((name) => services.ownerOf(name) === pluginId));
  if (provided.size === 0) return [];

  const dependents: string[] = [];
  for (const [otherId, other] of plugins.entries()) {
    const otherState = other.scope.getState();
    if (otherId === pluginId || (otherState !== "active" && otherState !== "starting")) continue;
    if (other.definition.manifest.inject.required.some((req) => provided.has(req))) {
      dependents.push(otherId);
    }
  }
  return dependents;
}

/**
 * Finds active/starting dependents of a provider's live OR manifest-declared services (when no other
 * active plugin owns the service), so a cascade stop still cleans up dependents orphaned by a force stop.
 */
export function findCascadeDependents(
  pluginId: string,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): string[] {
  const provided = new Set(services.list().filter((name) => services.ownerOf(name) === pluginId));
  const record = plugins.get(pluginId);
  if (record) {
    for (const svc of record.definition.manifest.provides) {
      const owner = services.ownerOf(svc);
      if (!owner || owner === pluginId) provided.add(svc);
    }
  }
  if (provided.size === 0) return [];

  const dependents: string[] = [];
  for (const [otherId, other] of plugins.entries()) {
    const otherState = other.scope.getState();
    if (otherId === pluginId || (otherState !== "active" && otherState !== "starting")) continue;
    if (other.definition.manifest.inject.required.some((req) => provided.has(req))) {
      dependents.push(otherId);
    }
  }
  return dependents;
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

export function resolveMinDeadline(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function resetStopState(record: RegisteredPlugin): void {
  record.stopAccepted = false;
  record.stopCascading = false;
  record.pendingStopDeadlineAt = undefined;
  record.onCascadeDeadlineTighten = undefined;
}

export function acceptStopAndTighten(
  record: RegisteredPlugin,
  deadlineAt?: number,
): number | undefined {
  record.stopCascading = false;
  record.onCascadeDeadlineTighten = undefined;
  record.stopAccepted = true;
  record.scope.tightenShutdownDeadline(deadlineAt);
  record.scope.tightenShutdownDeadline(record.pendingStopDeadlineAt);
  return record.scope.shutdownDeadline.current ?? deadlineAt;
}

export function applyOrQueueStopDeadline(record: RegisteredPlugin, deadlineAt?: number): void {
  if (record.stopAccepted || record.activeFault) {
    record.scope.tightenShutdownDeadline(deadlineAt);
  } else if (
    deadlineAt !== undefined &&
    (record.pendingStopDeadlineAt === undefined || deadlineAt < record.pendingStopDeadlineAt)
  ) {
    record.pendingStopDeadlineAt = deadlineAt;
    record.onCascadeDeadlineTighten?.(deadlineAt);
  }
}

export async function cascadeStopDependents(
  record: RegisteredPlugin,
  activeDependents: readonly string[],
  options: StopPluginOptions,
  requestedDeadlineAt: number | undefined,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  stopPlugin: (depId: string, options: StopPluginOptions) => Promise<void>,
): Promise<void> {
  record.stopCascading = true;
  try {
    for (const depId of activeDependents) {
      record.onCascadeDeadlineTighten = (tighterDeadlineAt) => {
        const depRec = plugins.get(depId);
        if (depRec) applyOrQueueStopDeadline(depRec, tighterDeadlineAt);
      };
      await stopPlugin(depId, {
        ...options,
        deadlineAt: resolveMinDeadline(requestedDeadlineAt, record.pendingStopDeadlineAt),
      });
    }
  } catch (err) {
    record.pendingStopDeadlineAt = undefined;
    throw err;
  } finally {
    record.stopCascading = false;
    record.onCascadeDeadlineTighten = undefined;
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
      if (depRec?.stopAccepted || depRec?.activeFault) {
        depRec.scope.tightenShutdownDeadline(scope.shutdownDeadline.current);
      } else if (depRec?.stopCascading) {
        applyOrQueueStopDeadline(depRec, scope.shutdownDeadline.current);
      }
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

export function isRequiredServiceAvailable(
  serviceName: string,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
  visited: Set<string> = new Set(),
): boolean {
  if (!services.has(serviceName)) return false;
  const ownerId = services.ownerOf(serviceName);
  if (!ownerId) return false;
  if (ownerId === "__host__") return true;
  const owner = plugins.get(ownerId);
  if (!owner) return false;
  if (
    owner.scope.getState() !== "active" ||
    owner.activeFault ||
    owner.stopAccepted ||
    owner.stopCascading
  ) {
    return false;
  }
  if (visited.has(ownerId)) return true;
  visited.add(ownerId);
  for (const req of owner.definition.manifest.inject.required) {
    if (!isRequiredServiceAvailable(req, plugins, services, visited)) {
      return false;
    }
  }
  return true;
}

export function assertRequiredServicesAvailable(
  record: RegisteredPlugin,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): void {
  const pluginId = record.definition.manifest.id;
  for (const req of record.definition.manifest.inject.required) {
    if (!isRequiredServiceAvailable(req, plugins, services)) {
      throw new PluginDependencyError(pluginId, req);
    }
  }
}

export function upgradePendingForceCascade(
  record: RegisteredPlugin,
  options: StopPluginOptions,
): void {
  if (
    options.cascade &&
    record.activeStopOptions?.force &&
    !record.stopAccepted &&
    record.activeStopMutableOptions
  ) {
    record.activeStopMutableOptions.cascade = true;
    record.activeStopOptions.cascade = true;
  }
}

export async function transitionPluginState(
  record: RegisteredPlugin,
  state: PluginLifecycleState,
  events: EventBus,
  logger: Logger,
  error?: string,
): Promise<void> {
  record.scope.setState(state, error);
  const baseTimeoutMs =
    state === "draining" || state === "stopped" || state === "failed"
      ? DEFAULT_STATE_EVENT_TIMEOUT_MS
      : 0;
  try {
    await runBounded(
      () =>
        events.emit("plugin.state_changed", {
          pluginId: record.definition.manifest.id,
          state,
          error,
        }),
      baseTimeoutMs,
      record.scope.shutdownDeadline,
      `Plugin state_changed (${state}) event`,
    );
  } catch (err) {
    logger.warn(`Plugin state_changed (${state}) listeners timed out`, {
      pluginId: record.definition.manifest.id,
      state,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function resolveShutdownOrder(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): string[] {
  const allManifests = Array.from(plugins.values()).map((r) => r.definition.manifest);
  const hostServices = new Set(
    services.list().filter((name) => services.ownerOf(name) === "__host__"),
  );
  try {
    return resolveStartOrder(allManifests, hostServices)
      .map((m) => m.id)
      .reverse();
  } catch {
    // Fallback if registry contains unresolved graphs during partial failure.
    return Array.from(plugins.keys()).reverse();
  }
}
