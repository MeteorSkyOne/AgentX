import type { PluginEngine } from "@agentx/core";
import {
  type AgentRuntimeProvider,
  IdPrefix,
  type Message,
  newId,
  type ProcessItem,
  type TeamMetadata,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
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

interface RunScope {
  orgId: string;
  conversationType: Message["conversationType"];
  conversationId: string;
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
  const scope: RunScope = {
    orgId: message.orgId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
  };

  /** Enforces strict Run-level exactly-once terminal event emission. */
  const emitTerminalOnce: TerminalEmitter = async (eventType, extra = {}) => {
    if (activeRun.terminalEmitted) return false;
    activeRun.terminalEmitted = true;
    activeRun.terminalStatus =
      eventType === "run.completed"
        ? "completed"
        : eventType === "run.canceled"
          ? "canceled"
          : "failed";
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

    await engine.hooks.run("run.beforeStart", {
      runId,
      agentId: agent.id,
      kind: agent.kind,
      model: agent.model,
    });

    await engine.events.emit("run.started", {
      ...scope,
      runId,
      agentId: agent.id,
      ...(runTeam ? { team: runTeam } : {}),
    });

    const savedSession = isDbClosed()
      ? null
      : chat.getAgentSession(agent.id, message.conversationType, message.conversationId);
    let previousSessionId = savedSession?.providerSessionId || undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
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
        previousSessionId,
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
    if (!abortController.signal.aborted) {
      abortController.abort(err instanceof Error ? err : new Error(String(err)));
    }
    if (!activeRun.terminalEmitted) {
      if (abortController.signal.aborted && isDbClosed()) {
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
  scope: RunScope;
  workspacePath: string;
  instructionWorkspacePath?: string;
  prompt: string;
  runtimeContext?: string;
  systemPrompt: string;
  runTeam?: TeamMetadata;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  previousSessionId?: string;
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
    previousSessionId,
    allowStaleRetry,
    emitTerminalOnce,
  } = params;
  const agent = member.agent;
  const { runId, abortController } = activeRun;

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
      runtimeConfig: agent.runtimeConfig,
    },
    abortController.signal,
  );
  activeRun.session = session;
  let notifiedSteerReady = false;
  const checkSteerReady = () => {
    if (notifiedSteerReady || !session.steer) return;
    if (!session.canSteer || session.canSteer()) {
      notifiedSteerReady = true;
      onSteerReady?.(key, runId);
    }
  };
  checkSteerReady();

  let accumulated = "";
  let accumulatedThinking = "";
  const accumulatedProcess: ProcessItem[] = [];
  let lastGoal: unknown;
  let lastPlan: unknown;
  let sawAssistantOutput = false;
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

  try {
    for await (const ev of session.events()) {
      if (ev.type === "steer_ready") {
        checkSteerReady();
        continue;
      }
      if (ev.type === "delta") {
        checkSteerReady();
        if (ev.text || ev.thinking || ev.process?.length) sawAssistantOutput = true;
        if (ev.clearText) accumulated = "";
        accumulated += ev.text;
        if (ev.thinking) accumulatedThinking += ev.thinking;
        if (ev.process) accumulatedProcess.push(...ev.process);
        activeRun.text = accumulated;
        activeRun.thinking = accumulatedThinking;
        activeRun.process = accumulatedProcess;
        await engine.events.emit("run.delta", {
          ...scope,
          runId,
          agentId: agent.id,
          text: ev.text,
          thinking: ev.thinking,
          process: ev.process,
          clearText: ev.clearText,
          ...(runTeam ? { team: runTeam } : {}),
        });
        if (ev.goal || ev.plan) {
          if (ev.goal) {
            lastGoal = ev.goal;
            activeRun.goal = ev.goal;
          }
          if (ev.plan) {
            lastPlan = ev.plan;
            activeRun.plan = ev.plan;
          }
          await engine.events.emit("run.progress", {
            ...scope,
            runId,
            agentId: agent.id,
            goal: ev.goal,
            plan: ev.plan,
            ...(runTeam ? { team: runTeam } : {}),
          });
        }
      } else if (ev.type === "input_request") {
        checkSteerReady();
        sawAssistantOutput = true;
        const hookOut = await engine.hooks.run("inputRequest.beforeAsk", {
          runId,
          agentId: agent.id,
          request: ev.request,
          autoAnswer: undefined as string | undefined,
        });
        if (hookOut.autoAnswer !== undefined) {
          await session.respondToInputRequest(ev.request.questionId, hookOut.autoAnswer);
        } else {
          const hostQuestionId = newId(IdPrefix.inputRequest);
          pendingQuestions.set(hostQuestionId, {
            questionId: hostQuestionId,
            runtimeQuestionId: ev.request.questionId,
            ...scope,
            session,
            agentId: agent.id,
            runId,
            question: ev.request.question,
            options: ev.request.options,
            team: runTeam,
            createdAt: Date.now(),
            submitting: false,
          });
          await engine.events.emit("run.input_request", {
            ...scope,
            runId,
            agentId: agent.id,
            questionId: hostQuestionId,
            question: ev.request.question,
            options: ev.request.options,
            ...(runTeam ? { team: runTeam } : {}),
          });
        }
      } else if (ev.type === "completed") {
        if (activeRun.terminalEmitted) continue;
        if (isDbClosed()) {
          await emitTerminalOnce("run.canceled");
          continue;
        }
        const finalBody = ev.text ?? accumulated;
        const finalTeam = resolveCompletionTeam ? resolveCompletionTeam(finalBody) : runTeam;
        const reply = chat.createMessage({
          ...scope,
          senderType: "agent",
          senderId: agent.id,
          body: finalBody,
          replyToId: message.id,
          metadata: {
            runId,
            usage: ev.usage,
            goal: ev.goal ?? lastGoal,
            plan: ev.plan ?? lastPlan,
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
        if (ev.staleSession && allowStaleRetry && !sawAssistantOutput) {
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
