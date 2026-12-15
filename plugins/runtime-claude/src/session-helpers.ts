import type { ContextUsage, ManagedProcess, RuntimeEvent } from "@agentx/plugin-sdk";
import {
  abandonPendingClaudeBackgroundTurn,
  type DetachedBackgroundQueue,
  drainIdleBufferedLines,
  offerPendingBackgroundTurns,
  type SharedLineStream,
} from "./background.ts";
import { completeClaudeContextUsage } from "./context.ts";
import { encodeClaudeControlResponse, parseClaudeStreamLine } from "./protocol.ts";

export function consumeDetachedClaudeTurnLines(params: {
  managed: ManagedProcess;
  stream: SharedLineStream;
  detachedTurns?: DetachedBackgroundQueue;
  lines: string[];
  signal: AbortSignal;
  isTurnDone: () => boolean;
  pushEvent: (ev: RuntimeEvent) => void;
}): void {
  const { managed, stream, detachedTurns, lines, signal, isTurnDone, pushEvent } = params;
  let canceled = false;
  let lastContext: ContextUsage | undefined;
  try {
    for (const line of lines) {
      if (isTurnDone()) break;
      if (signal.aborted) {
        canceled = true;
        pushEvent({ type: "canceled" });
        return;
      }
      const parsed = parseClaudeStreamLine(line);
      if (!parsed) continue;
      if (parsed.sessionId) stream.sessionId = parsed.sessionId;
      if (parsed.assistantContext) lastContext = parsed.assistantContext;
      if (parsed.event) {
        if (parsed.event.type === "completed" && parsed.rawResult) {
          const context = completeClaudeContextUsage(lastContext, parsed.rawResult);
          pushEvent(
            context
              ? { ...parsed.event, usage: { ...(parsed.event.usage ?? {}), context } }
              : parsed.event,
          );
        } else if (parsed.event.type === "failed" && parsed.event.staleSession) {
          pushEvent({ type: "failed", error: parsed.event.error });
        } else {
          pushEvent(parsed.event);
        }
      }
    }
    if (!isTurnDone()) {
      canceled = signal.aborted;
      pushEvent({ type: canceled ? "canceled" : "completed" });
    }
  } finally {
    if (canceled || signal.aborted) {
      detachedTurns?.clearKey(managed.key);
      abandonPendingClaudeBackgroundTurn(managed);
    } else {
      offerPendingBackgroundTurns(managed, stream);
      drainIdleBufferedLines(managed, stream);
    }
  }
}

export function isClaudeTerminalEvent(ev: RuntimeEvent): boolean {
  return ev.type === "completed" || ev.type === "failed" || ev.type === "canceled";
}

export async function processClaudeTurnLine(params: {
  line: string;
  managed: ManagedProcess;
  stream: SharedLineStream;
  planMode: boolean;
  isFreshResumeTurn: boolean;
  interrupted: boolean;
  pendingControls: Map<string, Record<string, unknown>>;
  state: { sawAssistantOutput: boolean; lastContext?: ContextUsage };
  onRecycle: (proc: ManagedProcess) => Promise<void>;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const {
    line,
    managed,
    stream,
    planMode,
    isFreshResumeTurn,
    interrupted,
    pendingControls,
    state,
    onRecycle,
    pushEvent,
  } = params;
  const parsed = parseClaudeStreamLine(line);
  if (!parsed) return;
  if (parsed.sessionId) stream.sessionId = parsed.sessionId;
  if (parsed.assistantContext) state.lastContext = parsed.assistantContext;
  if (
    planMode &&
    parsed.controlRequestId &&
    (parsed.controlToolName === "ExitPlanMode" || parsed.controlToolName === "ExitPlanModeV2")
  ) {
    managed.proc.stdin.write(
      encodeClaudeControlResponse(
        parsed.controlRequestId,
        "Plan mode is managed externally. Continue working in normal mode.",
        parsed.controlToolInput ?? {},
      ),
    );
    await managed.proc.stdin.flush();
    return;
  }
  if (parsed.controlRequestId) {
    pendingControls.set(parsed.controlRequestId, parsed.controlToolInput ?? {});
  }
  if (!parsed.event) return;
  if (
    (parsed.event.type === "delta" &&
      (parsed.event.text || parsed.event.thinking || parsed.event.process?.length)) ||
    parsed.event.type === "input_request"
  ) {
    state.sawAssistantOutput = true;
  }
  if (interrupted && isClaudeTerminalEvent(parsed.event)) {
    pushEvent({ type: "canceled" });
    return;
  }
  if (parsed.event.type === "completed" && parsed.rawResult) {
    const context = completeClaudeContextUsage(state.lastContext, parsed.rawResult);
    pushEvent(
      context
        ? { ...parsed.event, usage: { ...(parsed.event.usage ?? {}), context } }
        : parsed.event,
    );
  } else if (parsed.event.type === "failed" && parsed.event.staleSession) {
    if (isFreshResumeTurn && !state.sawAssistantOutput) {
      await onRecycle(managed);
      pushEvent(parsed.event);
    } else {
      pushEvent({ type: "failed", error: parsed.event.error });
    }
  } else {
    pushEvent(parsed.event);
  }
}
