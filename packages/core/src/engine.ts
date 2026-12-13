import { type PluginLifecycleState, PluginManifestSchema } from "@agentx/protocol";
import { createPluginContext } from "./context.ts";
import {
  type ActiveStopEntry,
  applyReloadReplacement,
  assertRequiredServicesAvailable,
  buildPluginSnapshot,
  type CascadeStopGuard,
  createStopEntry,
  defaultLogger,
  FaultOperation,
  isCascadeGuardValid,
  isStopStronger,
  type RegisteredPlugin,
  resolveDeadlineAt,
  resolveLazyPluginDefinition,
  resolveMinDeadline,
  settleCanceledOrFailedSetup,
  transitionPluginState,
} from "./engine-helpers.ts";
import {
  enqueuePluginOp,
  enqueueStopOperation,
  executeShutdownPasses,
  resolveReloadStopOptions,
  resolveStartAllOrder,
  trySkipQueuedStart,
} from "./engine-queue.ts";
import {
  applyDeadlineToStopEntry,
  bindInFlightUnwindingScope,
  executePluginFault,
  executePluginStop,
  finishStopEntry,
  getCoalescableTailStop,
  preparePluginsForShutdown,
  ScopeRetirementTracker,
  upgradePendingForceCascade,
} from "./engine-stop.ts";
import { PluginError } from "./errors.ts";
import { EventBus } from "./events.ts";
import { HookPipeline } from "./hooks.ts";
import { PluginScope } from "./scope.ts";
import { ServiceRegistry } from "./services.ts";
import {
  type ConfigReader,
  type Disposer,
  getLazyPluginResolver,
  type Logger,
  type PluginDefinition,
  type PluginSnapshot,
  type RegisterPluginOptions,
  type ServiceType,
  type StopPluginOptions,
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
  private readonly retiredScopes = new ScopeRetirementTracker();
  private activeShutdowns = 0;
  private shutdownGeneration = 0;
  private activeShutdownDeadlineAt: number | undefined;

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

  register<TConfig = Record<string, unknown>>(
    plugin: PluginDefinition<TConfig>,
    options?: RegisterPluginOptions,
  ): void {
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
      opSeq: 0,
      queuedStops: [],
      queuedStopsHead: 0,
      stopRequestedDuringStart: false,
      resolveDefinition:
        options?.resolveDefinition ?? getLazyPluginResolver(plugin as PluginDefinition<unknown>),
      onDefinitionResolved: options?.onDefinitionResolved,
    });
  }

  /** Starts registered plugins in topological order, isolating per-plugin failures. */
  async startAll(options?: {
    skipIds?: ReadonlySet<string>;
  }): Promise<{ started: string[]; failed: Array<{ id: string; error: string }> }> {
    const startShutdownGen = this.shutdownGeneration;
    if (this.activeShutdowns > 0) return { started: [], failed: [] };
    const ordered = resolveStartAllOrder(this.plugins, this.services, options?.skipIds);
    const started: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const manifest of ordered) {
      if (this.activeShutdowns > 0 || this.shutdownGeneration !== startShutdownGen) break;
      try {
        await this.startPlugin(manifest.id);
        if (this.plugins.get(manifest.id)?.scope.getState() === "active") started.push(manifest.id);
      } catch (err) {
        failed.push({ id: manifest.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { started, failed };
  }

  startPlugin(pluginId: string): Promise<void> {
    const record = this.requirePlugin(pluginId);
    if (this.activeShutdowns > 0) return Promise.resolve();
    const meta = { submittedShutdownGen: this.shutdownGeneration, opSeq: ++record.opSeq };
    return enqueuePluginOp(record, () => this.doStartPlugin(record, meta), meta.opSeq);
  }

  stopPlugin(pluginId: string, options: StopPluginOptions = {}): Promise<void> {
    return this.stopPluginInternal(pluginId, options).promise;
  }

  private stopPluginInternal(
    pluginId: string,
    options: StopPluginOptions = {},
    cascadeGuard?: CascadeStopGuard,
  ): { promise: Promise<void>; entry?: ActiveStopEntry } {
    const record = this.requirePlugin(pluginId);
    if (cascadeGuard && !isCascadeGuardValid(record, cascadeGuard, this.plugins, this.services)) {
      return { promise: Promise.resolve() };
    }

    const deadlineAt = resolveDeadlineAt(options);
    const stopOptions: StopPluginOptions =
      deadlineAt !== undefined ? { ...options, deadlineAt } : { ...options };

    const tailStop = getCoalescableTailStop(record);

    if (tailStop) {
      applyDeadlineToStopEntry(tailStop, deadlineAt);
      if (!isStopStronger(options, tailStop.strength)) {
        return { promise: tailStop.promise, entry: tailStop };
      }
      upgradePendingForceCascade(tailStop, options);
      return this.enqueueStopOp(
        record,
        stopOptions,
        {
          cascade: Boolean(tailStop.strength.cascade || options.cascade),
          force: Boolean(tailStop.strength.force || options.force),
        },
        tailStop,
        tailStop.unwindingScope,
        cascadeGuard,
      );
    }

    const unwindingScope = bindInFlightUnwindingScope(record, options, deadlineAt, cascadeGuard);

    return this.enqueueStopOp(
      record,
      stopOptions,
      {
        cascade: Boolean(options.cascade),
        force: Boolean(options.force),
      },
      undefined,
      unwindingScope,
      cascadeGuard,
    );
  }

  private enqueueStopOp(
    record: RegisteredPlugin,
    stopOptions: StopPluginOptions,
    strength: { cascade: boolean; force: boolean },
    predecessor?: ActiveStopEntry,
    unwindingScope?: Pick<PluginScope, "tightenShutdownDeadline">,
    cascadeGuard?: CascadeStopGuard,
  ): { promise: Promise<void>; entry: ActiveStopEntry } {
    return enqueueStopOperation(record, {
      stopOptions,
      strength,
      predecessor,
      unwindingScope,
      cascadeGuard,
      runStop: (entry) => this.doStopPlugin(record, entry),
      onFinish: (entry) => finishStopEntry(record, entry),
    });
  }

  reloadPlugin<TConfig = Record<string, unknown>>(
    pluginId: string,
    replacement?: PluginDefinition<TConfig>,
    stopOptions?: StopPluginOptions,
  ): Promise<void> {
    const record = this.requirePlugin(pluginId);
    if (this.activeShutdowns > 0) return Promise.resolve();
    record.activeNotificationDeadline?.tighten(Date.now());
    const submittedShutdownGen = this.shutdownGeneration;
    const opSeq = ++record.opSeq;
    record.latestReloadSeq = opSeq;
    const stopDeadlineAt = stopOptions ? resolveDeadlineAt(stopOptions) : undefined;
    if (
      record.activeFault &&
      record.activeFault.queueTail === record.opQueue &&
      stopDeadlineAt !== undefined
    ) {
      record.activeFault.tightenShutdownDeadline(stopDeadlineAt);
    }
    return enqueuePluginOp(
      record,
      async () => {
        const reloadStopOpts = resolveReloadStopOptions(
          stopOptions,
          stopDeadlineAt,
          this.activeShutdowns,
          this.activeShutdownDeadlineAt,
        );
        const reloadStopEntry = createStopEntry(reloadStopOpts, {
          cascade: Boolean(reloadStopOpts.cascade),
          force: Boolean(reloadStopOpts.force),
        });
        await this.doStopPlugin(record, reloadStopEntry);
        if (replacement) applyReloadReplacement(pluginId, record, replacement);
        await this.doStartPlugin(record, { submittedShutdownGen, opSeq });
      },
      opSeq,
    );
  }

  /**
   * Shuts down all plugins in reverse dependency topological order (consumers before providers).
   */
  async shutdownAll(options: StopPluginOptions = {}): Promise<void> {
    this.activeShutdowns++;
    this.shutdownGeneration++;
    const deadlineAt = resolveDeadlineAt(options);
    this.activeShutdownDeadlineAt = resolveMinDeadline(this.activeShutdownDeadlineAt, deadlineAt);
    try {
      preparePluginsForShutdown(this.plugins, options, deadlineAt);
      await executeShutdownPasses(
        this.plugins,
        this.services,
        (id, opts) => this.stopPlugin(id, opts),
        options,
        deadlineAt,
      );
    } finally {
      this.activeShutdowns--;
      if (this.activeShutdowns === 0) this.activeShutdownDeadlineAt = undefined;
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

  private async doStartPlugin(
    record: RegisteredPlugin,
    meta: { submittedShutdownGen: number; opSeq: number },
  ): Promise<void> {
    const pluginId = record.definition.manifest.id;
    if (record.scope.getState() === "active") return;
    const skipped = trySkipQueuedStart(record, {
      skipForShutdown:
        this.activeShutdowns > 0 || this.shutdownGeneration !== meta.submittedShutdownGen,
      activeShutdownDeadlineAt: this.activeShutdownDeadlineAt,
      opSeq: meta.opSeq,
      transitionState: (rec, state, error) => this.transitionState(rec, state, error),
    });
    if (skipped) return skipped;

    const previousScope = record.scope;
    const scope = new PluginScope(pluginId, this.logger);
    record.activeFault = undefined;
    record.scope = scope;
    this.retiredScopes.notifyRetired(previousScope);
    record.stopRequestedDuringStart = false;

    if (!record.resolveDefinition) {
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
    }

    await this.transitionState(record, "starting");

    try {
      const canceledBeforeSetup = () =>
        record.stopRequestedDuringStart || scope.isClosed || this.activeShutdowns > 0;
      if (!canceledBeforeSetup()) {
        const ready = await resolveLazyPluginDefinition(record, scope);
        if (ready && !canceledBeforeSetup()) {
          assertRequiredServicesAvailable(record, this.plugins, this.services);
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
          await record.definition.setup(ctx);
        }
      }
      if (canceledBeforeSetup()) {
        if (this.activeShutdowns > 0) {
          scope.tightenShutdownDeadline(this.activeShutdownDeadlineAt);
        }
        await scope.quiesce();
        await scope.drain({ force: true });
        await scope.disposeEffects();
        await this.transitionState(record, "stopped");
        return;
      }
      assertRequiredServicesAvailable(record, this.plugins, this.services);
      await this.transitionState(record, "active", undefined, meta.opSeq);
    } catch (err) {
      await settleCanceledOrFailedSetup(record, scope, err, this.logger, (rec, state, error) =>
        this.transitionState(rec, state, error),
      );
    }
  }

  private faultPlugin(record: RegisteredPlugin, scope: PluginScope, error: string): Promise<void> {
    if (record.scope !== scope) return Promise.resolve();
    if (record.activeFault) return record.activeFault.promise;
    if (scope.getState() !== "active") return Promise.resolve();
    record.activeNotificationDeadline?.tighten(Date.now());
    let fault!: FaultOperation;
    const faultPromise = enqueuePluginOp(record, () =>
      executePluginFault(record, scope, error, this.stopDeps(), fault),
    ).finally(() => {
      if (record.activeFault === fault) record.activeFault = undefined;
    });
    fault = new FaultOperation(faultPromise, record.opQueue);
    record.activeFault = fault;
    if (record.pendingActivationSeq === undefined) fault.accept(scope);
    return faultPromise;
  }

  private stopCascadeDependent(
    depId: string,
    options: StopPluginOptions,
    guard: CascadeStopGuard,
  ): { promise: Promise<void>; entry?: ActiveStopEntry } {
    if (this.stopPlugin !== PluginEngine.prototype.stopPlugin) {
      const record = this.plugins.get(depId);
      if (!record || !isCascadeGuardValid(record, guard, this.plugins, this.services)) {
        return { promise: Promise.resolve() };
      }
      return { promise: this.stopPlugin(depId, options) };
    }
    const stop = this.stopPluginInternal(depId, options, guard);
    return stop.entry?.cascadeGuard === guard
      ? this.retiredScopes.raceWithRetirement(guard.expectedScope, stop)
      : stop;
  }

  private doStopPlugin(record: RegisteredPlugin, entry: ActiveStopEntry): Promise<void> {
    return executePluginStop(record, entry, this.stopDeps(), this.activeShutdownDeadlineAt);
  }

  private stopDeps() {
    return {
      plugins: this.plugins,
      services: this.services,
      logger: this.logger,
      stopDependent: (id: string, opts: StopPluginOptions, guard: CascadeStopGuard) =>
        this.stopCascadeDependent(id, opts, guard),
      transitionState: (rec: RegisteredPlugin, state: PluginLifecycleState, error?: string) =>
        this.transitionState(rec, state, error),
    };
  }

  private requirePlugin(pluginId: string): RegisteredPlugin {
    const record = this.plugins.get(pluginId);
    if (!record)
      throw new PluginError("PLUGIN_NOT_FOUND", `Plugin "${pluginId}" is not registered`, pluginId);
    return record;
  }

  private transitionState(
    record: RegisteredPlugin,
    state: PluginLifecycleState,
    error?: string,
    activeOpSeq?: number,
  ): Promise<void> {
    return transitionPluginState(record, state, this.events, this.logger, error, activeOpSeq);
  }
}
