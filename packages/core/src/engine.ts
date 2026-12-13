import { type Permission, type PluginLifecycleState, PluginManifestSchema } from "@agentx/protocol";
import { createPluginContext } from "./context.ts";
import { PluginDependencyError, PluginError, PluginLifecycleError } from "./errors.ts";
import { EventBus } from "./events.ts";
import { HookPipeline } from "./hooks.ts";
import { PluginScope, runBounded } from "./scope.ts";
import { resolveStartOrder, ServiceRegistry } from "./services.ts";
import type {
  ConfigReader,
  Disposer,
  Logger,
  PluginDefinition,
  PluginSnapshot,
  ServiceType,
  StopPluginOptions,
} from "./types.ts";

interface RegisteredPlugin {
  definition: PluginDefinition<unknown>;
  scope: PluginScope;
  permissions: ReadonlySet<Permission>;
  /** Serializes start / stop / reload operations for this plugin to eliminate races. */
  opQueue: Promise<void>;
  /** Shared in-flight stop promise so concurrent stopPlugin() calls coalesce cleanly. */
  activeStop?: Promise<void>;
  /** True once an active stop request has passed dependency checks (or mid-start cancel). */
  stopAccepted: boolean;
  /** Earlier deadline queued while activeStop is awaiting dependency checks. */
  pendingStopDeadlineAt?: number;
  /** Set when stopPlugin() is requested while setup() is still running. */
  stopRequestedDuringStart: boolean;
}

const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (msg, meta) => console.warn(msg, meta ?? ""),
  error: (msg, meta) => console.error(msg, meta ?? ""),
};

const DEFAULT_STATE_EVENT_TIMEOUT_MS = 1_000;

function resolveDeadlineAt(options: StopPluginOptions): number | undefined {
  if (options.deadlineAt !== undefined) return options.deadlineAt;
  if (options.totalTimeoutMs !== undefined && options.totalTimeoutMs > 0) {
    return Date.now() + options.totalTimeoutMs;
  }
  return undefined;
}

export interface PluginEngineOptions {
  logger?: Logger;
  configReader?: ConfigReader;
}

export class PluginEngine {
  readonly events: EventBus;
  readonly hooks: HookPipeline;
  readonly services: ServiceRegistry;

  private readonly logger: Logger;
  private readonly configReader: ConfigReader;
  private readonly plugins = new Map<string, RegisteredPlugin>();

  constructor(options: PluginEngineOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
    this.events = new EventBus(this.logger);
    this.hooks = new HookPipeline(this.logger, (pluginId) => this.isAcceptingWork(pluginId));
    this.services = new ServiceRegistry();
    this.configReader = options.configReader ?? {
      get: <T>() => ({}) as T,
    };
  }

  /** Register a host-provided baseline service outside any plugin lifecycle. */
  provideHostService<K extends string>(name: K, service: ServiceType<K>): Disposer {
    return this.services.provide(name, "__host__", service);
  }

  /** Returns true only while a plugin is ACTIVE (returns false during DRAINING/STOPPED/FAILED). */
  isAcceptingWork(pluginId: string): boolean {
    const record = this.plugins.get(pluginId);
    return record !== undefined && record.scope.getState() === "active";
  }

  register<TConfig = Record<string, unknown>>(plugin: PluginDefinition<TConfig>): void {
    const manifest = PluginManifestSchema.parse(plugin.manifest);
    if (this.plugins.has(manifest.id)) {
      throw new PluginError(
        "PLUGIN_ALREADY_REGISTERED",
        `Plugin "${manifest.id}" is already registered`,
        manifest.id,
      );
    }
    this.plugins.set(manifest.id, {
      definition: { manifest, setup: plugin.setup as PluginDefinition<unknown>["setup"] },
      scope: new PluginScope(manifest.id, this.logger),
      permissions: new Set(manifest.permissions),
      opQueue: Promise.resolve(),
      stopAccepted: false,
      stopRequestedDuringStart: false,
    });
  }

