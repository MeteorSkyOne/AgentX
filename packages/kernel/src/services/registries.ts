import type { Disposer } from "@agentx/core";
import type { McpToolExecutionContext } from "@agentx/plugin-sdk";
import type {
  Agent,
  AgentRuntimeProvider,
  BackgroundTask,
  BackgroundTurnOfferOptions,
  ConversationType,
  McpToolDescriptor,
  SlashCommandDescriptor,
} from "@agentx/protocol";
import { isBuiltinSlashCommand } from "./orchestrator-commands-parse.ts";

export interface SlashCommandContext {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  rawArgs: string;
  targetHandles: string[];
}

export interface RegisteredSlashCommand extends SlashCommandDescriptor {
  execute(ctx: SlashCommandContext): Promise<{ body: string; metadata?: Record<string, unknown> }>;
}

export interface RegisteredMcpTool extends McpToolDescriptor {
  execute(args: Record<string, unknown>, context?: McpToolExecutionContext): Promise<unknown>;
}

export type BackgroundTurnHandler = (
  sessionKey: string,
  runtimeKind: string,
  options?: BackgroundTurnOfferOptions,
) => boolean;

export type BackgroundTasksHandler = (
  sessionKey: string,
  runtimeKind: string,
  tasks: BackgroundTask[],
) => void;

export type RuntimeUnregisteredHandler = (runtimeKind: string) => void;

export class RuntimeRegistry {
  private readonly runtimes = new Map<string, AgentRuntimeProvider>();
  private readonly bgDisposers = new Map<string, () => void>();
  private readonly bgTaskDisposers = new Map<string, () => void>();
  private bgHandler: BackgroundTurnHandler | null = null;
  private bgTasksHandler: BackgroundTasksHandler | null = null;
  private onUnregisteredHandler: RuntimeUnregisteredHandler | null = null;

  register(provider: AgentRuntimeProvider): Disposer {
    if (this.runtimes.has(provider.kind)) {
      throw new Error(`Runtime kind "${provider.kind}" is already registered`);
    }
    this.runtimes.set(provider.kind, provider);
    try {
      this.bindBackgroundHandler(provider);
      this.bindBackgroundTasksHandler(provider);
    } catch (err) {
      this.unbindBackgroundHandler(provider.kind);
      this.unbindBackgroundTasksHandler(provider.kind);
      this.runtimes.delete(provider.kind);
      try {
        this.onUnregisteredHandler?.(provider.kind);
      } catch {
        // Ignore host rollback errors during failed registration.
      }
      throw err;
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.runtimes.get(provider.kind) === provider) {
        this.unbindBackgroundHandler(provider.kind);
        this.unbindBackgroundTasksHandler(provider.kind);
        this.runtimes.delete(provider.kind);
        try {
          this.onUnregisteredHandler?.(provider.kind);
        } catch {
          // Ignore host cleanup errors during runtime unload/reload.
        }
      }
    };
  }

  /**
   * Binds a host background-turn handler to all currently registered runtimes and any runtimes
   * registered/reloaded in the future. Returns a disposer that detaches all subscriptions.
   */
  setBackgroundTurnHandler(handler: BackgroundTurnHandler): Disposer {
    this.clearAllBackgroundHandlers();
    this.bgHandler = handler;
    for (const provider of this.runtimes.values()) {
      this.bindBackgroundHandler(provider);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.bgHandler === handler) {
        this.bgHandler = null;
        this.clearAllBackgroundHandlers();
      }
    };
  }

  /**
   * Binds a host background-tasks handler to all currently registered runtimes and any runtimes
   * registered/reloaded in the future. Also notifies `onUnregistered` when a runtime unloads.
   */
  setBackgroundTasksHandler(
    handler: BackgroundTasksHandler,
    onUnregistered?: RuntimeUnregisteredHandler,
  ): Disposer {
    this.clearAllBackgroundTaskHandlers();
    this.bgTasksHandler = handler;
    this.onUnregisteredHandler = onUnregistered ?? null;
    for (const provider of this.runtimes.values()) {
      this.bindBackgroundTasksHandler(provider);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.bgTasksHandler === handler) {
        this.bgTasksHandler = null;
        this.onUnregisteredHandler = null;
        this.clearAllBackgroundTaskHandlers();
      }
    };
  }

  private bindBackgroundHandler(provider: AgentRuntimeProvider): void {
    if (!this.bgHandler || !provider.onBackgroundTurn) return;
    this.unbindBackgroundHandler(provider.kind);
    const handler = this.bgHandler;
    let active = true;
    let rawDispose: Disposer;
    try {
      rawDispose = provider.onBackgroundTurn((sessionKey, options) => {
        if (!active || this.runtimes.get(provider.kind) !== provider) return false;
        return handler(sessionKey, provider.kind, options);
      });
    } catch (err) {
      active = false;
      throw err;
    }
    this.bgDisposers.set(provider.kind, () => {
      active = false;
      rawDispose();
    });
  }

  private unbindBackgroundHandler(kind: string): void {
    const dispose = this.bgDisposers.get(kind);
    if (!dispose) return;
    this.bgDisposers.delete(kind);
    try {
      dispose();
    } catch {
      // Ignore disposer errors during runtime unload/reload.
    }
  }

  private clearAllBackgroundHandlers(): void {
    for (const kind of Array.from(this.bgDisposers.keys())) {
      this.unbindBackgroundHandler(kind);
    }
  }

  private bindBackgroundTasksHandler(provider: AgentRuntimeProvider): void {
    if (!this.bgTasksHandler || !provider.onBackgroundTasks) return;
    this.unbindBackgroundTasksHandler(provider.kind);
    const handler = this.bgTasksHandler;
    let active = true;
    let rawDispose: Disposer;
    try {
      rawDispose = provider.onBackgroundTasks((sessionKey, tasks) => {
        if (!active || this.runtimes.get(provider.kind) !== provider) return;
        handler(sessionKey, provider.kind, tasks);
      });
    } catch (err) {
      active = false;
      throw err;
    }
    this.bgTaskDisposers.set(provider.kind, () => {
      active = false;
      rawDispose();
    });
  }

  private unbindBackgroundTasksHandler(kind: string): void {
    const dispose = this.bgTaskDisposers.get(kind);
    if (!dispose) return;
    this.bgTaskDisposers.delete(kind);
    try {
      dispose();
    } catch {
      // Ignore disposer errors during runtime unload/reload.
    }
  }

  private clearAllBackgroundTaskHandlers(): void {
    for (const kind of Array.from(this.bgTaskDisposers.keys())) {
      this.unbindBackgroundTasksHandler(kind);
    }
  }

  get(kind: string): AgentRuntimeProvider | undefined {
    return this.runtimes.get(kind);
  }

  list(): Array<{ kind: string; displayName: string }> {
    return Array.from(this.runtimes.values())
      .map((r) => ({ kind: r.kind, displayName: r.displayName }))
      .sort((a, b) => a.kind.localeCompare(b.kind));
  }

  async resetIdle(kind: string): Promise<void> {
    const provider = this.runtimes.get(kind);
    if (!provider?.resetIdle) return;
    await provider.resetIdle();
  }

  /**
   * Reclaims all registered runtime providers in parallel within a bounded timeout,
   * decoupled from serial business plugin cleanup during kernel shutdown.
   * Returns true if at least one provider exposed a shutdown hook.
   */
  async shutdownAll(timeoutMs = 1_000): Promise<boolean> {
    const providers = Array.from(this.runtimes.values()).filter(
      (provider): provider is AgentRuntimeProvider & { shutdown: () => Promise<void> } =>
        typeof provider.shutdown === "function",
    );
    if (providers.length === 0) return false;

    const all = Promise.allSettled(providers.map((provider) => provider.shutdown()));
    if (timeoutMs <= 0) {
      await all;
      return true;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return true;
  }
}

