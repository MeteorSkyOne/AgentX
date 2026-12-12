import type { PluginEngine } from "@agentx/core";
import type { AgentRuntimeProvider, Message, TeamMetadata } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  handleDeltaEvent,
  handleInputRequestEvent,
  type RunEventScope,
  type StreamAccumulator,
} from "./orchestrator-events.ts";
import {
  type ActiveRun,
  choosePersistedSessionId,
  type PendingQuestion,
  resolveRunWorkspaces,
} from "./orchestrator-helpers.ts";
import type { RuntimeRegistry } from "./registries.ts";

export interface TurnRunnerDeps {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  pendingQuestions: Map<string, PendingQuestion>;
  isDbClosed: () => boolean;
  onSteerReady?: (key: string, runId: string) => void;
}

type TerminalEmitter = (
  eventType: "run.completed" | "run.canceled" | "run.failed",
  extra?: Record<string, unknown>,
) => Promise<boolean>;

export interface TurnExecutionOptions {
  promptOverride?: string;
  runtimeContext?: string;
  team?: TeamMetadata;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  freshContext?: boolean;
  replyMetadata?: Record<string, unknown>;
}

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
  const scope: RunEventScope = {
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
    if (options.freshContext) {
      previousSessionId = undefined;
    } else {
      const savedSession = isDbClosed()
        ? null
        : chat.getAgentSession(agent.id, message.conversationType, message.conversationId);
      previousSessionId = savedSession?.providerSessionId || undefined;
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
        systemPrompt: promptCtx.systemPrompt,
        runTeam,
        resolveCompletionTeam: options.resolveCompletionTeam,
        replyMetadata: options.replyMetadata,
        previousSessionId,
        freshContext: attempt > 0 || Boolean(options.freshContext),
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

    // Guarantee every started run emits exactly one terminal event (e.g. if canceled mid-recovery).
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

async function executeSessionAttempt(params: {
  deps: TurnRunnerDeps;
  runtime: AgentRuntimeProvider;
  key: string;
  message: Message;
  member: ResolvedConversationMember;
  activeRun: ActiveRun;
  scope: RunEventScope;
  workspacePath: string;
  instructionWorkspacePath?: string;
  prompt: string;
  runtimeContext?: string;
  systemPrompt: string;
  runTeam?: TeamMetadata;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  replyMetadata?: Record<string, unknown>;
  previousSessionId?: string;
  freshContext: boolean;
  allowStaleRetry: boolean;
  emitTerminalOnce: TerminalEmitter;
}): Promise<boolean> {
  const {
    deps: { engine, chat, pendingQuestions, isDbClosed, onSteerReady },
    runtime,
    key,
    message,
    member,
    activeRun,
    scope,
    workspacePath,
    instructionWorkspacePath,
    prompt,
    runtimeContext,
    systemPrompt,
    runTeam,
    resolveCompletionTeam,
    replyMetadata,
    previousSessionId,
    freshContext,
    allowStaleRetry,
    emitTerminalOnce,
  } = params;
  const agent = member.agent;
  const { runId, abortController } = activeRun;
  activeRun.phase = "preparing";

  const session = await runtime.startSession(
    {
      agentId: agent.id,
      workspacePath,
      instructionWorkspacePath,
      model: agent.model,
      effort: agent.effort,
      systemPrompt,
      systemPromptMode: agent.systemPromptMode,
      permissionMode: agent.flags.yoloMode ? "bypassPermissions" : "acceptEdits",
      fastMode: agent.flags.fastMode,
      yoloMode: agent.flags.yoloMode,
      env: agent.env,
      sessionKey: key,
      previousSessionId,
      ...(freshContext ? { freshContext: true } : {}),
      runtimeConfig: agent.runtimeConfig,
    },
    abortController.signal,
  );
  activeRun.session = session;
  if (abortController.signal.aborted) {
    await emitTerminalOnce("run.canceled");
    return false;
  }
  if (freshContext && !isDbClosed()) {
    chat.upsertAgentSession({
      agentId: agent.id,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      providerSessionId: "",
      status: "idle",
    });
  }
  let notifiedSteerReady = false;
  const checkSteerReady = () => {
    if (notifiedSteerReady || !session.steer) return;
    if (!session.canSteer || session.canSteer()) {
      notifiedSteerReady = true;
      onSteerReady?.(key, runId);
    }
  };
  checkSteerReady();

  const acc: StreamAccumulator = {
    text: "",
    thinking: "",
    process: [],
    sawAssistantOutput: false,
  };
  let clearPersistedSession = false;
  let retryFreshSession = false;

  const sendOutcome = session
    .send({ prompt, context: runtimeContext, attachments: [] }, abortController.signal)
    .then(
      () => ({ ok: true as const }),
      (err: unknown) => {
        void session.close().catch(() => {});
        return { ok: false as const, error: err };
      },
    );
  activeRun.phase = "executing";

  try {
    for await (const ev of session.events()) {
      if (ev.type === "steer_ready") {
        checkSteerReady();
        continue;
      }
      if (ev.type === "delta") {
        checkSteerReady();
        await handleDeltaEvent({ engine, scope, activeRun, acc, ev, runTeam });
      } else if (ev.type === "input_request") {
        checkSteerReady();
        acc.sawAssistantOutput = true;
        await handleInputRequestEvent({
          engine,
          pendingQuestions,
          scope,
          activeRun,
          session,
          ev,
          runTeam,
        });
      } else if (ev.type === "completed") {
        if (activeRun.terminalEmitted) continue;
        if (isDbClosed()) {
          await emitTerminalOnce("run.canceled");
          continue;
        }
        const finalBody = ev.text ?? acc.text;
        const finalTeam = resolveCompletionTeam ? resolveCompletionTeam(finalBody) : runTeam;
        const reply = chat.createMessage({
          ...scope,
          senderType: "agent",
          senderId: agent.id,
          body: finalBody,
          replyToId: message.id,
          metadata: {
            ...(replyMetadata ?? {}),
            runId,
            usage: ev.usage,
            goal: ev.goal ?? acc.lastGoal,
            plan: ev.plan ?? acc.lastPlan,
            ...(finalTeam ? { team: finalTeam } : {}),
          },
        });
        activeRun.completedMessageId = reply.id;
        activeRun.completedBody = reply.body;
        await engine.events.emit("message.created", { ...scope, message: reply });
        await emitTerminalOnce("run.completed", {
          messageId: reply.id,
          ...(finalTeam ? { team: finalTeam } : {}),
        });
      } else if (ev.type === "canceled") {
        await emitTerminalOnce("run.canceled");
      } else if (ev.type === "failed") {
        if (activeRun.terminalEmitted) continue;
        if (ev.staleSession && allowStaleRetry && !acc.sawAssistantOutput) {
          clearPersistedSession = true;
          retryFreshSession = true;
          break;
        }
        if (ev.staleSession) clearPersistedSession = true;
        await emitTerminalOnce("run.failed", { error: ev.error, persisted: false });
      }
    }

    const sendRes = await sendOutcome;
    if (!activeRun.terminalEmitted && !retryFreshSession) {
      if (abortController.signal.aborted) {
        await emitTerminalOnce("run.canceled");
      } else {
        const errorMsg = !sendRes.ok
          ? sendRes.error instanceof Error
            ? sendRes.error.message
            : String(sendRes.error)
          : "Runtime event stream ended without a terminal event";
        await emitTerminalOnce("run.failed", { error: errorMsg, persisted: false });
      }
    }

    if (!retryFreshSession && !isDbClosed()) {
      const observedSessionId = session.currentSessionId().trim();
      const nextSessionId = clearPersistedSession
        ? ""
        : choosePersistedSessionId(previousSessionId, observedSessionId);
      chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: message.conversationType,
        conversationId: message.conversationId,
        providerSessionId: nextSessionId,
        status: "idle",
      });
    }

    return retryFreshSession;
  } catch (err) {
    if (!abortController.signal.aborted) {
      abortController.abort(err instanceof Error ? err : new Error(String(err)));
    }
    await session.close().catch(() => {});
    await Promise.race([sendOutcome, Bun.sleep(2_500)]);
    throw err;
  } finally {
    await session.close().catch(() => {});
    activeRun.session = undefined;
  }
}
