import type { PluginEngine } from "@agentx/core";
import type {
  AgentGoal,
  AgentPlan,
  AgentRuntimeProvider,
  Message,
  TeamMetadata,
} from "@agentx/protocol";
import type { AttachmentStorageService } from "./attachment-storage.ts";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import type { GroupAddress } from "./orchestrator-context.ts";
import {
  type ActiveRun,
  choosePersistedSessionId,
  isAgentEnabled,
  type PendingQuestion,
  selectMentionedMembers,
} from "./orchestrator-helpers.ts";
import { buildReplyMessageMetadata, buildStartSessionRequest } from "./orchestrator-metadata.ts";
import {
  handleDeltaEvent,
  handleInputRequestEvent,
  type RunEventScope,
  RunGenerationTimer,
  type StreamAccumulator,
} from "./orchestrator-stream.ts";
import type { RuntimeRegistry } from "./registries.ts";

const MAX_MENTION_CHAIN_DEPTH = 5;

export interface TurnRunnerDeps {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  attachmentStorage?: AttachmentStorageService;
  pendingQuestions: Map<string, PendingQuestion>;
  isDbClosed: () => boolean;
  isShuttingDown: () => boolean;
  onSteerReady?: (key: string, runId: string) => void;
  isQueued: (id: string) => boolean;
  onDispatchMention?: (
    reply: Message,
    member: ResolvedConversationMember,
    replyMetadata: Record<string, unknown>,
  ) => void;
}

export type TerminalEmitter = (
  eventType: "run.completed" | "run.canceled" | "run.failed",
  extra?: Record<string, unknown>,
) => Promise<boolean>;

export interface TurnExecutionOptions {
  promptOverride?: string;
  runtimeContext?: string;
  permissionMode?: string;
  onCompleted?: () => void | Promise<void>;
  team?: TeamMetadata;
  isTeam?: boolean;
  isCommand?: boolean;
  isRetry?: boolean;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  freshContext?: boolean;
  replyMetadata?: Record<string, unknown>;
}

