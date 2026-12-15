import type { Message } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  executeSessionAttempt,
  type TerminalEmitter,
  type TurnExecutionOptions,
  type TurnRunnerDeps,
} from "./orchestrator-attempt.ts";
import { type ActiveRun, resolveRunWorkspaces } from "./orchestrator-helpers.ts";

export type { TurnExecutionOptions, TurnRunnerDeps };

export async function runAgentTurn(
  deps: TurnRunnerDeps,
  key: string,
  message: Message,
  member: ResolvedConversationMember,
  activeRun: ActiveRun,
  options: TurnExecutionOptions = {},
): Promise<void> {
  const { engine, chat, runtimes, isDbClosed } = deps;
  const agent = member.agent;
  const { runId, abortController } = activeRun;
  const runTeam = options.team ?? activeRun.team;
  const scope = {
    orgId: message.orgId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
  };

  /** Enforces strict Run-level exactly-once terminal event emission. */
  const emitTerminalOnce: TerminalEmitter = async (eventType, extra = {}) => {
    if (activeRun.terminalEmitted) return false;
    activeRun.terminalEmitted = true;
    activeRun.phase = "finishing";
    activeRun.terminalStatus =
      eventType === "run.completed"
        ? "completed"
        : eventType === "run.canceled"
          ? "canceled"
          : "failed";
    if (eventType === "run.failed") {
      activeRun.terminalError =
        typeof extra.error === "string" && extra.error ? extra.error : "Agent run failed";
    }
    await engine.events.emit(eventType, {
      ...scope,
      runId,
      agentId: agent.id,
      ...(runTeam ? { team: runTeam } : {}),
      ...extra,
    });
    return true;
  };

  try {
    const runtime = runtimes.get(agent.kind);
    if (!runtime) {
      throw new Error(`No runtime registered for agent kind "${agent.kind}"`);
    }

    const { workspacePath, instructionWorkspacePath } = resolveRunWorkspaces(
      chat,
      message.conversationType,
      message.conversationId,
      member,
    );

    const promptCtx = await engine.hooks.run("prompt.beforeBuild", {
      ...scope,
      agentId: agent.id,
      prompt: options.promptOverride ?? message.body,
      systemPrompt: agent.systemPrompt,
    });
    if (abortController.signal.aborted) {
      await emitTerminalOnce("run.canceled");
      return;
    }

    await engine.hooks.run("run.beforeStart", {
      runId,
      agentId: agent.id,
      kind: agent.kind,
      model: agent.model,
    });
    if (abortController.signal.aborted) {
      await emitTerminalOnce("run.canceled");
      return;
    }

    await engine.events.emit("run.started", {
      ...scope,
      runId,
      agentId: agent.id,
      ...(runTeam ? { team: runTeam } : {}),
    });
    if (abortController.signal.aborted) {
      await emitTerminalOnce("run.canceled");
      return;
    }

    let previousSessionId: string | undefined;
    let resetAfterBoundary = false;
    if (options.freshContext) {
      previousSessionId = undefined;
    } else {
      const savedSession = isDbClosed()
        ? null
        : chat.getAgentSession(agent.id, message.conversationType, message.conversationId);
      previousSessionId = savedSession?.providerSessionId || undefined;
      resetAfterBoundary = !previousSessionId && savedSession?.contextStartedAt != null;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      if (abortController.signal.aborted) break;
      const retryFreshSession = await executeSessionAttempt({
        deps,
        runtime,
        key,
        message,
        member,
        activeRun,
        scope,
        workspacePath,
        instructionWorkspacePath,
        prompt: promptCtx.prompt,
        runtimeContext: options.runtimeContext,
        permissionMode: options.permissionMode,
        onCompleted: options.onCompleted,
        systemPrompt: promptCtx.systemPrompt,
        runTeam,
        resolveCompletionTeam: options.resolveCompletionTeam,
        replyMetadata: options.replyMetadata,
        previousSessionId,
        freshContext: attempt > 0 || Boolean(options.freshContext) || resetAfterBoundary,
        allowStaleRetry: attempt === 0 && Boolean(previousSessionId),
        emitTerminalOnce,
      });

      if (!retryFreshSession) break;

      if (!isDbClosed()) {
        chat.upsertAgentSession({
          agentId: agent.id,
          conversationType: message.conversationType,
          conversationId: message.conversationId,
          providerSessionId: "",
          status: "idle",
        });
      }
      previousSessionId = undefined;
      if (abortController.signal.aborted) break;
    }

    if (!activeRun.terminalEmitted) {
      if (abortController.signal.aborted) {
        await emitTerminalOnce("run.canceled");
      } else {
        await emitTerminalOnce("run.failed", {
          error: "Agent run terminated without a terminal event",
          persisted: false,
        });
      }
    }
  } catch (err) {
    const canceledDuringSetup = activeRun.phase === "preparing" && abortController.signal.aborted;
    if (!abortController.signal.aborted) {
      abortController.abort(err instanceof Error ? err : new Error(String(err)));
    }
    if (!activeRun.terminalEmitted) {
      if (canceledDuringSetup || (abortController.signal.aborted && isDbClosed())) {
        await emitTerminalOnce("run.canceled");
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        await emitTerminalOnce("run.failed", { error: errorMsg, persisted: false });
      }
    }
  } finally {
    if (activeRun.session) {
      await activeRun.session.close().catch(() => {});
      activeRun.session = undefined;
    }
  }
}
