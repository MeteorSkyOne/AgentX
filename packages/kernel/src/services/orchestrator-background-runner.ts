import type { AgentGoal, AgentPlan, AgentSessionHandle, Message } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import type { BackgroundOfferDeps } from "./orchestrator-background.ts";
import { persistFailedTurn, preserveInterruptedReply } from "./orchestrator-failure.ts";
import {
  choosePersistedSessionId,
  createActiveRun,
  interruptActiveRun,
  resolveRunWorkspaces,
  runTiming,
} from "./orchestrator-helpers.ts";
import { buildReplyMessageMetadata } from "./orchestrator-metadata.ts";
import {
  handleDeltaEvent,
  handleInputRequestEvent,
  type RunEventScope,
  RunGenerationTimer,
  type StreamAccumulator,
} from "./orchestrator-stream.ts";

/**
 * Adopts and streams a runtime-claimed background turn. If `adoptBackgroundTurn` rejects
 * (lapsed/expired claim) or `run.beforeStart` aborts before start, exits silently with zero
 * events and zero messages stored.
 */
export async function executeAdoptedBackgroundTurn(params: {
  deps: BackgroundOfferDeps;
  key: string;
  scope: RunEventScope;
  member: ResolvedConversationMember;
  signal: AbortSignal;
  onAdopting?: () => void;
  onAdopted?: () => void;
}): Promise<void> {
  const { deps, key, scope, member, signal, onAdopting, onAdopted } = params;
  const { engine, chat, runtimes, activeRuns, pendingQuestions, isDbClosed, onSteerReady } = deps;
  const agent = member.agent;
  const runtime = runtimes.get(agent.kind);
  if (!runtime) return;

  const { workspacePath, instructionWorkspacePath } = resolveRunWorkspaces(
    chat,
    scope.conversationType,
    scope.conversationId,
    member,
  );
  const savedSession = isDbClosed()
    ? null
    : chat.getAgentSession(agent.id, scope.conversationType, scope.conversationId);
  const previousSessionId = savedSession?.providerSessionId || undefined;

  // Synthetic trigger message is NEVER persisted; background replies land with replyToId: null.
  const now = Date.now();
  const trigger: Message = {
    id: "",
    orgId: scope.orgId,
    conversationType: scope.conversationType,
    conversationId: scope.conversationId,
    senderType: "system",
    senderId: "background_turn",
    kind: "event",
    body: "",
    content: {},
    metadata: {},
    attachments: [],
    replyToId: null,
    createdAt: now,
    updatedAt: now,
  };
  const activeRun = createActiveRun(trigger, member);
  const { runId, abortController } = activeRun;
  const onExternalAbort = () => {
    void interruptActiveRun(activeRun, "Background turn canceled");
  };
  if (signal.aborted) {
    onExternalAbort();
    return;
  }
  signal.addEventListener("abort", onExternalAbort, { once: true });

  let session: AgentSessionHandle | undefined;
  let runRegistered = false;
  const emitTerminalOnce = async (
    eventType: "run.completed" | "run.canceled" | "run.failed",
    extra: Record<string, unknown> = {},
  ): Promise<boolean> => {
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
      const error =
        typeof extra.error === "string" && extra.error ? extra.error : "Background run failed";
      const persisted = await persistFailedTurn(deps, activeRun, error, { backgroundTurn: true });
      extra = { ...extra, ...runTiming(activeRun), error, persisted };
    }
    await engine.events.emit(eventType, { ...scope, runId, agentId: agent.id, ...extra });
    return true;
  };

  try {
    session = await runtime.startSession(
      {
        agentId: agent.id,
        workspacePath,
        instructionWorkspacePath,
        model: agent.model,
        effort: agent.effort,
        systemPrompt: agent.systemPrompt,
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
    if (!session.adoptBackgroundTurn) return;

    onAdopting?.();
    try {
      await session.adoptBackgroundTurn(abortController.signal);
    } catch {
      // Lapsed or unadopted claim: leave zero trace (no run.started, no error, no message).
      return;
    }
    onAdopted?.();

    try {
      await engine.hooks.run("run.beforeStart", {
        runId,
        agentId: agent.id,
        kind: agent.kind,
        model: agent.model,
      });
    } catch {
      return;
    }

    if (abortController.signal.aborted) return;

    activeRun.phase = "executing";
    activeRun.session = session;
    activeRuns.set(key, activeRun);
    runRegistered = true;

    let notifiedSteerReady = false;
    const checkSteerReady = () => {
      if (notifiedSteerReady || !session?.steer) return;
      if (!session.canSteer || session.canSteer()) {
        notifiedSteerReady = true;
        onSteerReady(key, runId);
      }
    };
    checkSteerReady();

    preserveInterruptedReply(deps, activeRun, { backgroundTurn: true });
    await engine.events.emit("run.started", {
      ...scope,
      ...runTiming(activeRun),
      runId,
      agentId: agent.id,
    });

    const { startedAt } = activeRun;
    const acc: StreamAccumulator = {
      text: "",
      thinking: "",
      process: [],
      sawAssistantOutput: false,
      generationTimer: new RunGenerationTimer(startedAt),
    };

    for await (const ev of session.events()) {
      if (activeRun.terminalEmitted) break;
      // Some runtimes report a late failure or completion when their transport is interrupted.
      if (abortController.signal.aborted) {
        await emitTerminalOnce("run.canceled");
        break;
      }
      if (ev.type === "steer_ready") {
        checkSteerReady();
        continue;
      }
      if (ev.type === "delta") {
        checkSteerReady();
        await handleDeltaEvent({ engine, scope, activeRun, acc, ev });
      } else if (ev.type === "input_request") {
        checkSteerReady();
        acc.sawAssistantOutput = true;
        acc.generationTimer?.pauseForInput(Date.now());
        await handleInputRequestEvent({
          engine,
          pendingQuestions,
          scope,
          activeRun,
          session,
          ev,
        });
      } else if (ev.type === "completed") {
        if (isDbClosed()) {
          await emitTerminalOnce("run.canceled");
          continue;
        }
        const completedAt = Date.now();
        const observedGenerationMs = acc.generationTimer?.finish(completedAt);
        const metadata = buildReplyMessageMetadata({
          replyMetadata: { backgroundTurn: true },
          runId,
          usage: ev.usage,
          startedAt,
          firstTokenAt: acc.firstTokenAt,
          observedGenerationMs,
          completedAt,
          goal: (ev.goal ?? acc.lastGoal) as AgentGoal | undefined,
          plan: (ev.plan ?? acc.lastPlan) as AgentPlan | undefined,
          thinking: acc.thinking,
          process: acc.process,
        });
        const reply = chat.createMessage({
          ...scope,
          senderType: "agent",
          senderId: agent.id,
          body: ev.text ?? acc.text,
          replyToId: null,
          metadata,
        });
        activeRun.completedMessageId = reply.id;
        activeRun.completedBody = reply.body;
        if (ev.usage?.context) {
          activeRun.latestContextUsage = ev.usage.context;
          activeRun.latestContextUsageAt = Date.now();
          chat.setAgentSessionContextUsage(
            agent.id,
            scope.conversationType,
            scope.conversationId,
            ev.usage.context,
          );
        }
        await engine.events.emit("message.created", { ...scope, message: reply });
        await emitTerminalOnce("run.completed", { messageId: reply.id });
      } else if (ev.type === "canceled") {
        await emitTerminalOnce("run.canceled");
      } else if (ev.type === "failed") {
        // Background turns never retry with a fresh session even if staleSession is set.
        await emitTerminalOnce("run.failed", { error: ev.error, persisted: false });
      }
    }

    if (!activeRun.terminalEmitted) {
      if (abortController.signal.aborted) {
        await emitTerminalOnce("run.canceled");
      } else {
        await emitTerminalOnce("run.failed", {
          error: "Background turn stream ended without a terminal event",
          persisted: false,
        });
      }
    }

    if (!isDbClosed()) {
      const observedSessionId = session.currentSessionId().trim();
      const nextSessionId = choosePersistedSessionId(previousSessionId, observedSessionId);
      chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: scope.conversationType,
        conversationId: scope.conversationId,
        providerSessionId: nextSessionId,
        status: "idle",
      });
    }
  } catch (err) {
    if (runRegistered && !activeRun.terminalEmitted) {
      if (abortController.signal.aborted) {
        await emitTerminalOnce("run.canceled");
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        await emitTerminalOnce("run.failed", { error: errorMsg, persisted: false });
      }
    }
  } finally {
    signal.removeEventListener("abort", onExternalAbort);
    if (session) {
      await session.close().catch(() => {});
    }
    activeRun.session = undefined;
    if (!activeRun.runEndedAbort.signal.aborted) {
      activeRun.runEndedAbort.abort(new Error("Background run ended"));
    }
    if (runRegistered) {
      activeRuns.delete(key);
      for (const [qId, pending] of Array.from(pendingQuestions.entries())) {
        if (pending.runId === runId) {
          pendingQuestions.delete(qId);
        }
      }
    }
  }
}