  /**
   * Starts all registered plugins in deterministic topological order.
   * Non-fatal plugin failures are isolated and rolled back without crashing unrelated plugins.
   */
  async startAll(): Promise<{ started: string[]; failed: Array<{ id: string; error: string }> }> {
    const pending = Array.from(this.plugins.values())
      .filter((p) => p.scope.getState() === "registered" || p.scope.getState() === "stopped")
      .map((p) => p.definition.manifest);

    const ordered = resolveStartOrder(pending, new Set(this.services.list()));
    const started: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const manifest of ordered) {
      try {
        await this.startPlugin(manifest.id);
        started.push(manifest.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ id: manifest.id, error: message });
      }
    }

    return { started, failed };
  }

  startPlugin(pluginId: string): Promise<void> {
    const record = this.requirePlugin(pluginId);
    return this.enqueueOp(record, () => this.doStartPlugin(record));
  }

  stopPlugin(pluginId: string, options: StopPluginOptions = {}): Promise<void> {
    const record = this.requirePlugin(pluginId);
    const deadlineAt = resolveDeadlineAt(options);

    if (record.activeStop) {
      if (record.stopAccepted) {
        record.scope.tightenShutdownDeadline(deadlineAt);
      } else if (
        deadlineAt !== undefined &&
        (record.pendingStopDeadlineAt === undefined || deadlineAt < record.pendingStopDeadlineAt)
      ) {
        record.pendingStopDeadlineAt = deadlineAt;
      }
      return record.activeStop;
    }

    // Signal cooperative cancellation if setup() is currently in flight.
    if (record.scope.getState() === "starting") {
      record.stopRequestedDuringStart = true;
      record.stopAccepted = true;
      record.scope.tightenShutdownDeadline(deadlineAt);
      void record.scope.quiesce({ timeoutMs: options.quiesceTimeoutMs, deadlineAt });
    }

    const stopOptions = deadlineAt !== undefined ? { ...options, deadlineAt } : options;
    const stopPromise = this.enqueueOp(record, () =>
      this.doStopPlugin(record, stopOptions),
    ).finally(() => {
      if (record.activeStop === stopPromise) {
        record.activeStop = undefined;
        record.stopAccepted = false;
        record.pendingStopDeadlineAt = undefined;
      }
    });
    record.activeStop = stopPromise;
    return stopPromise;
  }

  reloadPlugin<TConfig = Record<string, unknown>>(
    pluginId: string,
    replacement?: PluginDefinition<TConfig>,
    stopOptions?: StopPluginOptions,
  ): Promise<void> {
    const record = this.requirePlugin(pluginId);
    return this.enqueueOp(record, async () => {
      await this.doStopPlugin(record, stopOptions ?? {});
      if (replacement) {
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
      await this.doStartPlugin(record);
    });
  }

  /**
   * Shuts down all plugins in reverse dependency topological order (consumers before providers).
   */
  async shutdownAll(options: StopPluginOptions = {}): Promise<void> {
    const allManifests = Array.from(this.plugins.values()).map((r) => r.definition.manifest);
    const hostServices = new Set(
      this.services.list().filter((name) => this.services.ownerOf(name) === "__host__"),
    );

    let orderedIds: string[];
    try {
      orderedIds = resolveStartOrder(allManifests, hostServices)
        .map((m) => m.id)
        .reverse();
    } catch {
      // Fallback if registry contains unresolved graphs during partial failure.
      orderedIds = Array.from(this.plugins.keys()).reverse();
    }

    const deadlineAt = resolveDeadlineAt(options);

    for (const id of orderedIds) {
      await this.stopPlugin(id, {
        ...options,
        force: options.force ?? false,
        cascade: false,
        deadlineAt,
      });
    }
  }

  getService<K extends string>(name: K): ServiceType<K> {
    if (!this.services.has(name)) {
      throw new PluginError("SERVICE_NOT_FOUND", `Service "${name}" is not available`);
    }
    return this.services.get(name) as ServiceType<K>;
  }

  getSnapshot(pluginId: string): PluginSnapshot {
    const record = this.requirePlugin(pluginId);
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

  listPlugins(): PluginSnapshot[] {
    return Array.from(this.plugins.keys()).map((id) => this.getSnapshot(id));
  }

  private enqueueOp<T>(record: RegisteredPlugin, fn: () => Promise<T>): Promise<T> {
    const result = record.opQueue.then(fn, fn);
    record.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async doStartPlugin(record: RegisteredPlugin): Promise<void> {
    const pluginId = record.definition.manifest.id;
    const currentState = record.scope.getState();
    if (currentState === "active") return;

    // Fresh scope per activation so stale async callbacks from older generations cannot pollute.
    const scope = new PluginScope(pluginId, this.logger);
    record.scope = scope;
    record.stopRequestedDuringStart = false;

    for (const req of record.definition.manifest.inject.required) {
      if (!this.services.has(req)) {
        const err = new PluginDependencyError(pluginId, req);
        await this.transitionState(record, "failed", err.message);
        throw err;
      }
    }

    await this.transitionState(record, "starting");
    const ctx = createPluginContext({
      manifest: record.definition.manifest,
      scope,
      permissions: record.permissions,
      logger: this.logger,
      events: this.events,
      hooks: this.hooks,
      services: this.services,
      configReader: this.configReader,
      getService: (name) => this.getService(name),
      reportFault: (error) => this.faultPlugin(record, scope, error),
    });

    try {
      await record.definition.setup(ctx);
      if (record.stopRequestedDuringStart || scope.isClosed) {
        // Stop was requested while setup was still running; immediately unwind and stay stopped.
        await scope.quiesce();
        await scope.drain({ force: true });
        await scope.disposeEffects();
        await this.transitionState(record, "stopped");
        return;
      }
      await this.transitionState(record, "active");
    } catch (err) {
      if (record.stopRequestedDuringStart && scope.isClosed) {
        await scope.disposeEffects();
        await this.transitionState(record, "stopped");
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Plugin "${pluginId}" failed during setup; rolling back partial effects`, {
        pluginId,
        error: message,
      });
      await scope.disposeEffects();
      await this.transitionState(record, "failed", message);
      throw err;
    }
  }

  private faultPlugin(record: RegisteredPlugin, scope: PluginScope, error: string): Promise<void> {
    if (record.scope !== scope || scope.getState() !== "active") return Promise.resolve();
    return this.enqueueOp(record, async () => {
      if (record.scope !== scope || scope.getState() !== "active") return;
      const pluginId = record.definition.manifest.id;
      this.logger.error(`Plugin "${pluginId}" reported a runtime fault; unwinding capabilities`, {
        pluginId,
        error,
      });
      await scope.quiesce({ timeoutMs: 250 });
      await scope.disposeEffects({ timeoutMs: 2_000 });
      await this.transitionState(record, "failed", error);
    });
  }

  private async doStopPlugin(record: RegisteredPlugin, options: StopPluginOptions): Promise<void> {
    const pluginId = record.definition.manifest.id;
    const state = record.scope.getState();
    if (state === "stopped" || state === "registered") return;

    const deadlineAt = resolveDeadlineAt(options);

    const activeDependents = this.findActiveDependents(pluginId);
    if (activeDependents.length > 0) {
      if (options.cascade) {
        for (const depId of activeDependents) {
          await this.stopPlugin(depId, { ...options, deadlineAt });
        }
      } else if (!options.force) {
        throw new PluginLifecycleError(
          pluginId,
          `Cannot stop plugin "${pluginId}" while active dependents require its services: ${activeDependents.join(", ")}`,
        );
      } else {
        this.logger.warn(`Force-stopping plugin "${pluginId}" despite active dependents`, {
          pluginId,
          dependents: activeDependents,
        });
      }
    }

    // Stop request is now accepted: apply any own and coalesced deadlines to this scope.
    record.stopAccepted = true;
    record.scope.tightenShutdownDeadline(deadlineAt);
    record.scope.tightenShutdownDeadline(record.pendingStopDeadlineAt);

    // Three-phase shutdown: Quiesce (reject new work) -> Drain (finish in-flight) -> Dispose (LIFO).
    await this.transitionState(record, "draining");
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
      this.logger.warn(
        `Plugin "${pluginId}" stopped with ${report.errors.length} cleanup error(s)`,
        { pluginId },
      );
    }
    await this.transitionState(record, "stopped");
  }

  private findActiveDependents(pluginId: string): string[] {
    const provided = new Set(
      this.services.list().filter((name) => this.services.ownerOf(name) === pluginId),
    );
    if (provided.size === 0) return [];

    const dependents: string[] = [];
    for (const [otherId, other] of this.plugins.entries()) {
      if (otherId === pluginId || other.scope.getState() !== "active") continue;
      if (other.definition.manifest.inject.required.some((req) => provided.has(req))) {
        dependents.push(otherId);
      }
    }
    return dependents;
  }

  private requirePlugin(pluginId: string): RegisteredPlugin {
    const record = this.plugins.get(pluginId);
    if (!record) {
      throw new PluginError("PLUGIN_NOT_FOUND", `Plugin "${pluginId}" is not registered`, pluginId);
    }
    return record;
  }

  private async transitionState(
    record: RegisteredPlugin,
    state: PluginLifecycleState,
    error?: string,
  ): Promise<void> {
    record.scope.setState(state, error);
    const baseTimeoutMs =
      state === "draining" || state === "stopped" ? DEFAULT_STATE_EVENT_TIMEOUT_MS : 0;
    try {
      await runBounded(
        () =>
          this.events.emit("plugin.state_changed", {
            pluginId: record.definition.manifest.id,
            state,
            error,
          }),
        baseTimeoutMs,
        record.scope.shutdownDeadline,
        `Plugin state_changed (${state}) event`,
      );
    } catch (err) {
      this.logger.warn(`Plugin state_changed (${state}) listeners timed out`, {
        pluginId: record.definition.manifest.id,
        state,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
