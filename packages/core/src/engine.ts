import { type PluginLifecycleState, PluginManifestSchema } from "@agentx/protocol";
import { createPluginContext } from "./context.ts";
import {
  assertRequiredServicesAvailable,
  buildPluginSnapshot,
  DEFAULT_STATE_EVENT_TIMEOUT_MS,
  defaultLogger,
  findActiveDependents,
  type RegisteredPlugin,
  resolveDeadlineAt,
  resolveShutdownOrder,
} from "./engine-helpers.ts";
import { PluginError, PluginLifecycleError } from "./errors.ts";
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
      if (record.stopAccepted || record.activeFault) {
        record.scope.tightenShutdownDeadline(deadlineAt);
      } else if (
        deadlineAt !== undefined &&
        (record.pendingStopDeadlineAt === undefined || deadlineAt < record.pendingStopDeadlineAt)
      ) {
        record.pendingStopDeadlineAt = deadlineAt;
      }
      return record.activeStop;
    }

    // Tighten an in-flight fault unwind immediately so shutdown/stop is never blocked by slow fault hooks.
    if (record.activeFault) {
      record.scope.tightenShutdownDeadline(deadlineAt);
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
    const stopDeadlineAt = stopOptions ? resolveDeadlineAt(stopOptions) : undefined;
    if (record.activeFault && stopDeadlineAt !== undefined) {
      record.scope.tightenShutdownDeadline(stopDeadlineAt);
    }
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
    const orderedIds = resolveShutdownOrder(this.plugins, this.services);
    const deadlineAt = resolveDeadlineAt(options);
    if (deadlineAt !== undefined) {
      for (const record of this.plugins.values()) {
        if (record.activeFault || record.stopAccepted) {
          record.scope.tightenShutdownDeadline(deadlineAt);
        }
      }
    }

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
    return buildPluginSnapshot(this.requirePlugin(pluginId));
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
    record.stopAccepted = false;
    record.pendingStopDeadlineAt = undefined;

    try {
      assertRequiredServicesAvailable(record, this.plugins, this.services);
    } catch (err) {
      await this.transitionState(
        record,
        "failed",
        err instanceof Error ? err.message : String(err),
      );
      throw err;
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
      assertRequiredServicesAvailable(record, this.plugins, this.services);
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
    if (record.scope !== scope) return Promise.resolve();
    if (record.activeFault) return record.activeFault;
    if (scope.getState() !== "active") return Promise.resolve();
    const faultPromise = this.enqueueOp(record, async () => {
      if (record.scope !== scope || scope.getState() !== "active") return;
      const pluginId = record.definition.manifest.id;
      this.logger.error(`Plugin "${pluginId}" reported a runtime fault; unwinding capabilities`, {
        pluginId,
        error,
      });
      scope.setState("draining", error);
      await scope.quiesce({ timeoutMs: 250 });

      const activeDependents = findActiveDependents(pluginId, this.plugins, this.services);
      for (const depId of activeDependents) {
        const unsub = scope.shutdownDeadline.subscribe(() => {
          const depRec = this.plugins.get(depId);
          if (depRec?.stopAccepted || depRec?.activeFault) {
            depRec.scope.tightenShutdownDeadline(scope.shutdownDeadline.current);
          }
        });
        try {
          const depDeadlineAt = scope.shutdownDeadline.current ?? Date.now() + 2_000;
          await this.stopPlugin(depId, {
            cascade: true,
            force: true,
            drainTimeoutMs: 250,
            disposeTimeoutMs: 2_000,
            deadlineAt: depDeadlineAt,
          });
        } catch (depErr) {
          this.logger.warn(
            `Failed to cascade-stop dependent "${depId}" after "${pluginId}" fault`,
            {
              pluginId,
              dependentId: depId,
              error: depErr instanceof Error ? depErr.message : String(depErr),
            },
          );
        } finally {
          unsub();
        }
      }

      await scope.disposeEffects({ timeoutMs: 2_000 });
      await this.transitionState(record, "failed", error);
    }).finally(() => {
      if (record.activeFault === faultPromise) {
        record.activeFault = undefined;
      }
    });
    record.activeFault = faultPromise;
    return faultPromise;
  }

  private async doStopPlugin(record: RegisteredPlugin, options: StopPluginOptions): Promise<void> {
    const pluginId = record.definition.manifest.id;
    const state = record.scope.getState();
    if (state === "stopped" || state === "registered") return;

    const deadlineAt = resolveDeadlineAt(options);

    const activeDependents = findActiveDependents(pluginId, this.plugins, this.services);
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
    record.stopAccepted = false;
    record.pendingStopDeadlineAt = undefined;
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
      state === "draining" || state === "stopped" || state === "failed"
        ? DEFAULT_STATE_EVENT_TIMEOUT_MS
        : 0;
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
