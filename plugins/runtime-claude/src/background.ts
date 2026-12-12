import type { ManagedProcess } from "@agentx/plugin-sdk";
import type {
  ClaudeBackgroundTurnOffer,
  DetachedBackgroundQueue,
  SharedLineStream,
} from "./stream.ts";
import { getExistingClaudeTaskRegistry } from "./tasks.ts";

export {
  type ClaudeBackgroundTurnOffer,
  DetachedBackgroundQueue,
  type LineReadResult,
  readNextStreamLine,
  type SharedLineStream,
} from "./stream.ts";

export interface LineStreamOptions {
  fallbackSessionId: string;
  backgroundTurnClaimTimeoutMs?: number;
  offerBackgroundTurn?: ClaudeBackgroundTurnOffer;
  detachedTurns?: DetachedBackgroundQueue;
  onRecycle: () => Promise<void>;
}

const STREAM_KEY = "claude.stdoutStream";

export function getExistingLineStream(managed: ManagedProcess): SharedLineStream | undefined {
  return managed.userData.get(STREAM_KEY) as SharedLineStream | undefined;
}

/**
 * Attaches or updates the single background stdout line pump bound to a persistent
 * Claude `ManagedProcess` lifetime.
 */
export function getOrStartLineStream(
  managed: ManagedProcess,
  options: LineStreamOptions,
): SharedLineStream {
  const existing = managed.userData.get(STREAM_KEY) as SharedLineStream | undefined;
  const offer = options.offerBackgroundTurn ?? (() => false);
  const claimTimeoutMs = options.backgroundTurnClaimTimeoutMs ?? 30_000;
  if (existing) {
    if (
      existing.sessionId.startsWith("claude:") &&
      !options.fallbackSessionId.startsWith("claude:")
    ) {
      existing.sessionId = options.fallbackSessionId;
    }
    existing.offerBackgroundTurn = offer;
    existing.claimTimeoutMs = claimTimeoutMs;
    existing.detachedTurns = options.detachedTurns;
    existing.onRecycle = options.onRecycle;
    return existing;
  }

  const stream: SharedLineStream = {
    lines: [],
    ended: false,
    waiter: null,
    sessionId: options.fallbackSessionId,
    claimTimeoutMs,
    offerBackgroundTurn: offer,
    detachedTurns: options.detachedTurns,
    streamingOfferDeferred: false,
    onRecycle: options.onRecycle,
  };
  managed.userData.set(STREAM_KEY, stream);

  void (async () => {
    const reader = managed.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const enqueueChunkLines = (chunkLines: string[]) => {
      if (chunkLines.length === 0) return;
      const taskRegistry = getExistingClaudeTaskRegistry(managed);
      if (taskRegistry) {
        for (const line of chunkLines) {
          taskRegistry.observeLine(line);
        }
      }
      stream.lines.push(...chunkLines);
      if (managed.isBusy || stream.waiter !== null) {
        const w = stream.waiter;
        stream.waiter = null;
        w?.();
      } else {
        drainIdleBufferedLines(managed, stream);
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunkLines: string[] = [];
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) chunkLines.push(line);
          nl = buffer.indexOf("\n");
        }
        enqueueChunkLines(chunkLines);
      }
      const tail = buffer.trim();
      if (tail) enqueueChunkLines([tail]);
    } finally {
      reader.releaseLock();
      stream.ended = true;
      getExistingClaudeTaskRegistry(managed)?.processExited();
      const w = stream.waiter;
      stream.waiter = null;
      w?.();
    }
  })();

  return stream;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function findFirstTerminalResultIndex(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw) continue;
    const parsed = parseJsonObject(raw);
    if (parsed?.type === "result") {
      return i;
    }
  }
  return -1;
}

function respondToIdleControlRequest(
  managed: ManagedProcess,
  payload: Record<string, unknown>,
): void {
  if (payload.type !== "control_request") return;
  const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
  if (!requestId || !managed.isAlive) return;

  const request =
    typeof payload.request === "object" && payload.request !== null
      ? (payload.request as Record<string, unknown>)
      : {};
  const toolName = typeof request.tool_name === "string" ? request.tool_name : "";

  const inner =
    toolName === "AskUserQuestion"
      ? {
          behavior: "deny",
          message:
            "No interactive user is available for a background subagent. Continue with your best judgement.",
        }
      : { behavior: "allow" };

  const response = `${JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: inner,
    },
  })}\n`;

  try {
    managed.proc.stdin.write(response);
    void managed.proc.stdin.flush();
  } catch {
    // Ignore broken stdin if process exited concurrently.
  }
}

