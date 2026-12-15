import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRuntimeProvider,
  definePlugin,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { ensurePiExtensionFile } from "./extension-source.ts";
import { inspectPiLimits, inspectPiSkills } from "./inspect.ts";
import {
  buildPiArgs,
  computePiSignature,
  encodePiProviderSessionId,
  newPiSessionId,
  type PiRuntimeOptions,
  usablePreviousPiSessionId,
} from "./protocol.ts";
import { getOrCreatePiRpc } from "./rpc.ts";
import { PiPersistentSession } from "./session.ts";

export * from "./events.ts";
export * from "./extension-source.ts";
export * from "./model.ts";
export * from "./prepare.ts";
export * from "./protocol.ts";
export * from "./rpc.ts";
export * from "./session.ts";
export * from "./subagents.ts";
export * from "./usage.ts";

function resolveExtensionDir(options: PiRuntimeOptions): string {
  if (options.extensionDir !== undefined) return options.extensionDir;
  if (options.prefixArgs?.length) return "";
  const base = process.env.AGENTX_DATA_DIR?.trim() || tmpdir();
  return join(base, "agentx-pi-extension");
}

export function createPiRuntimePlugin(options: PiRuntimeOptions = {}) {
  const command = options.command ?? "pi";
  const idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60_000;
  const interruptTimeoutMs = options.interruptTimeoutMs ?? 5_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const statsTimeoutMs = options.statsTimeoutMs ?? 5_000;
  const steerTimeoutMs = options.steerTimeoutMs ?? 10_000;

  return definePlugin({
    manifest: {
      id: "@agentx/plugin-runtime-pi",
      name: "Pi Runtime",
      version: "2.0.0",
      description: "Persistent pi CLI (--mode rpc) runtime plugin over JSONL stdio",
      inject: { required: ["runtimes"], optional: [] },
      permissions: ["runtime:register"],
      contributes: { runtimes: ["pi"] },
    },
    async setup(ctx) {
      const registry = ctx.service("runtimes");
      const pool = new ProcessPool({ idleTimeoutMs });
      const resolvedExtDir = resolveExtensionDir(options);
      const extensionPath = resolvedExtDir ? ensurePiExtensionFile(resolvedExtDir) : "";

      let quiesced = false;
      ctx.onQuiesce(() => {
        quiesced = true;
      });
      ctx.onDrain(async ({ force, signal }) => {
        await pool.drain({ force, signal });
      });

      const provider: AgentRuntimeProvider = {
        kind: "pi",
        displayName: "Pi",
        async startSession(req: StartSessionRequest, signal?: AbortSignal) {
          if (quiesced) {
            throw new Error("Pi runtime plugin is draining; refusing new session");
          }
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error("Pi startSession aborted");
          }
          const key = req.sessionKey || req.agentId;
          const prevSessionId = req.freshContext
            ? ""
            : usablePreviousPiSessionId(req.previousSessionId, req.workspacePath);
          const startSessionId = prevSessionId || newPiSessionId();
          const signature = computePiSignature(req, options, extensionPath);
          const args = buildPiArgs(req, startSessionId, options, extensionPath);

          const managed = await pool.getOrCreate(key, {
            cmd: [command, ...args],
            cwd: req.workspacePath,
            env: {
              PI_SKIP_VERSION_CHECK: "1",
              ...(options.env ?? {}),
              ...req.env,
            },
            signature,
          });

          const rpc = getOrCreatePiRpc(managed);
          const wasAlreadyReady = rpc.isReady;
          try {
            await rpc.ensureReady(signal, startupTimeoutMs);
          } catch (err) {
            await pool.remove(key).catch(() => {});
            const detail = rpc.stderrText ? `: ${rpc.stderrText}` : "";
            throw new Error(
              `pi failed to start${detail}${err instanceof Error ? ` (${err.message})` : ""}`,
            );
          }

          const effectiveRawSessionId = !wasAlreadyReady
            ? rpc.sessionId || startSessionId
            : prevSessionId || rpc.sessionId || startSessionId;

          return new PiPersistentSession(managed, rpc, {
            req,
            sessionId: encodePiProviderSessionId(effectiveRawSessionId, req.workspacePath),
            needsNewSession: wasAlreadyReady && (Boolean(req.freshContext) || prevSessionId === ""),
            extensionEnabled: Boolean(extensionPath),
            interruptTimeoutMs,
            statsTimeoutMs,
            steerTimeoutMs,
            onRecycle: () => pool.remove(key),
          });
        },
        shutdown: () => pool.shutdown(),
        getLimits: ({ agent }) => inspectPiLimits(agent),
        listSkills: ({ agent, workspace, configWorkspace }) =>
          inspectPiSkills(agent, workspace, configWorkspace),
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => async () => {
        await pool.shutdown();
      });
    },
  });
}

export default createPiRuntimePlugin();
