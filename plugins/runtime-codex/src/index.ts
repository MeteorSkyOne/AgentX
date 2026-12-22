import {
  type AgentProviderLimits,
  type AgentRuntimeProvider,
  definePlugin,
  type ManagedProcess,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { inspectCodexLimits, inspectCodexSkills } from "./inspect.ts";
import { buildCodexArgs, type CodexRuntimeOptions, computeCodexSignature } from "./protocol.ts";
import { type CodexRpcClient, CodexTransportClosedError, getOrCreateCodexRpc } from "./rpc.ts";
import { CodexPersistentSession } from "./session.ts";

const LIMITS_CACHE_TTL_MS = 45_000;

export function createCodexRuntimePlugin(options: CodexRuntimeOptions = {}) {
  const command = options.command?.trim() || "codex";

  return definePlugin({
    manifest: {
      id: "@agentx/plugin-runtime-codex",
      name: "Codex Runtime",
      version: "2.0.0",
      description: "Persistent Codex CLI app-server runtime over JSON-RPC 2.0 stdio",
      inject: { required: ["runtimes"], optional: [] },
      permissions: ["runtime:register"],
      contributes: { runtimes: ["codex"] },
    },
    async setup(ctx) {
      const registry = ctx.service("runtimes");
      const pool = new ProcessPool({
        idleTimeoutMs: options.idleTimeoutMs ?? 30 * 60 * 1000,
      });
      const knownKeys = new Set<string>();
      const limitsCache = new Map<string, { value: AgentProviderLimits; expiresAt: number }>();

      let quiesced = false;
      ctx.onQuiesce(() => {
        quiesced = true;
      });
      ctx.onDrain(async ({ force, signal }) => {
        await pool.drain({ force, signal });
      });

      const provider: AgentRuntimeProvider = {
        kind: "codex",
        displayName: "Codex",
        async startSession(req: StartSessionRequest, signal?: AbortSignal) {
          const config = {
            cmd: [command, ...buildCodexArgs(req, options)],
            cwd: req.workspacePath,
            env: req.env,
            signature: computeCodexSignature(req, options),
          };
          const recycle = (child: ManagedProcess) => pool.remove(req.sessionKey, child);
          // Share a single retry budget across initialize and thread/start or thread/resume.
          let retried = false;
          const connect = async (
            abort?: AbortSignal,
          ): Promise<{ managed: ManagedProcess; rpc: CodexRpcClient }> => {
            if (quiesced) throw new Error("Codex runtime plugin is draining; refusing new session");
            abort?.throwIfAborted();
            knownKeys.add(req.sessionKey);
            const managed = await pool.getOrCreate(req.sessionKey, config);
            const rpc = getOrCreateCodexRpc(managed);
            try {
              await rpc.ensureInitialized(abort, options.initializeTimeoutMs ?? 10_000);
              if (rpc.isClosed) throw rpc.transportError;
              return { managed, rpc };
            } catch (err) {
              if (err instanceof CodexTransportClosedError) return recover(managed, rpc, abort);
              await recycle(managed);
              throw err;
            }
          };
          const recover = async (
            child: ManagedProcess,
            client: CodexRpcClient,
            abort?: AbortSignal,
          ) => {
            await recycle(child);
            abort?.throwIfAborted();
            if (retried || quiesced) throw await client.startupError();
            retried = true;
            child.trace.log("retry before turn");
            return connect(abort);
          };
          const { managed, rpc } = await connect(signal);
          const prev = req.freshContext ? "" : req.previousSessionId?.trim();
          const resumedThreadId = prev && !prev.startsWith("codex:") ? prev : undefined;
          return new CodexPersistentSession(managed, rpc, {
            req,
            fallbackSessionId: resumedThreadId || `codex:${req.sessionKey}`,
            resumedThreadId,
            interruptTimeoutMs: options.interruptTimeoutMs ?? 1_500,
            steerTimeoutMs: options.steerTimeoutMs ?? 10_000,
            goalContinuationGraceMs: options.goalContinuationGraceMs ?? 90_000,
            onRecycle: recycle,
            recover,
          });
        },
        async shutdown() {
          limitsCache.clear();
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
          const result = await inspectCodexLimits(command, agent, signal);
          limitsCache.set(cacheKey, { value: result, expiresAt: Date.now() + LIMITS_CACHE_TTL_MS });
          return result;
        },
        listSkills: ({ agent, workspace, configWorkspace }) =>
          inspectCodexSkills(agent, workspace, configWorkspace),
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => () => pool.shutdown());
    },
  });
}

export * from "./protocol.ts";
export * from "./rpc.ts";
export * from "./session.ts";
export default createCodexRuntimePlugin();
