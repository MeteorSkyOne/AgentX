import { afterEach, expect, test } from "bun:test";
import { ProcessPool, type RuntimeEvent } from "@agentx/plugin-sdk";
import { DetachedBackgroundQueue, getOrStartLineStream } from "../src/background.ts";
import {
  acquireClaudeTurnWithReacquire,
  adoptClaudeBackgroundTurn,
  consumeDetachedClaudeTurnLines,
  isClaudeTerminalEvent,
  processClaudeTurnLine,
  stopClaudeSubagentByToolCall,
} from "../src/session-helpers.ts";
import { ClaudeTurnState } from "../src/turn-state.ts";

const pools: ProcessPool[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.shutdown();
});

async function setup() {
  const pool = new ProcessPool();
  pools.push(pool);
  const create = (key: string) => pool.getOrCreate(key, { cmd: ["cat"], cwd: process.cwd() });
  const managed = await create("test");
  const detachedTurns = new DetachedBackgroundQueue();
  const bindStream = (proc: typeof managed) =>
    getOrStartLineStream(proc, {
      fallbackSessionId: "sid",
      detachedTurns,
      onRecycle: async () => {},
    });
  const stream = bindStream(managed);
  const events: RuntimeEvent[] = [];
  const controller = new AbortController();
  const sends: Promise<void>[] = [];
  const opts = {
    managed,
    stream,
    detachedTurns,
    signal: controller.signal,
    isTurnDone: () => events.some(isClaudeTerminalEvent),
    pushEvent: (ev: RuntimeEvent) => {
      events.push(ev);
    },
    trackActiveSend: (p: Promise<void>) => sends.push(p),
    resetForAdoptedTurn: () => {},
    onRecycle: async () => {},
    consumeStream: async (release: () => void) => release(),
  };
  return { opts, events, controller, sends, create, bindStream };
}
const mixed = JSON.stringify({
  type: "assistant",
  session_id: "sid",
  message: {
    content: [
      { type: "tool_use", id: "a", name: "Read" },
      { type: "text", text: "Checked files" },
      { type: "tool_use", id: "b", name: "Edit" },
      { type: "text", text: "Edited code" },
    ],
  },
});
const final = JSON.stringify({ type: "result", subtype: "success", result: "Edited code" });
const expected =
  "<!-- process-break:1 -->\n\nChecked files\n\n<!-- process-break:2 -->\n\nEdited code";

test("Claude preserves text and tool order in one message in live and detached turns", async () => {
  const { opts, events, sends } = await setup();
  const state = new ClaudeTurnState();
  const input = {
    ...opts,
    state,
    planMode: false,
    isFreshResumeTurn: false,
    interrupted: false,
    pendingControls: new Map(),
  };
  for (const line of [mixed, final]) await processClaudeTurnLine({ ...input, line });
  expect(state.accumulatedText.trim()).toBe(expected);
  const first = events[0];
  expect(first?.type === "delta" && first.text.trim()).toBe(expected);
  expect(events.at(-1)).toMatchObject({ type: "completed", text: expected });
  events.length = 0;
  opts.detachedTurns.enqueue("test", [
    "malformed",
    JSON.stringify({ type: "system", subtype: "init" }),
    mixed,
    final,
  ]);
  expect(opts.detachedTurns.offerNextIfIdle("test", () => true)).toBe(true);
  await adoptClaudeBackgroundTurn(opts);
  await Promise.all(sends);
  expect(events.at(-1)).toMatchObject({ type: "completed", text: expected });
  events.length = 0;
  consumeDetachedClaudeTurnLines({ ...opts, lines: [mixed] });
  expect(events.at(-1)).toMatchObject({ type: "completed", text: expected });
});

test("empty, failed and aborted background turns do not leak text into another turn", async () => {
  const { opts, events, controller, sends } = await setup();
  consumeDetachedClaudeTurnLines({ ...opts, lines: [] });
  expect(events).toEqual([{ type: "completed" }]);
  events.length = 0;
  consumeDetachedClaudeTurnLines({
    ...opts,
    lines: [
      JSON.stringify({
        type: "result",
        is_error: true,
        result: "No conversation found with session id xyz",
      }),
    ],
  });
  expect(events.at(-1)?.type).toBe("failed");
  events.length = 0;
  expect(opts.managed.claimBackgroundTurn(1000)).toBe(true);
  await adoptClaudeBackgroundTurn(opts);
  await Promise.all(sends);
  expect(opts.managed.isBusy).toBe(false);
  expect(opts.managed.claimBackgroundTurn(1000)).toBe(true);
  controller.abort();
  await expect(adoptClaudeBackgroundTurn(opts)).rejects.toThrow("aborted");
  consumeDetachedClaudeTurnLines({ ...opts, lines: [mixed] });
  expect(events).toEqual([{ type: "canceled" }]);
  opts.detachedTurns.enqueue("test", [mixed]);
  opts.detachedTurns.offerNextIfIdle("test", () => true);
  await expect(adoptClaudeBackgroundTurn(opts)).rejects.toThrow("aborted");
  await expect(adoptClaudeBackgroundTurn(opts)).rejects.toThrow("No claimed");
});

test("live work keeps the right task id when old processes are replaced", async () => {
  const { opts, create, bindStream } = await setup();
  const state = new ClaudeTurnState();
  state.handleSystemPayload({
    type: "system",
    subtype: "task_started",
    task_id: "task",
    tool_use_id: "call",
    is_backgrounded: true,
  });
  await stopClaudeSubagentByToolCall(opts.managed, state, "call");
  await expect(stopClaudeSubagentByToolCall(opts.managed, state, "unknown")).rejects.toThrow(
    "No running",
  );
  await opts.managed.kill();
  await expect(stopClaudeSubagentByToolCall(opts.managed, state, "call")).rejects.toThrow(
    "no longer alive",
  );
  let replaced = "";
  const release = await acquireClaudeTurnWithReacquire({
    ...opts,
    reacquireManaged: () => create("new"),
    bindStream,
    onManagedReplaced: (p) => {
      replaced = p.key;
    },
  });
  expect(replaced).toBe("new");
  release();
});