export class CommandRegistry {
  private readonly commands = new Map<string, RegisteredSlashCommand>();

  register(command: RegisteredSlashCommand): Disposer {
    const key = command.name.toLowerCase();
    if (isBuiltinSlashCommand(key)) {
      return () => {};
    }
    if (this.commands.has(key)) {
      throw new Error(`Slash command "/${key}" is already registered`);
    }
    this.commands.set(key, { ...command, name: key });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.commands.get(key)?.pluginId === command.pluginId) {
        this.commands.delete(key);
      }
    };
  }

  get(name: string): RegisteredSlashCommand | undefined {
    const key = name.toLowerCase();
    if (isBuiltinSlashCommand(key)) return undefined;
    return this.commands.get(key);
  }

  list(): SlashCommandDescriptor[] {
    return Array.from(this.commands.values())
      .filter((cmd) => !isBuiltinSlashCommand(cmd.name))
      .map(({ execute: _, ...descriptor }) => descriptor)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

/**
 * Aggregates MCP tools registered by kernel and plugins.
 * All tools are enabled by default for every agent unless filtered by `agent.mcpConfig`.
 */
export class McpRegistry {
  private readonly tools = new Map<string, RegisteredMcpTool>();

  register(tool: RegisteredMcpTool): Disposer {
    if (this.tools.has(tool.name)) {
      throw new Error(`MCP tool "${tool.name}" is already registered`);
    }
    this.tools.set(tool.name, tool);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name);
      }
    };
  }

  list(): McpToolDescriptor[] {
    return this.listForAgent();
  }

  listForAgent(agent?: Pick<Agent, "mcpConfig">): McpToolDescriptor[] {
    const all = Array.from(this.tools.values());
    const cfg = agent?.mcpConfig;
    const filtered = !cfg
      ? all
      : all.filter((tool) => {
          if (cfg.disabledPlugins.includes(tool.pluginId)) return false;
          if (cfg.disabledTools.includes(tool.name)) return false;
          if (cfg.allowlist && cfg.allowlist.length > 0) {
            return cfg.allowlist.includes(tool.name);
          }
          return true;
        });

    return filtered
      .map(({ execute: _, ...descriptor }) => descriptor)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): RegisteredMcpTool | undefined {
    return this.tools.get(name);
  }
}
