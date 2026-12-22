import type { PluginEngine } from "@agentx/core";
import type { Message, TeamMetadata } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import { type ActiveRun, runTiming } from "./orchestrator-helpers.ts";

interface PersistenceDeps {
  engine: PluginEngine;
  chat: ChatService;
  isDbClosed: () => boolean;
}

/** Save on shutdown abort, even if the runtime never yields a terminal event before DB close. */
export function preserveInterruptedReply(
  deps: PersistenceDeps & { isShuttingDown: () => boolean },
  run: ActiveRun,
  replyMetadata?: Record<string, unknown>,
  team?: TeamMetadata,
): void {
  run.abortController.signal.addEventListener(
    "abort",
    () => {
      if (!deps.isShuttingDown() || run.terminalEmitted || run.completedMessageId) return;
      if (!run.text.trim() && !run.lastProgressText && !run.process.length && !run.thinking.trim())
        return;
      run.interruptedReply = persistFailedTurn(
        deps,
        run,
        "Server shutdown interrupted this response.",
        { ...replyMetadata, interrupted: true },
        team,
      );
    },
    { once: true, signal: run.runEndedAbort.signal },
  );
}

export async function persistFailedTurn(
  deps: PersistenceDeps,
  run: ActiveRun,
  error: string,
  replyMetadata?: Record<string, unknown>,
  team?: TeamMetadata,
): Promise<boolean> {
  if (run.interruptedReply) return run.interruptedReply;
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
      body: run.text.trim() ? run.text : (run.lastProgressText ?? ""),
      replyToId: run.messageId || null,
      metadata: {
        ...replyMetadata,
        error,
        runId: run.runId,
        metrics: { durationMs: runTiming(run).elapsedMs },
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
  try {
    await deps.engine.events.emit("message.created", { ...scope, message });
  } catch {
    // A failing listener cannot undo the committed reply or skip the terminal event.
  }
  return true;
}
