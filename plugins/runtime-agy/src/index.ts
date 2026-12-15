import {
  type AgentProviderLimits,
  type AgentRuntimeProvider,
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  type BackgroundTurnOfferOptions,
  definePlugin,
  type ManagedProcess,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import {
  type AgyBrainMonitor,
  getExistingAgyBrainMonitor,
  getOrAttachAgyBrainMonitor,
} from "./brain-monitor.ts";
import { inspectAgyLimits, inspectAgySkills } from "./inspect.ts";
import {
  type AgyRuntimeOptions,
  buildAgyArgs,
  computeAgySignature,
  encodeAgyProviderSessionId,
  usablePreviousAgySessionId,
} from "./protocol.ts";
import { getOrCreateAgyRpc } from "./rpc.ts";
import { AgyPersistentSession } from "./session.ts";
import { resolveAgyAppDataDir } from "./tasks-parse.ts";
import { stopAgyShellTaskProcess } from "./tasks-proc.ts";

export * from "./brain-monitor.ts";
export * from "./model.ts";
export * from "./permissions.ts";
export * from "./prepare.ts";
export * from "./protocol.ts";
export * from "./reconcile.ts";
export * from "./rpc.ts";
export * from "./session.ts";
export * from "./tasks.ts";
export * from "./tasks-parse.ts";
export * from "./tasks-proc.ts";
export * from "./updates.ts";

const LIMITS_CACHE_TTL_MS = 45_000;

export function createAgyRuntimePlugin(options: AgyRuntimeOptions = {}) {
  const command = options.command?.trim() || "agy";
  const idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60_000;
  const interruptTimeoutMs = options.interruptTimeoutMs ?? 5_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 90_000;
  const closeSessionTimeoutMs = options.closeSessionTimeoutMs ?? 3_000;

  return definePlugin({
    manifest: {
      id: "@agentx/plugin-runtime-agy",
      name: "Antigravity Runtime",
      version: "2.0.0",
      description: "Persistent Antigravity CLI (`agy acp`) runtime plugin over JSON-RPC 2.0 stdio",
      inject: { required: ["runtimes"], optional: [] },
      permissions: ["runtime:register"],
      contributes: { runtimes: ["agy"] },
    },
    async setup(ctx) {
      const registry = ctx.service("runtimes");
      const pool = new ProcessPool({ idleTimeoutMs });
      const knownKeys = new Set<string>();
      const activeMonitors = new Set<AgyBrainMonitor>();
      const limitsCache = new Map<string, { value: AgentProviderLimits; expiresAt: number }>();

      let quiesced = false;
      let bgHandler:
        | ((sessionKey: string, options?: BackgroundTurnOfferOptions) => boolean)
        | null = null;
      let bgTasksHandler: ((sessionKey: string, tasks: BackgroundTask[]) => void) | null = null;

      const offerBackgroundTurn = (owner: ManagedProcess, sessionKey: string): boolean => {
        if (!owner.isAlive) return false;
        const current = pool.get(sessionKey);
        if (current && current !== owner) return false;
        if (quiesced || !bgHandler) return false;
        return bgHandler(sessionKey);
      };

      const reportBackgroundTasks = (
        owner: ManagedProcess,
        sessionKey: string,
        tasks: BackgroundTask[],
      ): void => {
        const current = pool.get(sessionKey);
        if (current && current !== owner) return;
        if (quiesced || !bgTasksHandler) return;
        bgTasksHandler(sessionKey, tasks);
      };

      const bindBrainMonitor = (
        managed: ManagedProcess,
        key: string,
        req: StartSessionRequest,
        mergedEnv: Record<string, string>,
      ): AgyBrainMonitor => {
        const appDataDir = resolveAgyAppDataDir(
          mergedEnv,
          options.extraArgs ?? [],
          options.appDataDir,
        );
        const { monitor, attached } = getOrAttachAgyBrainMonitor(managed, {
          sessionKey: key,
          agentId: req.agentId,
          appDataDir,
          pollIntervalMs: options.brainPollIntervalMs,
          claimTimeoutMs: options.backgroundTurnClaimTimeoutMs,
          offerBackgroundTurn: (sessionKey) => offerBackgroundTurn(managed, sessionKey),
          onTouch: () => managed.touch(),
          report: (sessionKey, tasks) => reportBackgroundTasks(managed, sessionKey, tasks),
        });
        if (attached) {
          activeMonitors.add(monitor);
          // Clear any stale task list carried over from a recycled process under the same key.
          reportBackgroundTasks(managed, key, []);
          void managed.proc.exited.then(() => {
            monitor.processExited();
            monitor.dispose();
            activeMonitors.delete(monitor);
          });
        }
        return monitor;
      };

      const disposeAllMonitors = (): void => {
        for (const mon of Array.from(activeMonitors)) {
          mon.dispose();
        }
        activeMonitors.clear();
      };

      ctx.onQuiesce(() => {
        quiesced = true;
      });
      ctx.onDrain(async ({ force, signal }) => {
        await pool.drain({ force, signal });
      });

      const provider: AgentRuntimeProvider = {
        kind: "agy",
        displayName: "Antigravity",
        onBackgroundTurn(handler) {
          bgHandler = handler;
          return () => {
            if (bgHandler === handler) bgHandler = null;
          };
        },
        abandonBackgroundTurn(sessionKey) {
          const managed = pool.get(sessionKey);
          if (managed) {
            getExistingAgyBrainMonitor(managed)?.abandonUnadoptedClaim();
          }
        },
        onBackgroundTasks(handler) {
          bgTasksHandler = handler;
          return () => {
            if (bgTasksHandler === handler) bgTasksHandler = null;
          };
        },
        async readBackgroundTaskOutput(sessionKey, taskId) {
          const managed = pool.get(sessionKey);
          if (!managed?.isAlive) throw new BackgroundTaskNotFoundError();
          const monitor = getExistingAgyBrainMonitor(managed);
          if (!monitor) throw new BackgroundTaskNotFoundError();
          return monitor.registry.readOutput(taskId);
        },
        async stopBackgroundTask(sessionKey, taskId, signal) {
          const managed = pool.get(sessionKey);
          if (!managed?.isAlive) {
            throw new BackgroundTaskNotFoundError("No running background task");
          }
          const monitor = getExistingAgyBrainMonitor(managed);
          const info = monitor?.registry.getRunningTaskInfo(taskId);
          if (!monitor || !info) {
            throw new BackgroundTaskNotFoundError("No running background task");
          }
          if (info.kind === "shell") {
            if (info.commandLine) {
              await stopAgyShellTaskProcess(managed.pid, info.commandLine, signal);
            }
            monitor.registry.markStopped(taskId, "Stopped by user.");
            return;
          }
          // Schedules (`monitor`) and subagents (`agent`) run inside `agy acp` with no per-task
          // ACP cancel RPC. Terminate child shells first, mark stopped, and recycle the process.
          for (const shellCmd of monitor.registry.runningShellCommands()) {
            await stopAgyShellTaskProcess(managed.pid, shellCmd, signal);
          }
          monitor.registry.markAllStopped("Stopped by user.");
          monitor.dispose();
          activeMonitors.delete(monitor);
          await pool.remove(sessionKey, managed);
        },
        async startSession(req: StartSessionRequest, signal?: AbortSignal) {
          if (quiesced) {
            throw new Error("Antigravity runtime plugin is draining; refusing new session");
          }
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error("Antigravity startSession aborted");
          }
          const key = req.sessionKey || req.agentId;
          knownKeys.add(key);
          const prevRawSessionId = req.freshContext
            ? ""
            : usablePreviousAgySessionId(req.previousSessionId, req.workspacePath);
          const signature = computeAgySignature(req, options);
          const args = buildAgyArgs(req, options);
          const mergedEnv = {
            ...(options.env ?? {}),
            ...req.env,
          };

          const managed = await pool.getOrCreate(key, {
            cmd: [command, ...args],
            cwd: req.workspacePath,
            env: mergedEnv,
            signature,
          });

          const rpc = getOrCreateAgyRpc(managed);
          const monitor = bindBrainMonitor(managed, key, req, mergedEnv);
          const wasInitialized = rpc.isInitialized;
          try {
            await rpc.ensureInitialized(signal, startupTimeoutMs);
          } catch (err) {
            monitor.processExited();
            monitor.dispose();
            activeMonitors.delete(monitor);
            await pool.remove(key, managed).catch(() => {});
            const detail = rpc.stderrText ? `: ${rpc.stderrText}` : "";
            throw new Error(
              `agy acp failed to initialize${detail}${err instanceof Error ? ` (${err.message})` : ""}`,
            );
          }

          const providerSessionId = prevRawSessionId
            ? encodeAgyProviderSessionId(prevRawSessionId, req.workspacePath)
            : `agy:${key}`;

          return new AgyPersistentSession(managed, rpc, {
            req,
            runtimeOptions: options,
            providerSessionId,
            desiredRawSessionId: prevRawSessionId,
            needsNewSession:
              wasInitialized && (Boolean(req.freshContext) || prevRawSessionId === ""),
            startupTimeoutMs,
            interruptTimeoutMs,
            closeSessionTimeoutMs,
            monitor,
            onRecycle: async () => {
              monitor.processExited();
              monitor.dispose();
              activeMonitors.delete(monitor);
              await pool.remove(key, managed);
            },
          });
        },
        async shutdown() {
          limitsCache.clear();
          disposeAllMonitors();
          await pool.shutdown();
        },
        async resetIdle() {
          for (const key of Array.from(knownKeys)) {
            const proc = pool.get(key);
            if (!proc?.isAlive) {
              knownKeys.delete(key);
              continue;
            }
            if (!proc.isBusy && !proc.hasPendingBackgroundClaim) {
              const mon = getExistingAgyBrainMonitor(proc);
              if (mon) {
                mon.processExited();
                mon.dispose();
                activeMonitors.delete(mon);
              }
              await pool.remove(key, proc);
              knownKeys.delete(key);
            }
          }
        },
        async getLimits({ agent, force, signal }) {
          const cacheKey = `${agent.id}:${agent.updatedAt}`;
          if (!force) {
            const hit = limitsCache.get(cacheKey);
            if (hit && Date.now() < hit.expiresAt) return hit.value;
          }
          const result = await inspectAgyLimits(command, agent, signal);
          limitsCache.set(cacheKey, { value: result, expiresAt: Date.now() + LIMITS_CACHE_TTL_MS });
          return result;
        },
        listSkills: ({ agent, workspace, configWorkspace }) =>
          inspectAgySkills(agent, workspace, configWorkspace),
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => async () => {
        disposeAllMonitors();
        await pool.shutdown();
      });
    },
  });
}

export default createAgyRuntimePlugin();
