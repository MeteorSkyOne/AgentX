import type {
  AgentSessionHandle,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/plugin-sdk";
import {
  encodeClaudeControlResponse,
  encodeClaudeUserMessage,
  parseClaudeStreamLine,
} from "./protocol.ts";

interface SharedLineStream {
  lines: string[];
  ended: boolean;
  waiter: (() => void) | null;
  sessionId: string;
}

const STREAM_KEY = "claude.stdoutStream";

function getOrStartLineStream(
  managed: ManagedProcess,
  fallbackSessionId: string,
): SharedLineStream {
  const existing = managed.userData.get(STREAM_KEY) as SharedLineStream | undefined;
  if (existing) return existing;

  const stream: SharedLineStream = {
    lines: [],
    ended: false,
    waiter: null,
    sessionId: fallbackSessionId,
  };
  managed.userData.set(STREAM_KEY, stream);

  // Single background stdout line pump bound to the ManagedProcess lifetime.
  void (async () => {
    const reader = managed.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) {
            stream.lines.push(line);
            stream.waiter?.();
            stream.waiter = null;
          }
          nl = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) {
        stream.lines.push(tail);
      }
    } finally {
      reader.releaseLock();
      stream.ended = true;
      stream.waiter?.();
      stream.waiter = null;
    }
  })();

  return stream;
}

export class ClaudePersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly stream: SharedLineStream;
  private readonly eventQueue: RuntimeEvent[] = [];
  private eventWaiter: (() => void) | null = null;
  private turnDone = false;
  private readonly pendingControls = new Map<string, Record<string, unknown>>();

  constructor(managed: ManagedProcess, sessionKey: string) {
    this.managed = managed;
    this.stream = getOrStartLineStream(managed, `claude:${sessionKey}`);
  }

  private pushEvent(ev: RuntimeEvent): void {
    this.eventQueue.push(ev);
    if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
      this.turnDone = true;
    }
    this.eventWaiter?.();
    this.eventWaiter = null;
  }

  async send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    const releaseTurn = await this.managed.acquireTurn(signal);
    this.turnDone = false;

    try {
      const prompt = input.context
        ? `${input.context}\n\nCurrent user message:\n${input.prompt}`
        : input.prompt;
      this.managed.proc.stdin.write(encodeClaudeUserMessage(prompt));
      await this.managed.proc.stdin.flush();

      while (!this.turnDone) {
        if (signal?.aborted) {
          this.pushEvent({ type: "canceled" });
          return;
        }
        const line = await this.nextLine(signal);
        if (line === null) {
          if (!this.turnDone) {
            this.pushEvent({
              type: "failed",
              error: "Claude process exited before completing turn",
            });
          }
          return;
        }

        const parsed = parseClaudeStreamLine(line);
        if (!parsed) continue;
        if (parsed.sessionId) {
          this.stream.sessionId = parsed.sessionId;
        }
        if (parsed.controlRequestId) {
          this.pendingControls.set(parsed.controlRequestId, parsed.controlToolInput ?? {});
        }
        if (parsed.event) {
          this.pushEvent(parsed.event);
        }
      }
    } catch (err) {
      if (!this.turnDone) {
        this.pushEvent({
          type: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.pendingControls.clear();
      releaseTurn();
    }
  }

  async *events(): AsyncIterable<RuntimeEvent> {
    while (!this.turnDone || this.eventQueue.length > 0) {
      if (this.eventQueue.length === 0) {
        await new Promise<void>((resolve) => {
          this.eventWaiter = resolve;
        });
      }
      while (this.eventQueue.length > 0) {
        const ev = this.eventQueue.shift();
        if (ev) yield ev;
      }
    }
  }

  currentSessionId(): string {
    return this.stream.sessionId;
  }

  isAlive(): boolean {
    return this.managed.isAlive;
  }

  async close(): Promise<void> {
    this.turnDone = true;
    this.eventWaiter?.();
  }

  async respondToInputRequest(questionId: string, answer: string): Promise<void> {
    const toolInput = this.pendingControls.get(questionId) ?? {};
    this.pendingControls.delete(questionId);
    this.managed.proc.stdin.write(encodeClaudeControlResponse(questionId, answer, toolInput));
    await this.managed.proc.stdin.flush();
  }

  private async nextLine(signal?: AbortSignal): Promise<string | null> {
    while (this.stream.lines.length === 0) {
      if (this.stream.ended || signal?.aborted) return null;
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        this.stream.waiter = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
    }
    return this.stream.lines.shift() ?? null;
  }
}
