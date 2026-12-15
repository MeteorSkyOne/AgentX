import {
  type AgentRuntimeProvider,
  definePlugin,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { inspectCodexLimits, inspectCodexSkills } from "./inspect.ts";
import { buildCodexArgs, type CodexRuntimeOptions, computeCodexSignature } from "./protocol.ts";
import { getOrCreateCodexRpc } from "./rpc.ts";
import { CodexPersistentSession } from "./session.ts";

export function createCodexRuntimePlugin(options: CodexRuntimeOptions = {}) {
  const command = options.command ?? "codex";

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
          if (quiesced) {
            throw new Error("Codex runtime plugin is draining; refusing new session");
          }
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error("Codex startSession aborted");
          }
          const args = buildCodexArgs(req, options);
          const signature = computeCodexSignature(req, options);
          const managed = await pool.getOrCreate(req.sessionKey, {
            cmd: [command, ...args],
            cwd: req.workspacePath,
            env: req.env,
            signature,
          });
          const rpc = getOrCreateCodexRpc(managed);
          try {
            await rpc.ensureInitialized(signal, options.initializeTimeoutMs ?? 10_000);
          } catch (err) {
            await pool.remove(req.sessionKey);
            throw err;
          }

          const prev = req.freshContext ? "" : req.previousSessionId?.trim();
          const resumedThreadId = prev && !prev.startsWith("codex:") ? prev : undefined;
          return new CodexPersistentSession(managed, rpc, {
            req,
            fallbackSessionId: resumedThreadId || `codex:${req.sessionKey}`,
            resumedThreadId,
            interruptTimeoutMs: options.interruptTimeoutMs ?? 1_500,
            steerTimeoutMs: options.steerTimeoutMs ?? 10_000,
            goalContinuationGraceMs: options.goalContinuationGraceMs ?? 90_000,
            onRecycle: () => pool.remove(req.sessionKey),
          });
        },
        async shutdown() {
          await pool.shutdown();
        },
        getLimits: ({ agent, signal }) => inspectCodexLimits(command, agent, signal),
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
