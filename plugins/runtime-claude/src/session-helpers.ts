import type { ManagedProcess, RuntimeEvent } from "@agentx/plugin-sdk";
import {
  abandonPendingClaudeBackgroundTurn,
  clearPendingClaimForForegroundTurn,
  type DetachedBackgroundQueue,
  drainIdleBufferedLines,
  offerPendingBackgroundTurns,
  type SharedLineStream,
} from "./background.ts";
import {
  encodeClaudeControlResponse,
  encodeClaudeStopTaskRequest,
  parseClaudeStreamLine,
} from "./protocol.ts";
import { drainStreamUntilTerminal } from "./stream.ts";
import { getExistingClaudeTaskRegistry } from "./tasks.ts";
import { ClaudeTurnState } from "./turn-state.ts";

export interface PendingClaudeControl {
  toolName: string;
  questionKey: string;
  toolInput: Record<string, unknown>;
}

export function isClaudeTerminalEvent(ev: RuntimeEvent): boolean {
  return ev.type === "completed" || ev.type === "failed" || ev.type === "canceled";
}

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
  const state = new ClaudeTurnState();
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
      if (parsed.rawPayload) {
        const prog = state.progress.track(parsed.rawPayload);
        if (prog) pushEvent({ type: "delta", text: "", ...prog });
        if (parsed.rawPayload.type === "system") {
          for (const ev of state.handleSystemPayload(parsed.rawPayload)) pushEvent(ev);
          continue;
        }
      }
      if (!parsed.event) continue;
      if (parsed.event.type === "delta") {
        const delta = state.handleAssistantOrUserDelta({
          event: parsed.event,
          textBlocks: parsed.textBlocks,
          parentToolUseId: parsed.parentToolUseId,
          assistantContext: parsed.assistantContext,
        });
        if (delta) pushEvent(delta);
      } else if (parsed.event.type === "completed") {
        for (const ev of state.completeTurn(parsed.event, parsed.rawResult)) pushEvent(ev);
      } else if (parsed.event.type === "failed" && parsed.event.staleSession) {
        pushEvent({ type: "failed", error: parsed.event.error });
      } else {
        pushEvent(parsed.event);
      }
    }
    if (!isTurnDone()) {
      canceled = signal.aborted;
      if (canceled) {
        pushEvent({ type: "canceled" });
      } else if (state.accumulatedText) {
        pushEvent(state.finalizeEof());
      } else {
        pushEvent({ type: "completed" });
      }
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

export async function processClaudeTurnLine(params: {
  line: string;
  managed: ManagedProcess;
  stream: SharedLineStream;
  planMode: boolean;
  isFreshResumeTurn: boolean;
  interrupted: boolean;
  pendingControls: Map<string, PendingClaudeControl>;
  state: ClaudeTurnState;
  onExitPlanMode?: () => Promise<void>;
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
    onExitPlanMode,
    onRecycle,
    pushEvent,
  } = params;
  const parsed = parseClaudeStreamLine(line);
  if (!parsed) return;
  if (parsed.sessionId) stream.sessionId = parsed.sessionId;
  if (parsed.rawPayload) {
    const prog = state.progress.track(parsed.rawPayload);
    if (prog) pushEvent({ type: "delta", text: "", ...prog });
    if (parsed.rawPayload.type === "system") {
      for (const ev of state.handleSystemPayload(parsed.rawPayload)) pushEvent(ev);
      return;
    }
  }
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
    await onExitPlanMode?.();
    return;
  }
  if (parsed.controlRequestId) {
    pendingControls.set(parsed.controlRequestId, {
      toolName: parsed.controlToolName ?? "tool",
      questionKey: parsed.controlQuestionKey ?? "",
      toolInput: parsed.controlToolInput ?? {},
    });
  }
  if (!parsed.event) return;
  if (parsed.event.type === "delta") {
    const delta = state.handleAssistantOrUserDelta({
      event: parsed.event,
      textBlocks: parsed.textBlocks,
      parentToolUseId: parsed.parentToolUseId,
      assistantContext: parsed.assistantContext,
    });
    if (delta) pushEvent(delta);
    return;
  }
  if (parsed.event.type === "input_request") {
    state.sawAssistantOutput = true;
    pushEvent(parsed.event);
    return;
  }
  if (interrupted && isClaudeTerminalEvent(parsed.event)) {
    pushEvent({ type: "canceled" });
    return;
  }
  if (parsed.event.type === "completed") {
    for (const ev of state.completeTurn(parsed.event, parsed.rawResult)) pushEvent(ev);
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

export async function stopClaudeSubagentByToolCall(
  managed: ManagedProcess,
  turnState: ClaudeTurnState | null,
  toolCallId: string,
): Promise<void> {
  if (!managed.isAlive) {
    throw new Error("Claude process is no longer alive");
  }
  let taskId = turnState?.background.taskIdForToolCall(toolCallId);
  if (!taskId) {
    const reg = getExistingClaudeTaskRegistry(managed);
    const match = reg
      ?.snapshot()
      .find((t) => t.toolCallId === toolCallId && t.status === "running");
    taskId = match?.id;
  }
  if (!taskId) {
    throw new Error("No running subagent for this tool call");
  }
  const reqId = `stop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  managed.proc.stdin.write(encodeClaudeStopTaskRequest(reqId, taskId));
  await managed.proc.stdin.flush();
}

export async function acquireClaudeTurnWithReacquire(params: {
  managed: ManagedProcess;
  stream: SharedLineStream;
  signal: AbortSignal;
  reacquireManaged?: () => Promise<ManagedProcess>;
  bindStream: (proc: ManagedProcess) => SharedLineStream;
  onManagedReplaced: (proc: ManagedProcess, stream: SharedLineStream) => void;
}): Promise<() => void> {
  clearPendingClaimForForegroundTurn(params.managed, params.stream);
  try {
    return await params.managed.acquireTurn(params.signal);
  } catch (err) {
    if (params.signal.aborted || params.managed.isAlive || !params.reacquireManaged) {
      throw err;
    }
    const fresh = await params.reacquireManaged();
    const freshStream = params.bindStream(fresh);
    params.onManagedReplaced(fresh, freshStream);
    return await fresh.acquireTurn(params.signal);
  }
}

export async function cancelClaudeTurnAndSync(params: {
  managed: ManagedProcess;
  stream: SharedLineStream;
  interruptTimeoutMs: number;
  interrupt: () => Promise<void>;
  onRecycle: (proc: ManagedProcess) => Promise<void>;
  pushCanceled: () => void;
}): Promise<void> {
  await params.interrupt();
  const boundaryConfirmed = await drainStreamUntilTerminal({
    stream: params.stream,
    isAlive: () => params.managed.isAlive,
    timeoutMs: params.interruptTimeoutMs,
    parseLine: (line) => {
      const parsed = parseClaudeStreamLine(line);
      return parsed
        ? {
            sessionId: parsed.sessionId,
            terminal: Boolean(parsed.event && isClaudeTerminalEvent(parsed.event)),
          }
        : null;
    },
  });
  if (!boundaryConfirmed) {
    await params.onRecycle(params.managed);
  }
  params.pushCanceled();
}

export async function adoptClaudeBackgroundTurn(params: {
  managed: ManagedProcess;
  stream: SharedLineStream;
  detachedTurns?: DetachedBackgroundQueue;
  signal: AbortSignal;
  isTurnDone: () => boolean;
  resetForAdoptedTurn: (markDispatched: boolean) => void;
  pushEvent: (ev: RuntimeEvent) => void;
  onRecycle: (proc: ManagedProcess) => Promise<void>;
  consumeStream: (releaseTurn: () => void, signal: AbortSignal) => Promise<void>;
  trackActiveSend: (p: Promise<void>) => void;
}): Promise<void> {
  const { managed, stream, detachedTurns, signal } = params;
  const detachedLines = detachedTurns?.adopt(managed.key) ?? null;
  if (detachedLines !== null) {
    if (signal.aborted) {
      detachedTurns?.clearKey(managed.key);
      abandonPendingClaudeBackgroundTurn(managed);
      throw new Error("Background turn adoption aborted");
    }
    params.trackActiveSend(
      Promise.resolve().then(() => {
        params.resetForAdoptedTurn(false);
        consumeDetachedClaudeTurnLines({
          managed,
          stream,
          detachedTurns,
          lines: detachedLines,
          signal,
          isTurnDone: params.isTurnDone,
          pushEvent: params.pushEvent,
        });
      }),
    );
    return;
  }

  const releaseTurn = managed.adoptBackgroundClaim();
  if (!releaseTurn) {
    throw new Error("No claimed Claude background turn to adopt");
  }
  stream.streamingOfferDeferred = false;
  if (signal.aborted) {
    detachedTurns?.clearKey(managed.key);
    stream.lines.length = 0;
    void managed.kill();
    releaseTurn();
    await params.onRecycle(managed);
    throw new Error("Background turn adoption aborted");
  }

  params.resetForAdoptedTurn(true);
  params.trackActiveSend(Promise.resolve().then(() => params.consumeStream(releaseTurn, signal)));
}
