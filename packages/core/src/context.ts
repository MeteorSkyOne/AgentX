import type { Permission, PluginConfigScope, PluginManifest } from "@agentx/protocol";
import { PluginError, PluginPermissionError } from "./errors.ts";
import type { EventBus } from "./events.ts";
import type { HookPipeline } from "./hooks.ts";
import type { PluginScope } from "./scope.ts";
import type { ServiceRegistry } from "./services.ts";
import type {
  ConfigReader,
  EventBusView,
  HookPipelineView,
  Logger,
  PluginContext,
  ServiceType,
} from "./types.ts";

export interface ContextFactoryDeps {
  manifest: PluginManifest;
  scope: PluginScope;
  permissions: ReadonlySet<Permission>;
  logger: Logger;
  events: EventBus;
  hooks: HookPipeline;
  services: ServiceRegistry;
  configReader: ConfigReader;
  getService: <K extends string>(name: K) => ServiceType<K>;
  reportFault: (error: string) => Promise<void>;
}

/**
 * Builds the scoped, permission-guarded PluginContext bound to one plugin activation Scope.
 * Every registration through this context attaches its disposer to `scope` for LIFO cleanup.
 */
export function createPluginContext(deps: ContextFactoryDeps): PluginContext<unknown> {
  const {
    manifest,
    scope,
    permissions,
    logger,
    events,
    hooks,
    services,
    configReader,
    getService,
    reportFault,
  } = deps;
  const pluginId = manifest.id;

  const assertPermission = (permission: Permission): void => {
    if (!permissions.has(permission)) {
      throw new PluginPermissionError(pluginId, permission);
    }
  };

  const pluginLogger: Logger = {
    debug: (msg, meta) => logger.debug(msg, { pluginId, ...meta }),
    info: (msg, meta) => logger.info(msg, { pluginId, ...meta }),
    warn: (msg, meta) => logger.warn(msg, { pluginId, ...meta }),
    error: (msg, meta) => logger.error(msg, { pluginId, ...meta }),
  };

  const eventsView: EventBusView = {
    on: (type, handler) => {
      assertPermission("events:subscribe");
      scope.assertOpen("subscribe to event");
      const dispose = events.subscribe(type, pluginId, (p) =>
        handler(p as Parameters<typeof handler>[0]),
      );
      scope.addDisposer(dispose);
      return dispose;
    },
    onCustom: (eventName, handler) => {
      assertPermission("events:subscribe");
      scope.assertOpen("subscribe to custom event");
      const dispose = events.subscribe(`custom:${eventName}`, pluginId, handler);
      scope.addDisposer(dispose);
      return dispose;
    },
    emit: async (type, payload) => {
      assertPermission("events:emit");
      await events.emit(type, payload);
    },
    emitCustom: async (eventName, payload) => {
      assertPermission("events:emit");
      await events.emit(`custom:${eventName}`, payload);
    },
  };

  const hooksView: HookPipelineView = {
    use: (hookName, handler, options) => {
      assertPermission("orchestrator:intercept");
      scope.assertOpen("register hook");
      const dispose = hooks.register(hookName, pluginId, handler, options);
      scope.addDisposer(dispose);
      return dispose;
    },
    run: (hookName, initialPayload) => hooks.run(hookName, initialPayload),
  };

  return {
    pluginId,
    manifest,
    logger: pluginLogger,
    events: eventsView,
    hooks: hooksView,
    signal: scope.signal,
    effect: async (fn) => {
      scope.assertOpen("register effect");
      const disposer = await fn();
      if (typeof disposer === "function") {
        scope.addDisposer(disposer);
      }
    },
    onQuiesce: (handler) => {
      scope.addQuiesceHandler(handler);
    },
    onDrain: (handler) => {
      scope.addDrainHandler(handler);
    },
    provide: (name, service) => {
      scope.assertOpen(`provide service "${name}"`);
      const dispose = services.provide(name, pluginId, service);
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
      return getService(name);
    },
    optionalService: <K extends string>(name: K): ServiceType<K> | undefined => {
      if (!services.has(name)) return undefined;
      return services.get(name) as ServiceType<K>;
    },
    assertPermission,
    getConfig: (configScope?: PluginConfigScope) => configReader.get(pluginId, configScope),
    getShutdownDeadlineAt: () => scope.getEffectiveShutdownDeadlineAt(),
    onShutdownDeadlineChange: (listener) => scope.onShutdownDeadlineChange(listener),
    reportFault,
  };
}
