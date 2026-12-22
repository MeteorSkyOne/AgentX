import {
  type AgentRuntimeProvider,
  type AgentSessionHandle,
  definePlugin,
  type RuntimeEvent,
  type RuntimeInput,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { inspectFakeLimits, inspectFakeSkills } from "./inspect.ts";

export interface FakeRuntimeOptions {
  chunkDelayMs?: number;
}

let fakeQuestionSeq = 0;

class FakeSession implements AgentSessionHandle {
  private readonly sessionId: string;
  private readonly chunkDelayMs: number;
  private readonly queue: RuntimeEvent[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  private done = false;
  private pendingQuestionId: string | null = null;
  private pendingAnswer: ((answer: string | null) => void) | null = null;

  constructor(sessionKey: string, chunkDelayMs: number) {
    this.sessionId = `fake:${sessionKey}`;
    this.chunkDelayMs = chunkDelayMs;
  }

  private push(ev: RuntimeEvent): void {
    if (this.done) return;
    this.queue.push(ev);
    if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
      this.done = true;
    }
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      this.push({ type: "failed", error: "FakeSession is closed" });
      return;
    }
    this.done = false;

    try {
      if (signal?.aborted) {
        this.push({ type: "canceled" });
        return;
      }

      const prompt = input.prompt.trim();
      if (prompt.startsWith("[ask]")) {
        const question = prompt.slice(5).trim() || "Proceed?";
        const qid = `q_${Date.now()}_${++fakeQuestionSeq}`;
        this.pendingQuestionId = qid;
        this.push({
          type: "input_request",
          request: {
            questionId: qid,
            question,
            options: [{ label: "proceed" }, { label: "cancel" }],
          },
        });

        const answer = await new Promise<string | null>((resolve) => {
          if (signal?.aborted || this.closed) {
            resolve(null);
            return;
          }
          const finish = (val: string | null) => {
            signal?.removeEventListener("abort", onAbort);
            this.pendingAnswer = null;
            this.pendingQuestionId = null;
            resolve(val);
          };
          const onAbort = () => finish(null);
          signal?.addEventListener("abort", onAbort, { once: true });
          this.pendingAnswer = finish;
        });

        if (answer === null || signal?.aborted || this.closed) {
          this.push({ type: "canceled" });
          return;
        }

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
      const chunks = reply.match(/.{1,12}/gsu) ?? [reply];
      for (const chunk of chunks) {
        if (signal?.aborted || this.closed) {
          this.push({ type: "canceled" });
          return;
        }
        this.push({ type: "delta", text: chunk });
        if (this.chunkDelayMs > 0) {
          await sleepAbortable(this.chunkDelayMs, signal);
        }
      }

      if (signal?.aborted || this.closed) {
        this.push({ type: "canceled" });
        return;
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
    } catch (err) {
      this.push({
        type: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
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
    const pending = this.pendingAnswer;
    this.pendingAnswer = null;
    this.pendingQuestionId = null;
    pending?.(null);
    this.done = true;
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async respondToInputRequest(questionId: string, answer: string): Promise<void> {
    if (!this.pendingAnswer || this.pendingQuestionId !== questionId) {
      throw new Error(`No pending fake input request "${questionId}"`);
    }
    const resolve = this.pendingAnswer;
    this.pendingAnswer = null;
    this.pendingQuestionId = null;
    resolve(answer);
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
        getLimits: ({ agent }) => inspectFakeLimits(agent),
        listSkills: ({ agent, workspace, configWorkspace }) =>
          inspectFakeSkills(agent, workspace, configWorkspace),
      };
      await ctx.effect(() => registry.register(provider));
    },
  });
}

export default createFakeRuntimePlugin();
