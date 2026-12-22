import type { Message } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  executeSessionAttempt,
  type TerminalEmitter,
  type TurnExecutionOptions,
  type TurnRunnerDeps,
} from "./orchestrator-attempt.ts";
import {
  buildPromptWithReplyReference,
  buildRuntimeContextForMessage,
  groupAddress,
  isWorkspaceSessionMismatch,
  joinRuntimeContext,
} from "./orchestrator-context.ts";
import { persistFailedTurn, preserveInterruptedReply } from "./orchestrator-failure.ts";
import { type ActiveRun, resolveRunWorkspaces, runTiming } from "./orchestrator-helpers.ts";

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
  preserveInterruptedReply(deps, activeRun, options.replyMetadata, runTeam);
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
    if (activeRun.interruptedReply) await activeRun.interruptedReply;
    activeRun.terminalStatus =
      eventType === "run.completed"
        ? "completed"
        : eventType === "run.canceled"
          ? "canceled"
          : "failed";
    if (eventType === "run.failed") {
      const errorText =
        typeof extra.error === "string" && extra.error ? extra.error : "Agent run failed";
      const persisted = await persistFailedTurn(
        deps,
        activeRun,
        errorText,
        options.replyMetadata,
        runTeam,
      );
      await engine.events.emit("run.failed", {
        ...scope,
        ...runTiming(activeRun),
        runId,
        agentId: agent.id,
        ...(runTeam ? { team: runTeam } : {}),
        ...extra,
        error: errorText,
        persisted,
      });
      return true;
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
      ...runTiming(activeRun),
      runId,
      agentId: agent.id,
      ...(runTeam ? { team: runTeam } : {}),
    });
    if (abortController.signal.aborted) {
      await emitTerminalOnce("run.canceled");
      return;
    }

    let savedSession: ReturnType<typeof chat.getAgentSession> = null;
    let previousSessionId: string | undefined;
    let resetAfterBoundary = false;
    if (options.freshContext) {
      previousSessionId = undefined;
    } else {
      savedSession = isDbClosed()
        ? null
        : chat.getAgentSession(agent.id, message.conversationType, message.conversationId);
      previousSessionId = savedSession?.providerSessionId || undefined;
      resetAfterBoundary = !previousSessionId && savedSession?.contextStartedAt != null;
    }

    const workspaceSwitched =
      Boolean(previousSessionId) && isWorkspaceSessionMismatch(previousSessionId, workspacePath);
    if (workspaceSwitched) previousSessionId = undefined;
    const isFreshContext = Boolean(options.freshContext) || resetAfterBoundary || workspaceSwitched;
    let runtimeContext = options.runtimeContext;
    const isSingleAgentResumedSession =
      Boolean(previousSessionId) &&
      !workspaceSwitched &&
      !options.isRetry &&
      savedSession?.contextStartedAt == null &&
      chat.resolveConversationMembers(message.conversationType, message.conversationId).length <= 1;
    if (!isFreshContext && !isSingleAgentResumedSession && !isDbClosed() && message.id) {
      const recentMessages = chat.listMessages(
        message.conversationType,
        message.conversationId,
        100,
      );
      const deletedSessionReset =
        savedSession === null &&
        recentMessages.some(
          (m) => m.id !== message.id && m.senderType === "agent" && m.senderId === agent.id,
        );
      if (!deletedSessionReset) {
        const historyContext = buildRuntimeContextForMessage({
          chat,
          message,
          contextStartedAt: savedSession?.contextStartedAt ?? null,
          recentMessages,
          isQueued: deps.isQueued,
        });
        runtimeContext = joinRuntimeContext(historyContext, options.runtimeContext);
      }
    }

    const address =
      runTeam ||
      options.isTeam ||
      options.isCommand ||
      options.resolveCompletionTeam ||
      options.promptOverride !== undefined
        ? undefined
        : groupAddress(chat, message, agent.handle);
    // Keep the original user message and any plugin rewrite intact.
    const task = address && promptCtx.prompt === message.body ? address.prompt : promptCtx.prompt;
    const effectivePrompt = buildPromptWithReplyReference(chat, message, task);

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
        prompt: effectivePrompt,
        runtimeContext: joinRuntimeContext(runtimeContext, address?.context),
        address,
        permissionMode: options.permissionMode,
        onCompleted: options.onCompleted,
        systemPrompt: promptCtx.systemPrompt,
        runTeam,
        isTeam: options.isTeam,
        isCommand: options.isCommand,
        resolveCompletionTeam: options.resolveCompletionTeam,
        replyMetadata: options.replyMetadata,
        previousSessionId,
        freshContext: attempt > 0 || isFreshContext,
        resetHistory: Boolean(options.freshContext) || workspaceSwitched,
        allowStaleRetry: attempt === 0 && Boolean(previousSessionId) && !workspaceSwitched,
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
      if (isSingleAgentResumedSession && !isDbClosed()) {
        runtimeContext = joinRuntimeContext(
          buildRuntimeContextForMessage({ chat, message, isQueued: deps.isQueued }),
          options.runtimeContext,
        );
      }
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