export async function executeSessionAttempt(params: {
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
  address?: GroupAddress;
  runtimeContext?: string;
  permissionMode?: string;
  onCompleted?: () => void | Promise<void>;
  systemPrompt: string;
  runTeam?: TeamMetadata;
  isTeam?: boolean;
  isCommand?: boolean;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  replyMetadata?: Record<string, unknown>;
  previousSessionId?: string;
  freshContext: boolean;
  resetHistory: boolean;
  allowStaleRetry: boolean;
  emitTerminalOnce: TerminalEmitter;
}): Promise<boolean> {
  const {
    deps: {
      engine,
      chat,
      attachmentStorage,
      pendingQuestions,
      isDbClosed,
      isShuttingDown,
      onSteerReady,
      onDispatchMention,
    },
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
    permissionMode,
    onCompleted,
    systemPrompt,
    runTeam,
    isTeam,
    isCommand,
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
    buildStartSessionRequest({
      agent,
      key,
      workspacePath,
      instructionWorkspacePath,
      systemPrompt,
      permissionMode,
      previousSessionId,
      freshContext,
    }),
    abortController.signal,
  );
  activeRun.session = session;
  if (abortController.signal.aborted) {
    await emitTerminalOnce("run.canceled");
    return false;
  }
  if (activeRun.softCancelRequested) {
    if (typeof session.interrupt === "function") {
      await emitTerminalOnce("run.canceled");
      return false;
    }
    activeRun.softCancelRequested = false;
  }
  // Commit an explicit reset only after session acquisition. Stale-session recovery
  // replaces a transport and must retain the existing conversation boundary.
  if (params.resetHistory && !isDbClosed()) {
    chat.resetAgentSessionContext(agent.id, message.conversationType, message.conversationId);
  } else if (freshContext && !isDbClosed()) {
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

  const { startedAt } = activeRun;
  const acc: StreamAccumulator = {
    text: "",
    thinking: "",
    process: [],
    sawAssistantOutput: false,
    generationTimer: new RunGenerationTimer(startedAt),
  };
  let clearPersistedSession = false;
  let retryFreshSession = false;
  const runtimeAttachments =
    attachmentStorage && message.attachments.length > 0
      ? attachmentStorage.resolveRuntimeAttachments(
          message.attachments,
          (attId) => chat.getAttachment(attId)?.storagePath ?? null,
        )
      : [];

  const sendOutcome = session
    .send(
      { prompt, context: runtimeContext, attachments: runtimeAttachments },
      abortController.signal,
    )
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
        await handleDeltaEvent({
          engine,
          scope,
          activeRun,
          acc,
          ev,
          runTeam,
          address: params.address,
        });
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
          runTeam,
        });
      } else if (ev.type === "completed") {
        if (isDbClosed()) {
          await emitTerminalOnce("run.canceled");
          continue;
        }
        const rawBody = ev.text ?? acc.text;
        const finalBody = params.address?.visibleReply(rawBody) ?? rawBody;
        const finalTeam = resolveCompletionTeam ? resolveCompletionTeam(finalBody) : runTeam;
        const completedAt = Date.now();
        const observedGenerationMs = acc.generationTimer?.finish(completedAt);
        const metadata = buildReplyMessageMetadata({
          replyMetadata,
          runId,
          usage: ev.usage,
          startedAt,
          firstTokenAt: acc.firstTokenAt,
          observedGenerationMs,
          completedAt,
          goal: (ev.goal ?? acc.lastGoal) as AgentGoal | undefined,
          plan: (ev.plan ?? acc.lastPlan) as AgentPlan | undefined,
          team: finalTeam,
          thinking: acc.thinking,
          process: acc.process,
        });
        const reply = chat.createMessage({
          ...scope,
          senderType: "agent",
          senderId: agent.id,
          body: finalBody,
          replyToId: message.id,
          metadata,
        });
        activeRun.completedMessageId = reply.id;
        activeRun.completedBody = reply.body;
        if (ev.usage?.context) {
          activeRun.latestContextUsage = ev.usage.context;
          activeRun.latestContextUsageAt = Date.now();
          chat.setAgentSessionContextUsage(
            agent.id,
            message.conversationType,
            message.conversationId,
            ev.usage.context,
          );
        }
        await engine.events.emit("message.created", { ...scope, message: reply });
        await emitTerminalOnce("run.completed", {
          messageId: reply.id,
          ...(finalTeam ? { team: finalTeam } : {}),
        });
        if (onCompleted && !isDbClosed()) {
          await Promise.resolve(onCompleted()).catch(() => {});
        }
        if (
          onDispatchMention &&
          !finalTeam &&
          !runTeam &&
          !isTeam &&
          !resolveCompletionTeam &&
          !message.metadata?.team &&
          !isCommand &&
          !isDbClosed() &&
          !isShuttingDown() &&
          !abortController.signal.aborted
        ) {
          const rawDepth = reply.metadata?.mentionDepth;
          const currentDepth =
            typeof rawDepth === "number" && Number.isFinite(rawDepth) ? rawDepth : 0;
          if (currentDepth < MAX_MENTION_CHAIN_DEPTH) {
            const members = chat
              .resolveConversationMembers(message.conversationType, message.conversationId)
              .filter((m) => isAgentEnabled(m.agent) && m.agent.id !== agent.id);
            const mentioned = selectMentionedMembers(members, reply.body);
            for (const targetMember of mentioned) {
              onDispatchMention(reply, targetMember, {
                ...replyMetadata,
                mentionDepth: currentDepth + 1,
              });
            }
          }
        }
      } else if (ev.type === "canceled") {
        await emitTerminalOnce("run.canceled");
      } else if (ev.type === "failed") {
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
    if (abortController.signal.aborted) {
      await emitTerminalOnce("run.canceled");
    } else {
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
