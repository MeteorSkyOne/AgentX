import { type Permission, type PluginLifecycleState, PluginManifestSchema } from "@agentx/protocol";
import { PluginDependencyError, PluginLifecycleError } from "./errors.ts";
import type { EventBus } from "./events.ts";
import { DeadlineTracker, type PluginScope, runBounded } from "./scope.ts";
import type { ServiceRegistry } from "./services.ts";
import type { Logger, PluginDefinition, PluginSnapshot, StopPluginOptions } from "./types.ts";

export interface CascadeTarget {
  readonly pluginId: string;
  readonly expectedScope: PluginScope;
}

export interface CascadeStopGuard {
  readonly expectedScope: PluginScope;
  readonly rootPluginId: string;
}

export interface ActiveStopEntry {
  /** Shared promise of this stop operation in opQueue. */
  promise: Promise<void>;
  /** The opQueue tail immediately after this stop was enqueued. */
  queueTail: Promise<void>;
  /** Effective strength of this contiguous stop group. */
  strength: { cascade: boolean; force: boolean };
  /** Mutable options passed into this stop's doStopPlugin execution. */
  readonly options: StopPluginOptions;
  /** Lifecycle phase of this specific stop operation. */
  phase: "queued" | "checking" | "cascading" | "accepted" | "done";
  /** The PluginScope being torn down once phase === "accepted". */
  acceptedScope?: PluginScope;
  /** Tighter deadline queued for this stop entry before it commits to teardown. */
  pendingDeadlineAt?: number;
  /** Propagates tighter deadlines to the dependent currently being cascaded by this stop entry. */
  onCascadeDeadlineTighten?: (deadlineAt: number) => void;
  /** Preceding stop in the same contiguous stop group (never crosses start/reload). */
  predecessor?: ActiveStopEntry;
  /** In-flight fault or canceled-start scope this stop group is waiting to finish unwinding. */
  unwindingScope?: Pick<PluginScope, "tightenShutdownDeadline">;
  /** Generation and dependency guard for cascade-initiated stops, re-verified at execution time. */
  readonly cascadeGuard?: CascadeStopGuard;
}

/** Binds a queued/running fault operation to its originating scope and defers deadline tightening across reloads. */
export class FaultOperation {
  private pendingDeadlineAt?: number;
  private acceptedScope?: PluginScope;

  constructor(
    readonly promise: Promise<void>,
    readonly queueTail: Promise<void>,
  ) {}

  tightenShutdownDeadline(deadlineAt?: number): void {
    this.pendingDeadlineAt = resolveMinDeadline(this.pendingDeadlineAt, deadlineAt);
    this.acceptedScope?.tightenShutdownDeadline(deadlineAt);
  }

  accept(scope: PluginScope): void {
    this.acceptedScope = scope;
    scope.tightenShutdownDeadline(this.pendingDeadlineAt);
  }
}

export interface RegisteredPlugin {
  definition: PluginDefinition<unknown>;
  scope: PluginScope;
  permissions: ReadonlySet<Permission>;
  /** Serializes start / stop / reload / fault operations for this plugin to eliminate races. */
  opQueue: Promise<void>;
  /** The opQueue tail of the operation currently executing, if any. */
  runningOpTail?: Promise<void>;
  /** Most recently enqueued stop entry (coalescable only while queueTail === opQueue). */
  tailStop?: ActiveStopEntry;
  /** Stop entry currently executing inside doStopPlugin (including reloadPlugin's internal stop). */
  currentStop?: ActiveStopEntry;
  /** Fault operation bound to the current scope; cleared whenever a new scope is published. */
  activeFault?: FaultOperation;
  /** Monotonic per-plugin operation sequence number for matching queued stops to earlier starts. */
  opSeq: number;
  /** Most recent reloadPlugin() opSeq so pre-queued reloads unblock gen-1 active notifications. */
  latestReloadSeq?: number;
  /** Latest startPlugin() or reloadPlugin() opSeq still ahead of activation or settlement. */
  pendingActivationSeq?: number;
  /** Non-guarded stops currently queued in opQueue, ordered by opSeq. */
  queuedStops: Array<{ opSeq: number; entry: ActiveStopEntry }>;
  /** Head cursor for O(1) amortized FIFO consumption of queuedStops. */
  queuedStopsHead: number;
  /** Set when stopPlugin() is requested while setup() is still running. */
  stopRequestedDuringStart: boolean;
  /** Independent deadline for in-flight `active` state_changed notification; never pollutes scope.shutdownDeadline. */
  activeNotificationDeadline?: DeadlineTracker;
}

