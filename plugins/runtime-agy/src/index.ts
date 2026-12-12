import {
  type AgentRuntimeProvider,
  definePlugin,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import {
  type AgyRuntimeOptions,
  buildAgyArgs,
  computeAgySignature,
  encodeAgyProviderSessionId,
  usablePreviousAgySessionId,
} from "./protocol.ts";
import { getOrCreateAgyRpc } from "./rpc.ts";
import { AgyPersistentSession } from "./session.ts";

export * from "./model.ts";
export * from "./permissions.ts";
export * from "./prepare.ts";
export * from "./protocol.ts";
export * from "./reconcile.ts";
export * from "./rpc.ts";
export * from "./session.ts";
export * from "./updates.ts";

export function createAgyRuntimePlugin(options: AgyRuntimeOptions = {}) {
  const command = options.command ?? "agy";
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

      let quiesced = false;
      ctx.onQuiesce(() => {
        quiesced = true;
      });
      ctx.onDrain(async ({ force, signal }) => {
        await pool.drain({ force, signal });
      });

      const provider: AgentRuntimeProvider = {
        kind: "agy",
        displayName: "Antigravity",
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
          const prevRawSessionId = req.freshContext
            ? ""
            : usablePreviousAgySessionId(req.previousSessionId, req.workspacePath);
          const signature = computeAgySignature(req, options);
          const args = buildAgyArgs(req, options);

          const managed = await pool.getOrCreate(key, {
            cmd: [command, ...args],
            cwd: req.workspacePath,
            env: {
              ...(options.env ?? {}),
              ...req.env,
            },
            signature,
          });

          const rpc = getOrCreateAgyRpc(managed);
          const wasInitialized = rpc.isInitialized;
          try {
            await rpc.ensureInitialized(signal, startupTimeoutMs);
          } catch (err) {
            await pool.remove(key).catch(() => {});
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
            onRecycle: () => pool.remove(key),
          });
        },
        shutdown: () => pool.shutdown(),
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => async () => {
        await pool.shutdown();
      });
    },
  });
}

export default createAgyRuntimePlugin();
