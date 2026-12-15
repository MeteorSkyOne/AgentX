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
import { abandonPendingClaudeBackgroundTurn, DetachedBackgroundQueue } from "./background.ts";
import { inspectClaudeLimits, inspectClaudeSkills } from "./inspect.ts";
import {
  buildClaudeArgs,
  type ClaudeRuntimeOptions,
  computeClaudeSignature,
  encodeClaudeStopTaskRequest,
} from "./protocol.ts";
import { ClaudePersistentSession } from "./session.ts";
import { getExistingClaudeTaskRegistry, getOrAttachClaudeTaskRegistry } from "./tasks.ts";

const LIMITS_CACHE_TTL_MS = 45_000;

export function createClaudeRuntimePlugin(options: ClaudeRuntimeOptions = {}) {
  const command = options.command?.trim() || "claude";

  return definePlugin({
    manifest: {
      id: "@agentx/plugin-runtime-claude",
      name: "Claude Code Runtime",
      version: "2.0.0",
      description: "Persistent Claude Code CLI runtime over stream-json stdio",
      inject: { required: ["runtimes"], optional: [] },
      permissions: ["runtime:register"],
      contributes: { runtimes: ["claude"] },
    },
    async setup(ctx) {
      const registry = ctx.service("runtimes");
      const pool = new ProcessPool({
        idleTimeoutMs: options.idleTimeoutMs ?? 30 * 60 * 1000,
      });
      const knownKeys = new Set<string>();
      const limitsCache = new Map<string, { value: AgentProviderLimits; expiresAt: number }>();

      let quiesced = false;
      let bgHandler:
        | ((sessionKey: string, options?: BackgroundTurnOfferOptions) => boolean)
        | null = null;
      let bgTasksHandler: ((sessionKey: string, tasks: BackgroundTask[]) => void) | null = null;
      const detachedTurns = new DetachedBackgroundQueue();
      ctx.onQuiesce(() => {
        quiesced = true;
        detachedTurns.clearAll();
      });
      ctx.onDrain(async ({ force, signal }) => {
        await pool.drain({ force, signal });
      });

      const offerBackgroundTurn = (
        sessionKey: string,
        offerOptions?: BackgroundTurnOfferOptions,
      ): boolean => {
        if (quiesced || !bgHandler) return false;
        return bgHandler(sessionKey, offerOptions);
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

      const bindTaskRegistry = (managed: ManagedProcess, req: StartSessionRequest): void => {
        const { registry, attached } = getOrAttachClaudeTaskRegistry(managed, {
          sessionKey: req.sessionKey,
          agentId: req.agentId,
          workspacePath: req.workspacePath,
          env: req.env,
          report: (key, tasks) => reportBackgroundTasks(managed, key, tasks),
        });
        if (attached) {
          // A newly spawned process starts with zero live tasks; clear any stale task state left
          // over from a previous process recycled under the same sessionKey.
          reportBackgroundTasks(managed, req.sessionKey, []);
          void managed.proc.exited.then(() => registry.processExited());
        }
      };

      const provider: AgentRuntimeProvider = {
        kind: "claude",
        displayName: "Claude Code",
        onBackgroundTurn(handler) {
          bgHandler = handler;
          return () => {
            if (bgHandler === handler) bgHandler = null;
          };
        },
        onBackgroundTasks(handler) {
          bgTasksHandler = handler;
          return () => {
            if (bgTasksHandler === handler) bgTasksHandler = null;
          };
        },
        abandonBackgroundTurn(sessionKey) {
          detachedTurns.clearKey(sessionKey);
          const managed = pool.get(sessionKey);
          if (managed) abandonPendingClaudeBackgroundTurn(managed);
        },
        async stopBackgroundTask(sessionKey, taskId, signal) {
          const managed = pool.get(sessionKey);
          if (!managed?.isAlive) {
            throw new BackgroundTaskNotFoundError("No running background task");
          }
          const registry = getExistingClaudeTaskRegistry(managed);
          if (!registry?.hasRunningTask(taskId)) {
            throw new BackgroundTaskNotFoundError("No running background task");
          }
          const reqId = `stop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const stopPromise = registry.beginStop(reqId, taskId, signal);
          try {
            managed.proc.stdin.write(encodeClaudeStopTaskRequest(reqId, taskId));
            await managed.proc.stdin.flush();
          } catch (err) {
            registry.cancelPendingStop(reqId);
            stopPromise.catch(() => {});
            if (!managed.isAlive) {
              registry.processExited();
              throw new BackgroundTaskNotFoundError("No running background task");
            }
            throw err;
          }
          await stopPromise;
        },
        async readBackgroundTaskOutput(sessionKey, taskId) {
          const managed = pool.get(sessionKey);
          if (!managed?.isAlive) {
            throw new BackgroundTaskNotFoundError();
          }
          const registry = getExistingClaudeTaskRegistry(managed);
          if (!registry) {
            throw new BackgroundTaskNotFoundError();
          }
          return registry.readOutput(taskId);
        },
        async startSession(req: StartSessionRequest, signal?: AbortSignal) {
          if (quiesced) {
            throw new Error("Claude runtime plugin is draining; refusing new session");
          }
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error("Claude startSession aborted");
          }
          if (req.freshContext) {
            detachedTurns.clearKey(req.sessionKey);
            const existing = pool.get(req.sessionKey);
            if (existing) {
              getExistingClaudeTaskRegistry(existing)?.processExited();
              await pool.remove(req.sessionKey, existing);
            }
            if (signal?.aborted) {
              throw signal.reason instanceof Error
                ? signal.reason
                : new Error("Claude startSession aborted");
            }
          }
          const args = buildClaudeArgs(req, options);
          const signature = computeClaudeSignature(req);
          knownKeys.add(req.sessionKey);
          const acquireManaged = async () => {
            const proc = await pool.getOrCreate(req.sessionKey, {
              cmd: [command, ...args],
              cwd: req.workspacePath,
              env: req.env,
              signature,
            });
            bindTaskRegistry(proc, req);
            return proc;
          };
          const managed = await acquireManaged();
          const prev = req.freshContext ? "" : req.previousSessionId?.trim();
          const resumedWithId = prev && !prev.startsWith("claude:") ? prev : undefined;
          const requestedMode = req.permissionMode.trim();
          const isPlan = requestedMode.toLowerCase() === "plan";
          const baseMode = req.yoloMode
            ? "bypassPermissions"
            : options.permissionMode?.trim() || "acceptEdits";
          const modeOverride = isPlan || !req.yoloMode ? requestedMode : "";
          return new ClaudePersistentSession(managed, {
            fallbackSessionId: resumedWithId || `claude:${req.sessionKey}`,
            resumedSessionId: resumedWithId,
            planMode: isPlan,
            baseMode,
            modeOverride,
            interruptTimeoutMs: options.interruptTimeoutMs ?? 1_500,
            backgroundTurnClaimTimeoutMs: options.backgroundTurnClaimTimeoutMs ?? 30_000,
            offerBackgroundTurn,
            detachedTurns,
            onRecycle: async (proc) => {
              getExistingClaudeTaskRegistry(proc)?.processExited();
              await pool.remove(req.sessionKey, proc);
            },
            reacquireManaged: acquireManaged,
          });
        },
        async shutdown() {
          limitsCache.clear();
          detachedTurns.clearAll();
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
              detachedTurns.clearKey(key);
              getExistingClaudeTaskRegistry(proc)?.processExited();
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
          const result = await inspectClaudeLimits(command, agent, signal);
          limitsCache.set(cacheKey, { value: result, expiresAt: Date.now() + LIMITS_CACHE_TTL_MS });
          return result;
        },
        listSkills: ({ agent, workspace, configWorkspace }) =>
          inspectClaudeSkills(agent, workspace, configWorkspace),
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => () => pool.shutdown());
    },
  });
}

export * from "./protocol.ts";
export default createClaudeRuntimePlugin();