export const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (msg, meta) => console.warn(msg, meta ?? ""),
  error: (msg, meta) => console.error(msg, meta ?? ""),
};

export const DEFAULT_STATE_EVENT_TIMEOUT_MS = 1_000;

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

function collectCascadeProvidedServices(
  pluginId: string,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): Set<string> {
  const provided = new Set(services.list().filter((name) => services.ownerOf(name) === pluginId));
  const record = plugins.get(pluginId);
  if (record) {
    for (const svc of record.definition.manifest.provides) {
      const owner = services.ownerOf(svc);
      if (!owner || owner === pluginId) provided.add(svc);
    }
  }
  return provided;
}

/**
 * Recursively collects required dependents to stop during cascade or fault teardown in post-order
 * (deepest leaves first). Traverses through draining/stopped/failed intermediate providers whose
 * declared services are unowned, while protecting services owned by another active provider.
 */
export function findCascadeDependents(
  pluginId: string,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): CascadeTarget[] {
  const visited = new Set<string>([pluginId]);
  const targets: CascadeTarget[] = [];

  const visit = (providerId: string): void => {
    const provided = collectCascadeProvidedServices(providerId, plugins, services);
    if (provided.size === 0) return;

    for (const [otherId, other] of plugins.entries()) {
      if (visited.has(otherId)) continue;
      const otherState = other.scope.getState();
      if (otherState === "registered") continue;
      if (!other.definition.manifest.inject.required.some((req) => provided.has(req))) {
        continue;
      }
      visited.add(otherId);
      visit(otherId);
      if (otherState === "active" || otherState === "starting" || otherState === "draining") {
        targets.push({ pluginId: otherId, expectedScope: other.scope });
      }
    }
  };

  visit(pluginId);
  return targets;
}

