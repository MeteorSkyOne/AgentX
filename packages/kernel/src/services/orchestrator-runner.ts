import type { PluginEngine } from "@agentx/core";
import { IdPrefix, type Message, newId } from "@agentx/protocol";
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
}

export async function runAgentTurn(
  deps: TurnRunnerDeps,
  key: string,
  message: Message,
  member: ResolvedConversationMember,
  activeRun: ActiveRun,
): Promise<void> {
  const { engine, chat, runtimes, pendingQuestions } = deps;
  const agent = member.agent;
  const { runId, abortController } = activeRun;
  const scope = {
    orgId: message.orgId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
  };

  let terminalEmitted = false;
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
      prompt: message.body,
      systemPrompt: agent.systemPrompt,
    });

    await engine.hooks.run("run.beforeStart", {
      runId,
      agentId: agent.id,
      kind: agent.kind,
      model: agent.model,
    });

    await engine.events.emit("run.started", { ...scope, runId, agentId: agent.id });

    const savedSession = chat.getAgentSession(
      agent.id,
      message.conversationType,
      message.conversationId,
    );
    const previousSessionId = savedSession?.providerSessionId || undefined;

    const session = await runtime.startSession(
      {
        agentId: agent.id,
        workspacePath,
        instructionWorkspacePath,
        model: agent.model,
        effort: agent.effort,
        systemPrompt: promptCtx.systemPrompt,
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

    let accumulated = "";
    let lastGoal: unknown;
    let lastPlan: unknown;
    let clearPersistedSession = false;

    const sendOutcome = session
      .send({ prompt: promptCtx.prompt, attachments: [] }, abortController.signal)
      .then(
        () => ({ ok: true as const }),
        (err: unknown) => {
          void session.close().catch(() => {});
          return { ok: false as const, error: err };
        },
      );

    for await (const ev of session.events()) {
      if (ev.type === "delta") {
        if (ev.clearText) accumulated = "";
        accumulated += ev.text;
        await engine.events.emit("run.delta", {
          ...scope,
          runId,
          agentId: agent.id,
          text: ev.text,
          thinking: ev.thinking,
          process: ev.process,
          clearText: ev.clearText,
        });
        if (ev.goal || ev.plan) {
          if (ev.goal) lastGoal = ev.goal;
          if (ev.plan) lastPlan = ev.plan;
          await engine.events.emit("run.progress", {
            ...scope,
            runId,
            agentId: agent.id,
            goal: ev.goal,
            plan: ev.plan,
          });
        }
      } else if (ev.type === "input_request") {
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
          });
        }
      } else if (ev.type === "completed") {
        if (terminalEmitted) continue;
        terminalEmitted = true;
        const finalBody = ev.text ?? accumulated;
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
          },
        });
        await engine.events.emit("message.created", { ...scope, message: reply });
        await engine.events.emit("run.completed", {
          ...scope,
          runId,
          agentId: agent.id,
          messageId: reply.id,
        });
      } else if (ev.type === "canceled") {
        if (terminalEmitted) continue;
        terminalEmitted = true;
        await engine.events.emit("run.canceled", { ...scope, runId, agentId: agent.id });
      } else if (ev.type === "failed") {
        if (terminalEmitted) continue;
        terminalEmitted = true;
        if (ev.staleSession) clearPersistedSession = true;
        await engine.events.emit("run.failed", {
          ...scope,
          runId,
          agentId: agent.id,
          error: ev.error,
          persisted: false,
        });
      }
    }

    const sendRes = await sendOutcome;
    if (!terminalEmitted) {
      terminalEmitted = true;
      if (abortController.signal.aborted) {
        await engine.events.emit("run.canceled", { ...scope, runId, agentId: agent.id });
      } else {
        const errorMsg = !sendRes.ok
          ? sendRes.error instanceof Error
            ? sendRes.error.message
            : String(sendRes.error)
          : "Runtime event stream ended without a terminal event";
        await engine.events.emit("run.failed", {
          ...scope,
          runId,
          agentId: agent.id,
          error: errorMsg,
          persisted: false,
        });
      }
    }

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
  } catch (err) {
    if (!terminalEmitted) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await engine.events.emit("run.failed", {
        ...scope,
        runId,
        agentId: agent.id,
        error: errorMsg,
        persisted: false,
      });
    }
  } finally {
    if (activeRun.session) {
      await activeRun.session.close().catch(() => {});
    }
  }
}
