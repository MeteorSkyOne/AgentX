import {
  type Permission,
  type PluginConfigScope,
  type PluginLifecycleState,
  PluginManifestSchema,
} from "@agentx/protocol";
import {
  PluginDependencyError,
  PluginError,
  PluginLifecycleError,
  PluginPermissionError,
} from "./errors.ts";
import { EventBus } from "./events.ts";
import { HookPipeline } from "./hooks.ts";
import { PluginScope } from "./scope.ts";
import { resolveStartOrder, ServiceRegistry } from "./services.ts";
import type {
  ConfigReader,
  Disposer,
  EventBusView,
  HookPipelineView,
  Logger,
  PluginContext,
  PluginDefinition,
  PluginSnapshot,
  ServiceType,
  StopPluginOptions,
} from "./types.ts";

interface RegisteredPlugin {
  definition: PluginDefinition<unknown>;
  scope: PluginScope;
  permissions: ReadonlySet<Permission>;
}

const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (msg, meta) => console.warn(msg, meta ?? ""),
  error: (msg, meta) => console.error(msg, meta ?? ""),
};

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
    this.hooks = new HookPipeline(this.logger);
    this.services = new ServiceRegistry();
    this.configReader = options.configReader ?? {
      get: <T>() => ({}) as T,
    };
  }

  /** Register a host-provided baseline service outside any plugin lifecycle. */
  provideHostService<K extends string>(name: K, service: ServiceType<K>): Disposer {
    return this.services.provide(name, "__host__", service);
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
    const scope = new PluginScope(manifest.id, this.logger);
    this.plugins.set(manifest.id, {
      definition: { manifest, setup: plugin.setup as PluginDefinition<unknown>["setup"] },
      scope,
      permissions: new Set(manifest.permissions),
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

  async startPlugin(pluginId: string): Promise<void> {
    const record = this.requirePlugin(pluginId);
    const currentState = record.scope.getState();
    if (currentState === "active") return;
    if (currentState === "starting" || currentState === "draining") {
      throw new PluginLifecycleError(
        pluginId,
        `Cannot start plugin "${pluginId}" while in state "${currentState}"`,
      );
    }

    // Verify required services are actually active right now.
    for (const req of record.definition.manifest.inject.required) {
      if (!this.services.has(req)) {
        const err = new PluginDependencyError(pluginId, req);
        await this.transitionState(record, "failed", err.message);
        throw err;
      }
    }

    await this.transitionState(record, "starting");
    const ctx = this.createContext(record);

    try {
      await record.definition.setup(ctx);
      await this.transitionState(record, "active");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Plugin "${pluginId}" failed during setup; rolling back partial effects`, {
        pluginId,
        error: message,
      });
      await record.scope.disposeEffects();
      await this.transitionState(record, "failed", message);
      throw err;
    }
  }

  async stopPlugin(pluginId: string, options: StopPluginOptions = {}): Promise<void> {
    const record = this.requirePlugin(pluginId);
    const state = record.scope.getState();
    if (state === "stopped" || state === "registered") return;

    await this.transitionState(record, "draining");
    await record.scope.drain({
      force: options.force ?? false,
      timeoutMs: options.drainTimeoutMs,
    });

    const report = await record.scope.disposeEffects(options.disposeTimeoutMs);
    if (report.errors.length > 0) {
      this.logger.warn(
        `Plugin "${pluginId}" stopped with ${report.errors.length} cleanup error(s)`,
        {
          pluginId,
        },
      );
    }
    await this.transitionState(record, "stopped");
  }

  async reloadPlugin<TConfig = Record<string, unknown>>(
    pluginId: string,
    replacement?: PluginDefinition<TConfig>,
    stopOptions?: StopPluginOptions,
  ): Promise<void> {
    const record = this.requirePlugin(pluginId);
    await this.stopPlugin(pluginId, stopOptions);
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
    await this.startPlugin(pluginId);
  }

  async shutdownAll(options: StopPluginOptions = {}): Promise<void> {
    // Stop in reverse registration order so dependents stop before providers.
    const ids = Array.from(this.plugins.keys()).reverse();
    for (const id of ids) {
      await this.stopPlugin(id, options);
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
    await this.events.emit("plugin.state_changed", {
      pluginId: record.definition.manifest.id,
      state,
      error,
    });
  }

  private createContext(record: RegisteredPlugin): PluginContext<unknown> {
    const pluginId = record.definition.manifest.id;
    const manifest = record.definition.manifest;
    const scope = record.scope;

    const assertPermission = (permission: Permission): void => {
      if (!record.permissions.has(permission)) {
        throw new PluginPermissionError(pluginId, permission);
      }
    };

    const pluginLogger: Logger = {
      debug: (msg, meta) => this.logger.debug(msg, { pluginId, ...meta }),
      info: (msg, meta) => this.logger.info(msg, { pluginId, ...meta }),
      warn: (msg, meta) => this.logger.warn(msg, { pluginId, ...meta }),
      error: (msg, meta) => this.logger.error(msg, { pluginId, ...meta }),
    };

    const eventsView: EventBusView = {
      on: (type, handler) => {
        assertPermission("events:subscribe");
        const dispose = this.events.subscribe(type, pluginId, (p) =>
          handler(p as Parameters<typeof handler>[0]),
        );
        scope.addDisposer(dispose);
        return dispose;
      },
      onCustom: (eventName, handler) => {
        assertPermission("events:subscribe");
        const dispose = this.events.subscribe(`custom:${eventName}`, pluginId, handler);
        scope.addDisposer(dispose);
        return dispose;
      },
      emit: async (type, payload) => {
        assertPermission("events:emit");
        await this.events.emit(type, payload);
      },
      emitCustom: async (eventName, payload) => {
        assertPermission("events:emit");
        await this.events.emit(`custom:${eventName}`, payload);
      },
    };

    const hooksView: HookPipelineView = {
      use: (hookName, handler, options) => {
        assertPermission("orchestrator:intercept");
        const dispose = this.hooks.register(hookName, pluginId, handler, options);
        scope.addDisposer(dispose);
        return dispose;
      },
      run: (hookName, initialPayload) => this.hooks.run(hookName, initialPayload),
    };

    return {
      pluginId,
      manifest,
      logger: pluginLogger,
      events: eventsView,
      hooks: hooksView,
      effect: async (fn) => {
        const disposer = await fn();
        if (typeof disposer === "function") {
          scope.addDisposer(disposer);
        }
      },
      onDrain: (handler) => {
        scope.addDrainHandler(handler);
      },
      provide: (name, service) => {
        const dispose = this.services.provide(name, pluginId, service);
        scope.addDisposer(dispose);
      },
      service: <K extends string>(name: K): ServiceType<K> => {
        const allowed =
          manifest.inject.required.includes(name) ||
          manifest.inject.optional.includes(name) ||
          manifest.provides.includes(name);
        if (!allowed) {
          throw new PluginError(
            "UNDECLARED_SERVICE_ACCESS",
            `Plugin "${pluginId}" accessed service "${name}" without declaring it in manifest.inject`,
            pluginId,
          );
        }
        return this.getService(name);
      },
      optionalService: <K extends string>(name: K): ServiceType<K> | undefined => {
        if (!this.services.has(name)) return undefined;
        return this.services.get(name) as ServiceType<K>;
      },
      assertPermission,
      getConfig: (configScope?: PluginConfigScope) => this.configReader.get(pluginId, configScope),
    };
  }
}
