import type { ManagedProcess } from "@agentx/plugin-sdk";

export interface SharedLineStream {
  lines: string[];
  ended: boolean;
  waiter: (() => void) | null;
  sessionId: string;
  claimTimeoutMs: number;
  offerBackgroundTurn: (sessionKey: string) => boolean;
  onRecycle: () => Promise<void>;
}

export interface LineStreamOptions {
  fallbackSessionId: string;
  backgroundTurnClaimTimeoutMs?: number;
  offerBackgroundTurn?: (sessionKey: string) => boolean;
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
    onRecycle: options.onRecycle,
  };
  managed.userData.set(STREAM_KEY, stream);

  void (async () => {
    const reader = managed.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const enqueueChunkLines = (chunkLines: string[]) => {
      if (chunkLines.length === 0) return;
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
      const w = stream.waiter;
      stream.waiter = null;
      w?.();
    }
  })();

  return stream;
}

function findFirstTerminalResultIndex(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>).type === "result"
      ) {
        return i;
      }
    } catch {
      // Ignore malformed JSON line.
    }
  }
  return -1;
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
}

/**
 * Immediately releases or recycles a pending (not yet adopted) background claim on a process
 * when the host cancels, times out, or drops adoption.
 */
export function abandonPendingClaudeBackgroundTurn(managed: ManagedProcess): void {
  if (!managed.hasPendingBackgroundClaim) return;
  const stream = getExistingLineStream(managed);
  if (stream) {
    discardOrRecycleUnadoptedTurn(managed, stream);
  }
  managed.abandonBackgroundClaim();
  if (stream && managed.isAlive && stream.lines.length > 0) {
    drainIdleBufferedLines(managed, stream);
  }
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
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return;
    payload = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  if (typeof payload.session_id === "string" && payload.session_id.trim()) {
    stream.sessionId = payload.session_id.trim();
  }

  if (startsClaudeBackgroundTurn(payload)) {
    const claimed = managed.claimBackgroundTurn(stream.claimTimeoutMs, () => {
      // Unadopted claim expired: splice completed turn or recycle if Claude is still mid-turn.
      discardOrRecycleUnadoptedTurn(managed, stream);
      if (managed.isAlive && stream.lines.length > 0) {
        queueMicrotask(() => drainIdleBufferedLines(managed, stream));
      }
    });
    if (claimed) {
      // Unshift (not push) so lines shifted from a multi-turn batch stay ahead of their own result.
      stream.lines.unshift(line);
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