function filterCompletedTurnLines(managed: ManagedProcess, lines: string[]): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    const payload = parseJsonObject(line);
    if (payload?.type === "control_request") {
      respondToIdleControlRequest(managed, payload);
      continue;
    }
    kept.push(line);
  }
  return kept;
}

/**
 * Drains `stream.lines` completely before handing the process to a foreground turn or releasing
 * after cancel:
 * - Completed turns (up through their terminal `result`) are either detached into
 *   `DetachedBackgroundQueue` (`mode="detach"`) or discarded (`mode="discard"`), in arrival order.
 * - Idle `control_request` lines are answered with the idle policy; stray non-turn lines are dropped.
 * - Any unfinished streaming turn without a matching `result` kills the process synchronously and
 *   schedules a recycle so dirty stdout can never contaminate the next turn.
 */
export function flushBufferedLines(
  managed: ManagedProcess,
  stream: SharedLineStream,
  mode: "detach" | "discard",
): Promise<void> | null {
  stream.streamingOfferDeferred = false;
  if (!managed.isAlive) {
    stream.lines.length = 0;
    return null;
  }

  while (stream.lines.length > 0) {
    const raw = stream.lines[0];
    if (!raw) {
      stream.lines.shift();
      continue;
    }
    const payload = parseJsonObject(raw);
    if (!payload) {
      stream.lines.shift();
      continue;
    }
    if (typeof payload.session_id === "string" && payload.session_id.trim()) {
      stream.sessionId = payload.session_id.trim();
    }

    if (startsClaudeBackgroundTurn(payload)) {
      const resultIdx = findFirstTerminalResultIndex(stream.lines);
      if (resultIdx >= 0) {
        const completedLines = filterCompletedTurnLines(
          managed,
          stream.lines.splice(0, resultIdx + 1),
        );
        if (mode === "detach" && stream.detachedTurns && completedLines.length > 0) {
          stream.detachedTurns.enqueue(managed.key, completedLines);
        }
        continue;
      }
      stream.lines.length = 0;
      void managed.kill();
      return stream.onRecycle();
    }

    stream.lines.shift();
    if (payload.type === "control_request") {
      respondToIdleControlRequest(managed, payload);
    }
  }
  return null;
}

export function discardOrRecycleUnadoptedTurn(
  managed: ManagedProcess,
  stream: SharedLineStream,
): void {
  const resultIdx = findFirstTerminalResultIndex(stream.lines);
  if (resultIdx >= 0) {
    // Discard ONLY the completed unadopted turn, preserving any subsequent turns/requests.
    stream.lines.splice(0, resultIdx + 1);
    return;
  }
  // Claude CLI is still streaming an unadopted turn on stdout: kill synchronously so any
  // queued foreground turn never attaches to dirty stdout, then evict from ProcessPool.
  stream.lines.length = 0;
  void managed.kill();
  void stream.onRecycle();
}

/**
 * Drains leftover lines buffered during a just-completed turn back through the idle dispatcher
 * (handling same-batch background wakeups and idle control_requests before the next turn reads).
 */
export function drainIdleBufferedLines(managed: ManagedProcess, stream: SharedLineStream): void {
  while (!managed.isBusy && stream.waiter === null && managed.isAlive && stream.lines.length > 0) {
    const line = stream.lines.shift();
    if (line) {
      handleIdleClaudeLine(managed, stream, line);
    }
  }
  offerPendingBackgroundTurns(managed, stream);
}

/**
 * Offers queued detached turns first (in strict arrival order), then offers any deferred
 * in-flight streaming claim once detached turns ahead of it are drained.
 */
export function offerPendingBackgroundTurns(
  managed: ManagedProcess,
  stream: SharedLineStream,
): void {
  const detached = stream.detachedTurns;
  if (detached?.hasPending(managed.key)) {
    // Do not offer a detached turn while an already-offered streaming claim owns pendingOffers.
    if (managed.hasPendingBackgroundClaim && !stream.streamingOfferDeferred) return;
    const accepted = detached.offerNextIfIdle(managed.key, stream.offerBackgroundTurn);
    if (accepted) return;
  }
  if (stream.streamingOfferDeferred && managed.hasPendingBackgroundClaim) {
    stream.streamingOfferDeferred = false;
    // If the streaming turn already finished while waiting behind BG1, detach & re-offer cleanly!
    const resultIdx = findFirstTerminalResultIndex(stream.lines);
    if (resultIdx >= 0 && detached) {
      managed.abandonBackgroundClaim();
      drainIdleBufferedLines(managed, stream);
      return;
    }
    let accepted = false;
    try {
      accepted = stream.offerBackgroundTurn(managed.key);
    } catch {
      accepted = false;
    }
    if (!accepted) {
      discardOrRecycleUnadoptedTurn(managed, stream);
      managed.abandonBackgroundClaim();
    }
  }
}

