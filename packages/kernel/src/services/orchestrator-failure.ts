import type { PluginEngine } from "@agentx/core";
import type { Message, TeamMetadata } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ActiveRun } from "./orchestrator-helpers.ts";

export async function persistFailedTurn(
  deps: { engine: PluginEngine; chat: ChatService; isDbClosed: () => boolean },
  run: ActiveRun,
  error: string,
  replyMetadata?: Record<string, unknown>,
  team?: TeamMetadata,
): Promise<boolean> {
  run.terminalError = error;
  if (deps.isDbClosed()) return false;
  const { orgId, conversationType, conversationId } = run;
  const scope = { orgId, conversationType, conversationId };
  let message: Message;
  try {
    message = deps.chat.createMessage({
      ...scope,
      senderType: "agent",
      senderId: run.agentId,
      body: run.text,
      replyToId: run.messageId || null,
      metadata: {
        ...replyMetadata,
        error,
        runId: run.runId,
        ...(run.thinking.trim() ? { thinking: run.thinking } : {}),
        ...(run.process.length ? { process: run.process } : {}),
        ...(run.goal ? { goal: run.goal } : {}),
        ...(run.plan ? { plan: run.plan } : {}),
        ...(team ? { team } : {}),
      },
    });
  } catch {
    return false;
  }
  // A failing listener cannot undo the committed reply or skip the terminal event.
  await deps.engine.events.emit("message.created", { ...scope, message }).catch(() => {});
  return true;
}
