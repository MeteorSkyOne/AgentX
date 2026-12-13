import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { PluginContext, PluginDefinition } from "@agentx/core";
import {
  KernelEventMapSchema,
  type KernelEventType,
  type PluginManifest,
  PluginManifestSchema,
} from "@agentx/protocol";
import { dispatchHostRpcCall, handleHostLogNotification } from "./host-api.ts";
import { registerBridgedHttpRoutes } from "./http-bridge.ts";
import {
  BRIDGE_PROTOCOL_VERSION,
  BridgeCommandResultSchema,
  BridgeHookResultSchema,
  BridgeInitializeResultSchema,
  type BridgeProcessTrackerLike,
  buildBridgeChildEnv,
  DEFAULT_BRIDGE_GRACEFUL_KILL_MS,
  DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS,
  DEFAULT_BRIDGE_STARTUP_TIMEOUT_MS,
  redactBridgeSecrets,
} from "./protocol.ts";
import { OutOfProcessTransport } from "./transport.ts";

export interface OutOfProcessPluginOptions {
  /** Base plugin directory; confines relative `cwd` and serves as default working directory. */
  pluginDir?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  gracefulKillTimeoutMs?: number;
  hostEnv?: NodeJS.ProcessEnv;
  /** Optional CLI/host startup cancellation signal propagated into `plugin/initialize`. */
  startupSignal?: AbortSignal;
  /** Optional per-invocation detached process group tracker for CLI safety-net cleanup. */
  processTracker?: BridgeProcessTrackerLike;
}

function combineAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!secondary) return { signal: primary, cleanup: () => {} };
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  if (primary.aborted || secondary.aborted) {
    ctrl.abort();
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  primary.addEventListener("abort", abort, { once: true });
  secondary.addEventListener("abort", abort, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      primary.removeEventListener("abort", abort);
      secondary.removeEventListener("abort", abort);
    },
  };
}

const KNOWN_KERNEL_EVENTS = new Set<string>(Object.keys(KernelEventMapSchema));