/**
 * Resolves any pending background claim (or unconsumed idle buffer) before a foreground turn
 * acquires the process: detaches all already-completed buffered turns in order, answers idle
 * control requests, and recycles the process if an unfinished streaming turn remains.
 */
export function clearPendingClaimForForegroundTurn(
  managed: ManagedProcess,
  stream: SharedLineStream,
): void {
  if (managed.isBusy && !managed.hasPendingBackgroundClaim) return;
  if (!managed.hasPendingBackgroundClaim && stream.lines.length === 0) return;
  void flushBufferedLines(managed, stream, "detach");
  if (managed.hasPendingBackgroundClaim) {
    managed.abandonBackgroundClaim();
  }
}

/**
 * Immediately releases or recycles a pending (not yet adopted) background claim on a process
 * when the host cancels, times out, or drops adoption. Never re-offers abandoned turns.
 */
export function abandonPendingClaudeBackgroundTurn(managed: ManagedProcess): void {
  if (!managed.hasPendingBackgroundClaim) return;
  const stream = getExistingLineStream(managed);
  if (stream) {
    void flushBufferedLines(managed, stream, "discard");
  }
  managed.abandonBackgroundClaim();
}

/**
 * Reports whether an unread Claude stream-json line arriving while idle indicates
 * the agent autonomously started a new turn (e.g. reporting on a finished background
 * command/subagent).
 */
export function startsClaudeBackgroundTurn(payload: Record<string, unknown>): boolean {
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "assistant" || type === "user" || type === "result" || type === "stream_event") {
    return true;
  }
  if (type === "system") {
    return payload.subtype === "init";
  }
  return false;
}

/**
 * Handles stdout lines arriving on an idle persistent Claude process:
 * 1. If the line starts an autonomous background turn, claims the process turn lock
 *    with a bounded timeout and offers it to the host via `offerBackgroundTurn`.
 * 2. If it is a `control_request` from a background subagent while no foreground turn
 *    is attached, answers it (allowing regular tools and declining `AskUserQuestion`).
 * 3. Otherwise discards stray idle output so it never leaks into the next foreground turn.
 */
export function handleIdleClaudeLine(
  managed: ManagedProcess,
  stream: SharedLineStream,
  line: string,
): void {
  const payload = parseJsonObject(line);
  if (!payload) return;

  if (typeof payload.session_id === "string" && payload.session_id.trim()) {
    stream.sessionId = payload.session_id.trim();
  }

  if (startsClaudeBackgroundTurn(payload)) {
    // Check whether this turn ALREADY has its terminal `result` buffered in the current chunk.
    // If so, detach it from ManagedProcess so it never blocks a preparing foreground turn.
    stream.lines.unshift(line);
    const resultIdx = findFirstTerminalResultIndex(stream.lines);
    if (resultIdx >= 0 && stream.detachedTurns) {
      const completedLines = filterCompletedTurnLines(
        managed,
        stream.lines.splice(0, resultIdx + 1),
      );
      if (completedLines.length > 0) {
        stream.detachedTurns.enqueue(managed.key, completedLines);
      }
      return;
    }
    // Remove temporary unshift before taking a timed claim for an in-flight streaming turn.
    stream.lines.shift();

    const claimed = managed.claimBackgroundTurn(stream.claimTimeoutMs, () => {
      stream.streamingOfferDeferred = false;
      // Unadopted claim expired: splice completed turn or recycle if Claude is still mid-turn.
      discardOrRecycleUnadoptedTurn(managed, stream);
      if (managed.isAlive && stream.lines.length > 0) {
        queueMicrotask(() => drainIdleBufferedLines(managed, stream));
      }
    });
    if (claimed) {
      // Unshift (not push) so lines shifted from a multi-turn batch stay ahead of their own result.
      stream.lines.unshift(line);
      // If an earlier completed detached turn is queued ahead of this streaming turn, defer offering
      // this streaming turn until the detached turn(s) finish so arrival order is strictly preserved.
      if (stream.detachedTurns?.hasPending(managed.key)) {
        stream.streamingOfferDeferred = true;
        return;
      }
      let accepted = false;
      try {
        accepted = stream.offerBackgroundTurn(managed.key);
      } catch {
        accepted = false;
      }
      if (accepted) return;
      discardOrRecycleUnadoptedTurn(managed, stream);
      managed.abandonBackgroundClaim();
      return;
    }
  }

  respondToIdleControlRequest(managed, payload);
}
