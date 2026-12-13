import type {
  KernelEventPayloads,
  KernelEventType,
  Permission,
  PluginConfigScope,
  PluginLifecycleState,
  PluginManifest,
} from "@agentx/protocol";

export type Disposer = () => void | Promise<void>;

export type QuiesceHandler = () => void | Promise<void>;

export type DrainHandler = (options: {
  force: boolean;
  signal: AbortSignal;
}) => void | Promise<void>;

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Extension point for typed services via TypeScript declaration merging:
 *
 * ```ts
 * declare module "@agentx/core" {
 *   interface ServiceMap {
 *     http: HttpService;
 *   }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: intentionally augmented by kernel and plugins
export interface ServiceMap {}

export type ServiceName = keyof ServiceMap | (string & {});

export type ServiceType<K extends string> = K extends keyof ServiceMap ? ServiceMap[K] : unknown;

export interface HookControl {
  abort(reason: string): never;
}

export type HookHandler<TPayload> = (
  payload: TPayload,
  control: HookControl,
  // biome-ignore lint/suspicious/noConfusingVoidType: allows void-returning hook callbacks alongside mutating callbacks
) => TPayload | undefined | void | Promise<TPayload | undefined>;

export interface HookRegistrationOptions {
  priority?: number;
  timeoutMs?: number;
  onError?: "fail_open" | "fail_closed";
}

export interface EventBusView {
  on<K extends KernelEventType>(
    type: K,
    handler: (payload: KernelEventPayloads[K]) => void | Promise<void>,
  ): Disposer;
  onCustom(eventName: string, handler: (payload: unknown) => void | Promise<void>): Disposer;
  emit<K extends KernelEventType>(type: K, payload: KernelEventPayloads[K]): Promise<void>;
  emitCustom(eventName: string, payload: unknown): Promise<void>;
}

export interface HookPipelineView {
  use<TPayload>(
    hookName: string,
    handler: HookHandler<TPayload>,
    options?: HookRegistrationOptions,
  ): Disposer;
  run<TPayload>(hookName: string, initialPayload: TPayload): Promise<TPayload>;
}

export interface ConfigReader {
  get<T = Record<string, unknown>>(pluginId: string, scope?: PluginConfigScope): T;
}

export interface PluginContext<TConfig = Record<string, unknown>> {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly logger: Logger;
  readonly events: EventBusView;
  readonly hooks: HookPipelineView;
  /** Aborted when this plugin scope begins stopping/draining. */
  readonly signal: AbortSignal;

  /** Register a side-effect whose returned disposer runs automatically in LIFO order on stop. */
  // biome-ignore lint/suspicious/noConfusingVoidType: allows side-effect callbacks that do not return a disposer
  effect(fn: () => Disposer | undefined | void | Promise<Disposer | undefined>): Promise<void>;

  /** Register a quiesce handler invoked immediately when entering DRAINING to reject new work. */
  onQuiesce(handler: QuiesceHandler): void;

  /** Register a drain handler invoked after quiesce and before LIFO cleanup to finish in-flight work. */
  onDrain(handler: DrainHandler): void;

  /** Provide a named service; automatically unregistered when this plugin stops. */
  provide<K extends string>(name: K, service: ServiceType<K>): void;

  /** Retrieve an injected service (throws if missing). */
  service<K extends string>(name: K): ServiceType<K>;

  /** Retrieve an optional service if active. */
  optionalService<K extends string>(name: K): ServiceType<K> | undefined;

  /** Guardrail check verifying this plugin declared the given permission in its manifest. */
  assertPermission(permission: Permission): void;

  /** Read merged configuration for this plugin at an optional org/project/channel scope. */
  getConfig(scope?: PluginConfigScope): TConfig;

  /** Reports the active absolute shutdown deadline (epoch ms) when stopping/draining/disposing, if bounded. */
  getShutdownDeadlineAt?(): number | undefined;

  /** Subscribes to dynamic tightening of the active shutdown deadline; returns an unsubscribe function. */
  onShutdownDeadlineChange?(listener: () => void): () => void;

  /**
   * Reports an unrecoverable runtime fault after setup (e.g., an out-of-process child
   * exited unexpectedly). Unwinds all registered effects in LIFO order and transitions
   * the plugin state to "failed" so broken hooks/routes/tools are cleanly revoked until
   * reloaded or restarted.
   */
  reportFault(error: string): Promise<void>;
}

export interface PluginDefinition<TConfig = Record<string, unknown>> {
  manifest: PluginManifest;
  setup(ctx: PluginContext<TConfig>): void | Promise<void>;
}

export type LazyPluginResolver = (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>;

export type DefinitionResolvedReason = "lazy" | "replace";

export interface LazyPluginMetadata {
  resolveDefinition?: LazyPluginResolver;
  isPlaceholderManifest?: boolean;
  pluginDir?: string;
  webEntryPath?: string;
}

/**
 * Well-known global symbols used by compatibility loaders (e.g. `loadLocalDirectoryPlugins`)
 * to attach deferred resolution & placeholder metadata onto a `PluginDefinition` so
 * `PluginEngine.register(plugin)`, `PluginEngine.reloadPlugin(id, plugin)`, and
 * `PluginManagerService.registerPlugin(plugin)` preserve full lazy promotion semantics.
 */
export const LAZY_PLUGIN_RESOLVER = Symbol.for("agentx.plugin.lazyResolver");
export const LAZY_PLUGIN_META = Symbol.for("agentx.plugin.lazyMeta");

export function attachLazyPluginMetadata<TConfig>(
  definition: PluginDefinition<TConfig>,
  metadata: LazyPluginMetadata,
): PluginDefinition<TConfig> {
  Object.defineProperty(definition, LAZY_PLUGIN_META, {
    value: metadata,
    enumerable: false,
    configurable: true,
  });
  if (metadata.resolveDefinition) {
    Object.defineProperty(definition, LAZY_PLUGIN_RESOLVER, {
      value: metadata.resolveDefinition,
      enumerable: false,
      configurable: true,
    });
  }
  return definition;
}

export function attachLazyPluginResolver<TConfig>(
  definition: PluginDefinition<TConfig>,
  resolver: LazyPluginResolver,
): PluginDefinition<TConfig> {
  return attachLazyPluginMetadata(definition, { resolveDefinition: resolver });
}

export function getLazyPluginMetadata(
  definition: PluginDefinition<unknown>,
): LazyPluginMetadata | undefined {
  const bag = definition as unknown as Record<symbol, unknown>;
  const meta = bag[LAZY_PLUGIN_META];
  if (meta && typeof meta === "object") return meta as LazyPluginMetadata;
  const resolver = bag[LAZY_PLUGIN_RESOLVER];
  return typeof resolver === "function"
    ? { resolveDefinition: resolver as LazyPluginResolver }
    : undefined;
}

export function getLazyPluginResolver(
  definition: PluginDefinition<unknown>,
): LazyPluginResolver | undefined {
  return getLazyPluginMetadata(definition)?.resolveDefinition;
}

export interface RegisterPluginOptions {
  /**
   * Optional lazy resolver invoked when starting a plugin registered with a deferred or
   * placeholder manifest. Resolves the real PluginDefinition before dependency checks,
   * permission enforcement, and setup() execute.
   */
  resolveDefinition?: LazyPluginResolver;
  /** Invoked synchronously once a plugin's active definition is promoted or explicitly replaced. */
  onDefinitionResolved?: (
    manifest: PluginManifest,
    reason: DefinitionResolvedReason,
    metadata?: LazyPluginMetadata,
  ) => void;
}

export interface PluginSnapshot {
  id: string;
  name: string;
  version: string;
  state: PluginLifecycleState;
  provides: string[];
  requiredServices: string[];
  optionalServices: string[];
  permissions: Permission[];
  error?: string;
}

export interface StopPluginOptions {
  force?: boolean;
  /** Automatically stop active plugins that depend on services provided by this plugin first. */
  cascade?: boolean;
  quiesceTimeoutMs?: number;
  drainTimeoutMs?: number;
  disposeTimeoutMs?: number;
  /** Overall relative deadline budget (ms) for stopping plugin(s). */
  totalTimeoutMs?: number;
  /** Absolute epoch ms timestamp by which quiesce, drain, and dispose must conclude. */
  deadlineAt?: number;
}