function resolveConfinedCwd(
  pluginDir: string | undefined,
  requestedCwd: string | undefined,
): string | undefined {
  if (!pluginDir) return requestedCwd;
  const canonicalRoot = existsSync(pluginDir) ? realpathSync(pluginDir) : resolve(pluginDir);
  if (!requestedCwd) return canonicalRoot;
  const candidate = isAbsolute(requestedCwd) ? requestedCwd : resolve(canonicalRoot, requestedCwd);
  const canonicalCandidate = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate);
  const rel = relative(canonicalRoot, canonicalCandidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Out-of-process plugin cwd "${requestedCwd}" escapes plugin directory "${pluginDir}"`,
    );
  }
  return canonicalCandidate;
}

/**
 * Wraps an out-of-process plugin manifest (`mode: "out-of-process"`) into a first-class
 * `@agentx/core` `PluginDefinition` bridged over bidirectional NDJSON JSON-RPC 2.0 stdio.
 *
 * All registered capabilities (slash commands, MCP tools, hooks, event subscriptions,
 * HTTP routes, and the child process group itself) are bound via `ctx.effect(...)` so
 * stop, reload, drain, or startup failure unwinds cleanly in LIFO order with zero leaks.
 */
export function createOutOfProcessPlugin(
  rawManifest: PluginManifest,
  options: OutOfProcessPluginOptions = {},
): PluginDefinition<Record<string, unknown>> {
  const manifest = PluginManifestSchema.parse(rawManifest);
  if (manifest.mode !== "out-of-process" || !manifest.process) {
    throw new Error(
      `Plugin "${manifest.id}" must declare mode "out-of-process" and a valid process config`,
    );
  }
  const procCfg = manifest.process;

  return {
    manifest,
    async setup(ctx: PluginContext<Record<string, unknown>>) {
      if (options.startupSignal?.aborted || ctx.signal.aborted) {
        throw new Error(`Out-of-process plugin "${ctx.pluginId}" startup cancelled`);
      }
      const cwd = resolveConfinedCwd(options.pluginDir, procCfg.cwd);
      const env = buildBridgeChildEnv(procCfg.env, options.hostEnv);
      const secretsToRedact = procCfg.env ? Object.values(procCfg.env) : [];
      const startupTimeoutMs =
        options.startupTimeoutMs ?? procCfg.startupTimeoutMs ?? DEFAULT_BRIDGE_STARTUP_TIMEOUT_MS;
      const requestTimeoutMs =
        options.requestTimeoutMs ?? procCfg.requestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
      const gracefulKillTimeoutMs =
        options.gracefulKillTimeoutMs ??
        procCfg.gracefulKillTimeoutMs ??
        DEFAULT_BRIDGE_GRACEFUL_KILL_MS;

      let accepting = true;

      const transport = new OutOfProcessTransport({
        pluginId: ctx.pluginId,
        cmd: [procCfg.command, ...procCfg.args],
        cwd,
        env,
        secretsToRedact,
        defaultRequestTimeoutMs: requestTimeoutMs,
        gracefulKillTimeoutMs,
        processTracker: options.processTracker,
        onIncomingRequest: (method, params) =>
          dispatchHostRpcCall(ctx, method, params, secretsToRedact),
        onIncomingNotification: (method, params) => {
          if (method === "host/log") handleHostLogNotification(ctx, params, secretsToRedact);
        },
        onUnexpectedExit: (code, stderrTail) => {
          accepting = false;
          ctx.logger.warn("Out-of-process plugin exited unexpectedly", {
            pluginId: ctx.pluginId,
            code,
            ...(stderrTail ? { stderr: stderrTail } : {}),
          });
          void ctx.reportFault(
            `Out-of-process plugin "${ctx.pluginId}" exited unexpectedly (code ${String(code)})`,
          );
        },
      });

      const shutdownDeadlineOpts = {
        getDeadlineAt: () => ctx.getShutdownDeadlineAt?.(),
        onDeadlineChange: (cb: () => void) => ctx.onShutdownDeadlineChange?.(cb) ?? (() => {}),
      };

      // Register child process teardown FIRST via ctx.effect so LIFO unwinds all
      // capability registrations before shutting down the child (and reaps child on setup failure).
      await ctx.effect(() => {
        transport.start();
        return async () => {
          accepting = false;
          await transport.shutdown("Plugin stopped", shutdownDeadlineOpts);
        };
      });

      ctx.onQuiesce(() => {
        accepting = false;
        transport.notify("plugin/quiesce", {});
      });

      ctx.onDrain(async ({ force, signal }) => {
        accepting = false;
        if (force || signal.aborted) {
          transport.cancelAllPending("Force drain");
          await transport.shutdown("Force drain", shutdownDeadlineOpts);
          return;
        }
        if (transport.isAlive) {
          await transport
            .request("plugin/drain", {}, { timeoutMs: requestTimeoutMs, signal })
            .catch(() => undefined);
        }
        await transport.waitForInFlight(signal);
      });

      const initSignal = combineAbortSignals(ctx.signal, options.startupSignal);
      let rawInit: unknown;
      try {
        rawInit = await transport.request(
          "plugin/initialize",
          {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            pluginId: ctx.pluginId,
            version: manifest.version,
            permissions: manifest.permissions,
            config: ctx.getConfig(),
          },
          { timeoutMs: startupTimeoutMs, signal: initSignal.signal },
        );
      } finally {
        initSignal.cleanup();
      }

      const init = BridgeInitializeResultSchema.parse(rawInit);

      if (init.commands.length > 0) {
        const commands = ctx.service("commands");
        for (const cmd of init.commands) {
          await ctx.effect(() =>
            commands.register({
              name: cmd.name,
              description: cmd.description,
              usage: cmd.usage,
              supportsTargets: cmd.supportsTargets ?? true,
              pluginId: ctx.pluginId,
              execute: async (cmdCtx) => {
                if (!accepting) {
                  throw new Error(`Plugin "${ctx.pluginId}" is draining`);
                }
                const raw = await transport.request("command/execute", {
                  name: cmd.name,
                  context: cmdCtx,
                });
                return BridgeCommandResultSchema.parse(raw);
              },
            }),
          );
        }
      }

      if (init.mcpTools.length > 0) {
        ctx.assertPermission("mcp:register");
        const mcp = ctx.service("mcp");
        for (const tool of init.mcpTools) {
          await ctx.effect(() =>
            mcp.register({
              name: tool.name,
              title: tool.title,
              description: tool.description,
              inputJsonSchema: tool.inputJsonSchema,
              annotations: tool.annotations,
              requiredRole: tool.requiredRole,
              pluginId: ctx.pluginId,
              execute: async (args, execCtx) => {
                if (!accepting) {
                  throw new Error(`Plugin "${ctx.pluginId}" is draining`);
                }
                if (execCtx?.signal?.aborted) {
                  throw execCtx.signal.reason ?? new Error("Request cancelled");
                }
                const serializableContext = execCtx
                  ? {
                      orgId: execCtx.orgId,
                      projectId: execCtx.projectId,
                      agentId: execCtx.agentId,
                      userId: execCtx.userId,
                      userRole: execCtx.userRole,
                      workspaceId: execCtx.workspaceId,
                      workspacePath: execCtx.workspacePath,
                    }
                  : undefined;
                return transport.request(
                  "mcp/callTool",
                  { name: tool.name, arguments: args, context: serializableContext },
                  { signal: execCtx?.signal },
                );
              },
            }),
          );
        }
      }

      if (init.hooks.length > 0) {
        ctx.assertPermission("orchestrator:intercept");
        for (const hook of init.hooks) {
          await ctx.effect(() =>
            ctx.hooks.use(
              hook.name,
              async (payload, control) => {
                if (!accepting) return undefined;
                const raw = await transport.request(
                  "hook/invoke",
                  { name: hook.name, payload },
                  { timeoutMs: hook.timeoutMs ?? 2_500 },
                );
                const parsed = BridgeHookResultSchema.parse(raw);
                if (parsed.action === "abort") {
                  return control.abort(redactBridgeSecrets(parsed.reason, secretsToRedact));
                }
                return parsed.payload as typeof payload;
              },
              {
                priority: hook.priority,
                timeoutMs: hook.timeoutMs,
                onError: hook.onError,
              },
            ),
          );
        }
      }

      if (init.events.length > 0) {
        ctx.assertPermission("events:subscribe");
        for (const eventName of init.events) {
          const forward = (payload: unknown) => {
            if (!accepting || !transport.isAlive) return;
            transport.notify("event/notify", { name: eventName, payload });
          };
          if (KNOWN_KERNEL_EVENTS.has(eventName)) {
            await ctx.effect(() => ctx.events.on(eventName as KernelEventType, forward));
          } else {
            await ctx.effect(() => ctx.events.onCustom(eventName, forward));
          }
        }
      }

      if (init.httpRoutes.length > 0) {
        await registerBridgedHttpRoutes(
          ctx,
          transport,
          init.httpRoutes,
          () => accepting,
          secretsToRedact,
        );
      }

      if (!transport.isAlive) {
        throw new Error(`Out-of-process plugin "${ctx.pluginId}" exited during setup`);
      }
    },
  };
}
