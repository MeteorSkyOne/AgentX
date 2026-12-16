import type { PluginEngine } from "@agentx/core";
import type { ConversationType, Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { OrchestratorActionError } from "./orchestrator-actions.ts";
import { type ActiveRun, isAgentEnabled, runKey } from "./orchestrator-helpers.ts";

import type { TurnExecutionOptions } from "./orchestrator-runner.ts";

export interface RetryRunParams {
  engine: PluginEngine;
  chat: ChatService;
  activeRuns: Map<string, ActiveRun>;
  isShuttingDown: () => boolean;
  isSlotBusy: (key: string) => boolean;
  startRun: (
    message: Message,
    member: ResolvedConversationMember,
    extra?: { options?: TurnExecutionOptions },
  ) => void;
  conversationType: ConversationType;
  conversationId: string;
  messageId?: string;
  agentId?: string;
}

function hasActiveRun(
  activeRuns: Map<string, ActiveRun>,
  conversationType: ConversationType,
  conversationId: string,
): boolean {
  for (const run of activeRuns.values()) {
    if (run.conversationType !== conversationType || run.conversationId !== conversationId) {
      continue;
    }
    return true;
  }
  return false;
}

// v1 replies did not carry a trigger ID. Only those replies need a positional fallback.
// A missing, automated or older trigger must never silently replay a different prompt.
function belongsToTurn(reply: Message, prompt: Message): boolean {
  return (
    reply.metadata.backgroundTurn !== true && (!reply.replyToId || reply.replyToId === prompt.id)
  );
}

export async function retryConversationRun(
  params: RetryRunParams,
): Promise<{ retried: boolean; agentId: string; deletedMessageId: string }> {
  const { engine, chat, activeRuns, conversationType, conversationId, messageId, agentId } = params;
  if (params.isShuttingDown()) {
    throw new OrchestratorActionError(409, "Orchestrator is shutting down");
  }

  const msgs = chat.listMessages(conversationType, conversationId, 100);
  const latestUserIdx = (() => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.senderType === "user") return i;
    }
    return -1;
  })();

  if (agentId && !messageId) {
    const rawMember = chat
      .resolveConversationMembers(conversationType, conversationId)
      .find((m) => m.agent.id === agentId);
    if (!rawMember || !isAgentEnabled(rawMember.agent)) {
      throw new OrchestratorActionError(409, "Target agent is unavailable in this conversation");
    }
    if (params.isSlotBusy(runKey(conversationType, conversationId, agentId))) {
      throw new OrchestratorActionError(409, "Conversation run already in progress");
    }
    if (latestUserIdx < 0) {
      throw new OrchestratorActionError(409, "No user prompt found to retry");
    }
    const promptMsg = msgs[latestUserIdx];
    if (!promptMsg) {
      throw new OrchestratorActionError(409, "No user prompt found to retry");
    }
    const toDelete = msgs
      .slice(latestUserIdx + 1)
      .filter(
        (m) => m.senderType === "agent" && m.senderId === agentId && belongsToTurn(m, promptMsg),
      );
    for (const old of toDelete) {
      chat.deleteMessage(old.id);
      await engine.events.emit("message.deleted", {
        orgId: old.orgId,
        conversationType,
        conversationId,
        messageId: old.id,
      });
    }
    params.startRun(promptMsg, rawMember, { options: { isRetry: true } });
    return {
      retried: true,
      agentId: rawMember.agent.id,
      deletedMessageId: toDelete[0]?.id ?? "",
    };
  }

  let target: Message | undefined;

  if (messageId) {
    const reqIdx = msgs.findIndex((m) => m.id === messageId);
    if (reqIdx < 0) {
      throw new OrchestratorActionError(404, "message_not_found");
    }
    const requested = msgs[reqIdx];
    if (requested?.senderType !== "agent") {
      throw new OrchestratorActionError(409, "Can only retry trailing agent message");
    }
    if (agentId && requested.senderId !== agentId) {
      throw new OrchestratorActionError(400, "messageId does not belong to requested agent");
    }
    if (latestUserIdx >= 0 && reqIdx < latestUserIdx) {
      throw new OrchestratorActionError(409, "Can only retry trailing agent message");
    }
    target = requested;
  } else {
    if (hasActiveRun(activeRuns, conversationType, conversationId)) {
      throw new OrchestratorActionError(409, "Conversation run already in progress");
    }
    const trailing = msgs.at(-1);
    if (trailing?.senderType !== "agent") {
      throw new OrchestratorActionError(409, "No trailing agent message to retry");
    }
    target = trailing;
  }

  if (params.isSlotBusy(runKey(conversationType, conversationId, target.senderId))) {
    throw new OrchestratorActionError(409, "Conversation run already in progress");
  }

  const promptMsg =
    msgs[latestUserIdx] ?? (target.replyToId ? chat.getMessage(target.replyToId) : null);
  if (
    promptMsg?.senderType !== "user" ||
    promptMsg.orgId !== target.orgId ||
    promptMsg.conversationType !== conversationType ||
    promptMsg.conversationId !== conversationId ||
    !belongsToTurn(target, promptMsg)
  ) {
    throw new OrchestratorActionError(409, "No matching user prompt found to retry");
  }

  const member = chat
    .resolveConversationMembers(conversationType, conversationId)
    .find((m) => m.agent.id === target.senderId && isAgentEnabled(m.agent));
  if (!member) {
    throw new OrchestratorActionError(409, "Target agent is unavailable in this conversation");
  }

  chat.deleteMessage(target.id);
  await engine.events.emit("message.deleted", {
    orgId: target.orgId,
    conversationType,
    conversationId,
    messageId: target.id,
  });

  params.startRun(promptMsg, member, {
    options: { isRetry: true },
  });
  return { retried: true, agentId: member.agent.id, deletedMessageId: target.id };
}