export function isCascadeGuardValid(
  record: RegisteredPlugin,
  guard: CascadeStopGuard,
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): boolean {
  if (record.scope !== guard.expectedScope) return false;
  const currentTargets = findCascadeDependents(guard.rootPluginId, plugins, services);
  return currentTargets.some(
    (t) => t.pluginId === record.definition.manifest.id && t.expectedScope === guard.expectedScope,
  );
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
    owner.currentStop?.phase === "accepted" ||
    owner.currentStop?.phase === "cascading"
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

export async function transitionPluginState(
  record: RegisteredPlugin,
  state: PluginLifecycleState,
  events: EventBus,
  logger: Logger,
  error?: string,
  activeOpSeq?: number,
): Promise<void> {
  record.scope.setState(state, error);
  let activeDeadline: DeadlineTracker | undefined;
  if (state === "active") {
    if (record.pendingActivationSeq === activeOpSeq) record.pendingActivationSeq = undefined;
    const pendingReload = (record.latestReloadSeq ?? 0) > (activeOpSeq ?? 0);
    activeDeadline = new DeadlineTracker(pendingReload ? Date.now() : undefined);
    record.activeNotificationDeadline = activeDeadline;
  }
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
      activeDeadline ?? record.scope.shutdownDeadline,
      `Plugin state_changed (${state}) event`,
    );
  } catch (err) {
    logger.warn(`Plugin state_changed (${state}) listeners timed out`, {
      pluginId: record.definition.manifest.id,
      state,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (activeDeadline && record.activeNotificationDeadline === activeDeadline) {
      record.activeNotificationDeadline = undefined;
    }
  }
}

export function applyReloadReplacement<TConfig>(
  pluginId: string,
  record: RegisteredPlugin,
  replacement: PluginDefinition<TConfig>,
): void {
  const manifest = PluginManifestSchema.parse(replacement.manifest);
  if (manifest.id !== pluginId) {
    throw new PluginLifecycleError(
      pluginId,
      `Replacement manifest id "${manifest.id}" does not match "${pluginId}"`,
    );
  }
  record.definition = {
    manifest,
    setup: replacement.setup as PluginDefinition<unknown>["setup"],
  };
  record.permissions = new Set(manifest.permissions);
}

export function resolveShutdownOrder(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): string[] {
  const providerByService = new Map<string, string>();
  const isLiveState = (state: PluginLifecycleState) =>
    state === "active" || state === "starting" || state === "draining";

  // 1. Prefer actual live service owners from ServiceRegistry.
  for (const svcName of services.list()) {
    const owner = services.ownerOf(svcName);
    if (owner && plugins.has(owner)) {
      providerByService.set(svcName, owner);
    }
  }
  // 2. Fill remaining services from live/active manifests, then any manifest.
  for (const r of plugins.values()) {
    if (!isLiveState(r.scope.getState())) continue;
    for (const svc of r.definition.manifest.provides) {
      if (!providerByService.has(svc)) providerByService.set(svc, r.definition.manifest.id);
    }
  }
  for (const r of plugins.values()) {
    for (const svc of r.definition.manifest.provides) {
      if (!providerByService.has(svc)) providerByService.set(svc, r.definition.manifest.id);
    }
  }

  // Build provider -> dependents map; ignore missing/unowned dependencies so broken disabled
  // plugins never disrupt shutdown ordering of live providers & consumers.
  const dependents = new Map<string, string[]>();
  for (const id of plugins.keys()) dependents.set(id, []);
  for (const r of plugins.values()) {
    const consumerId = r.definition.manifest.id;
    for (const req of r.definition.manifest.inject.required) {
      const providerId = providerByService.get(req);
      if (providerId && providerId !== consumerId) {
        dependents.get(providerId)?.push(consumerId);
      }
    }
  }

  const ordered: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): void => {
    if (state.has(id)) return;
    state.set(id, "visiting");
    for (const depId of dependents.get(id) ?? []) {
      visit(depId);
    }
    state.set(id, "done");
    ordered.push(id);
  };

  for (const id of Array.from(plugins.keys()).reverse()) {
    visit(id);
  }
  return ordered;
}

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
  unwindingScope?: Pick<PluginScope, "tightenShutdownDeadline">,
  cascadeGuard?: CascadeStopGuard,
): ActiveStopEntry {
  return {
    promise: Promise.resolve(),
    queueTail: Promise.resolve(),
    strength,
    options,
    phase: "queued",
    predecessor,
    unwindingScope,
    cascadeGuard,
  };
}

export async function settleCanceledOrFailedSetup(
  record: RegisteredPlugin,
  scope: PluginScope,
  err: unknown,
  logger: Logger,
  transitionState: (
    rec: RegisteredPlugin,
    state: PluginLifecycleState,
    error?: string,
  ) => Promise<void>,
): Promise<void> {
  if (record.stopRequestedDuringStart && scope.isClosed) {
    await scope.disposeEffects();
    await transitionState(record, "stopped");
    return;
  }
  const pluginId = record.definition.manifest.id;
  const message = err instanceof Error ? err.message : String(err);
  logger.error(`Plugin "${pluginId}" failed during setup; rolling back partial effects`, {
    pluginId,
    error: message,
  });
  await scope.disposeEffects();
  await transitionState(record, "failed", message);
  throw err;
}
