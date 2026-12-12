import {
  type AgentRuntimeProvider,
  type AgentSessionHandle,
  definePlugin,
  type RuntimeEvent,
  type RuntimeInput,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";

export interface FakeRuntimeOptions {
  chunkDelayMs?: number;
}

class FakeSession implements AgentSessionHandle {
  private readonly sessionId: string;
  private readonly chunkDelayMs: number;
  private readonly queue: RuntimeEvent[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  private done = false;
  private pendingAnswer: ((answer: string) => void) | null = null;

  constructor(sessionKey: string, chunkDelayMs: number) {
    this.sessionId = `fake:${sessionKey}`;
    this.chunkDelayMs = chunkDelayMs;
  }

  private push(ev: RuntimeEvent): void {
    this.queue.push(ev);
    if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
      this.done = true;
    }
    this.waiter?.();
    this.waiter = null;
  }

  async send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("FakeSession is closed");
    this.done = false;

    const prompt = input.prompt.trim();
    if (prompt.startsWith("[ask]")) {
      const question = prompt.slice(5).trim() || "Proceed?";
      const qid = `q_${Date.now()}`;
      this.push({
        type: "input_request",
        request: {
          questionId: qid,
          question,
          options: [{ label: "proceed" }, { label: "cancel" }],
        },
      });
      const answer = await new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Canceled"));
          return;
        }
        const onAbort = () => reject(new Error("Canceled"));
        signal?.addEventListener("abort", onAbort, { once: true });
        this.pendingAnswer = (ans) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(ans);
        };
      });
      const reply = `Fake received answer: ${answer}`;
      this.push({ type: "delta", text: reply });
      this.push({ type: "completed", text: reply });
      return;
    }

    this.push({
      type: "delta",
      text: "",
      plan: {
        explanation: "Fake runtime step plan",
        steps: [
          { step: "Analyze prompt", status: "completed" },
          { step: "Generate reply", status: "in_progress" },
        ],
      },
    });

    const reply = `Fake reply: ${prompt}`;
    const chunks = reply.match(/.{1,12}/g) ?? [reply];
    for (const chunk of chunks) {
      if (signal?.aborted || this.closed) {
        this.push({ type: "canceled" });
        return;
      }
      this.push({ type: "delta", text: chunk });
      if (this.chunkDelayMs > 0) {
        await Bun.sleep(this.chunkDelayMs);
      }
    }

    this.push({
      type: "completed",
      text: reply,
      plan: {
        steps: [
          { step: "Analyze prompt", status: "completed" },
          { step: "Generate reply", status: "completed" },
        ],
      },
    });
  }

  async *events(): AsyncIterable<RuntimeEvent> {
    while (!this.done || this.queue.length > 0) {
      if (this.queue.length === 0) {
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
      }
      while (this.queue.length > 0) {
        const ev = this.queue.shift();
        if (ev) yield ev;
      }
    }
  }

  currentSessionId(): string {
    return this.sessionId;
  }

  isAlive(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.done = true;
    this.waiter?.();
  }

  async respondToInputRequest(_questionId: string, answer: string): Promise<void> {
    this.pendingAnswer?.(answer);
    this.pendingAnswer = null;
  }
}

export function createFakeRuntimePlugin(options: FakeRuntimeOptions = {}) {
  const chunkDelayMs = options.chunkDelayMs ?? 10;

  return definePlugin({
    manifest: {
      id: "@agentx/plugin-runtime-fake",
      name: "Fake Runtime",
      version: "2.0.0",
      description: "In-process deterministic runtime for testing and smoke validation",
      inject: { required: ["runtimes"], optional: [] },
      permissions: ["runtime:register"],
      contributes: { runtimes: ["fake"] },
    },
    async setup(ctx) {
      const registry = ctx.service("runtimes");
      const provider: AgentRuntimeProvider = {
        kind: "fake",
        displayName: "Fake (Test)",
        async startSession(req: StartSessionRequest) {
          return new FakeSession(req.sessionKey, chunkDelayMs);
        },
      };
      await ctx.effect(() => registry.register(provider));
    },
  });
}

export default createFakeRuntimePlugin();
