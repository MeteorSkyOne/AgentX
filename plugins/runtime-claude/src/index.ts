import {
  type AgentRuntimeProvider,
  type BackgroundTurnOfferOptions,
  definePlugin,
  ProcessPool,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { abandonPendingClaudeBackgroundTurn, DetachedBackgroundQueue } from "./background.ts";
import { buildClaudeArgs, type ClaudeRuntimeOptions, computeClaudeSignature } from "./protocol.ts";
import { ClaudePersistentSession } from "./session.ts";

export function createClaudeRuntimePlugin(options: ClaudeRuntimeOptions = {}) {
  const command = options.command ?? "claude";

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

      let quiesced = false;
      let bgHandler:
        | ((sessionKey: string, options?: BackgroundTurnOfferOptions) => boolean)
        | null = null;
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

      const provider: AgentRuntimeProvider = {
        kind: "claude",
        displayName: "Claude Code",
        onBackgroundTurn(handler) {
          bgHandler = handler;
          return () => {
            if (bgHandler === handler) bgHandler = null;
          };
        },
        abandonBackgroundTurn(sessionKey) {
          detachedTurns.clearKey(sessionKey);
          const managed = pool.get(sessionKey);
          if (managed) abandonPendingClaudeBackgroundTurn(managed);
        },
        async startSession(req: StartSessionRequest) {
          if (quiesced) {
            throw new Error("Claude runtime plugin is draining; refusing new session");
          }
          const args = buildClaudeArgs(req, options);
          const signature = computeClaudeSignature(req);
          const acquireManaged = () =>
            pool.getOrCreate(req.sessionKey, {
              cmd: [command, ...args],
              cwd: req.workspacePath,
              env: req.env,
              signature,
            });
          const managed = await acquireManaged();
          const prev = req.previousSessionId?.trim();
          const resumedWithId = prev && !prev.startsWith("claude:") ? prev : undefined;
          return new ClaudePersistentSession(managed, {
            fallbackSessionId: resumedWithId || `claude:${req.sessionKey}`,
            resumedSessionId: resumedWithId,
            interruptTimeoutMs: options.interruptTimeoutMs ?? 1_500,
            backgroundTurnClaimTimeoutMs: options.backgroundTurnClaimTimeoutMs ?? 30_000,
            offerBackgroundTurn,
            detachedTurns,
            onRecycle: (proc) => pool.remove(req.sessionKey, proc),
            reacquireManaged: acquireManaged,
          });
        },
        async shutdown() {
          detachedTurns.clearAll();
          await pool.shutdown();
        },
      };

      await ctx.effect(() => registry.register(provider));
      await ctx.effect(() => () => pool.shutdown());
    },
  });
}

export * from "./protocol.ts";
export default createClaudeRuntimePlugin();
