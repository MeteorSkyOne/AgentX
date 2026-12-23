import { expect, vi } from "bun:test";

// Run the queue and its promise continuations on either side of the deadline.
// A busy runner can pause the entire process for longer than the shutdown budget.
export async function expectDeadline(
  ms: number,
  start: (now: number) => Promise<unknown>,
  timing: "at" | "before" = "at",
) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const now = Date.now();
    const operation = Promise.allSettled([start(now)]);
    async function finished() {
      // Inspect without waiting on a hung callback, and preserve any original failure.
      const result = await Promise.race([operation, Promise.resolve(null)]);
      if (!result) return false;
      if (result[0].status === "rejected") throw result[0].reason;
      return true;
    }
    await vi.advanceTimersByTimeAsync(ms - 1);
    if (timing === "at") {
      expect(await finished(), `operation finished before ${ms}ms`).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(await finished(), `operation still pending ${timing} ${ms}ms`).toBe(true);
    return now + ms;
  } finally {
    vi.useRealTimers();
  }
}
