import { type Permission, type PluginLifecycleState, PluginManifestSchema } from "@agentx/protocol";
import { PluginDependencyError, PluginLifecycleError } from "./errors.ts";
import type { EventBus } from "./events.ts";
import { type PluginScope, runBounded } from "./scope.ts";
import { resolveStartOrder, type ServiceRegistry } from "./services.ts";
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
  unwindingScope?: PluginScope;
  /** Generation and dependency guard for cascade-initiated stops, re-verified at execution time. */
  readonly cascadeGuard?: CascadeStopGuard;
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
  /** Shared in-flight fault promise so concurrent faults coalesce and stop/shutdown can tighten its deadline. */
  activeFault?: Promise<void>;
  /** The opQueue tail immediately after activeFault was enqueued. */
  activeFaultTail?: Promise<void>;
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
