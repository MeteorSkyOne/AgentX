import { type RuntimeInput, RuntimeSteerUncertainError } from "@agentx/plugin-sdk";
import { type AgyRecord, AgyRpcError, strVal } from "./model.ts";
import { buildAgyPromptBlocks } from "./protocol.ts";
import type { AgyRpcClient } from "./rpc.ts";

type PromptResult = AgyRecord | undefined;
type Prompt = Promise<PromptResult>;

/**
 * AGY 1.6.1 answers the previous session/prompt with end_turn when another
 * prompt takes over. Only the last response finishes the logical AgentX turn.
 * Session updates and permission requests still have a single consumer.
 */
export class AgyPromptTurn {
  private current: Prompt | null;
  private pending?: { prompt: Prompt; ack: ReturnType<typeof Promise.withResolvers<void>> };
  private readonly done = Promise.withResolvers<PromptResult>();
  readonly result = this.done.promise;

  constructor(
    private readonly rpc: Pick<AgyRpcClient, "callMap" | "isClosed">,
    private readonly sessionId: string,
    input: RuntimeInput,
    private readonly signal: AbortSignal,
    private readonly recycle: () => Promise<void>,
    private readonly timeoutMs = 10_000,
  ) {
    this.current = this.dispatch(input);
  }

  private dispatch(input: RuntimeInput): Prompt {
    const prompt = this.rpc.callMap("session/prompt", {
      sessionId: this.sessionId,
      prompt: buildAgyPromptBlocks(input),
    });
    void prompt.then(
      (result) => this.settle(prompt, result),
      (error) => this.settle(prompt, undefined, error),
    );
    return prompt;
  }

  canSteer(): boolean {
    return !!this.current && !this.pending && !this.signal.aborted && !this.rpc.isClosed;
  }

  async steer(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.canSteer()) throw new Error("No available Antigravity turn to steer");
    if (input.attachments.length) throw new Error("Cannot steer with attachments");

    const ack = Promise.withResolvers<void>();
    this.pending = { prompt: this.dispatch(input), ack };
    const abort = () => this.uncertain("aborted before acknowledgment");
    // Bound the handoff only. The replacement prompt may run for minutes.
    const timer = setTimeout(() => this.uncertain("acknowledgment timed out"), this.timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", abort, { once: true });
    this.signal.addEventListener("abort", abort, { once: true });
    try {
      await ack.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.signal.removeEventListener("abort", abort);
    }
  }

  private settle(prompt: Prompt, result: PromptResult, error?: unknown): void {
    const next = this.pending;
    if (next) {
      if (prompt === next.prompt && error instanceof AgyRpcError) {
        // Explicit rejection: keep the original request and the queued message.
        this.pending = undefined;
        next.ack.reject(error);
        return;
      }
      if (error || strVal(result, "stopReason") !== "end_turn") {
        this.uncertain(error instanceof Error ? error.message : "unexpected prompt boundary");
        return;
      }
      // Some peers acknowledge the new request directly and keep the first open.
      if (prompt === this.current) this.current = next.prompt;
      this.pending = undefined;
      next.ack.resolve();
      return;
    }
    if (prompt !== this.current) return;
    this.current = null;
    if (error) this.done.reject(error);
    else this.done.resolve(result);
  }

  private uncertain(reason: string): void {
    if (!this.pending) return;
    const { ack } = this.pending;
    this.pending = undefined;
    this.current = null;
    const error = new RuntimeSteerUncertainError(`Antigravity steer delivery uncertain: ${reason}`);
    ack.reject(error);
    void this.recycle();
    this.done.resolve({ stopReason: "cancelled" });
  }
}
