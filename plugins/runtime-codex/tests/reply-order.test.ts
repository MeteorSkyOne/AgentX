import { describe, expect, test } from "bun:test";
import type { AgentGoal, RuntimeEvent } from "@agentx/plugin-sdk";
import { runCodexGoalTurn } from "../src/goal.ts";
import { applyCodexNotification, createTurnNotificationState } from "../src/notifications.ts";
import type { JsonRpcMessage, NotificationReadResult } from "../src/rpc.ts";

function live(events: RuntimeEvent[]) {
  let body = "";
  for (const e of events) {
    if (e.type === "delta") body = (e.clearText ? "" : body) + e.text;
  }
  return body;
}

function replay() {
  const state = createTurnNotificationState(null, "test");
  const events: RuntimeEvent[] = [];
  const send = (method: string, params: Record<string, unknown> = {}) => {
    events.push(...applyCodexNotification({ method, params }, state).events);
    return events.at(-1);
  };
  return { events, send };
}

describe("Codex public message order", () => {
  test("preserves initial tools, streamed commentary, intermediate tools and a corrected answer", () => {
    const { events, send } = replay();
    const tool = { type: "commandExecution", id: "t1" };
    send("item/started", { item: tool });
    send("item/completed", { item: tool });
    send("item/agentMessage/delta", { itemId: "a", delta: "检查" });
    send("item/agentMessage/delta", { itemId: "a", delta: "完成" });
    send("item/completed", {
      item: { type: "agentMessage", id: "a", text: "检查完成", phase: "commentary" },
    });
    send("item/started", { item: { ...tool, id: "t2" } });
    expect(live(events).trim()).toBe("<!-- process-break:2 -->\n\n检查完成");
    send("item/completed", { item: { ...tool, id: "t2" } });
    send("item/agentMessage/delta", { itemId: "b", delta: "已经" });
    send("item/completed", {
      item: { type: "agentMessage", id: "b", text: "已经修复", phase: "final_answer" },
    });
    const text = live(events);
    expect(text.trim()).toBe(
      "<!-- process-break:2 -->\n\n检查完成\n\n<!-- process-break:4 -->\n\n已经修复",
    );
    expect(send("turn/completed")).toMatchObject({ type: "completed", text });
  });

  test("interleaved ids, retries, plans, adjacent messages, duplicate and late completions", () => {
    const { events, send } = replay();
    send("item/completed", { item: { type: "agentMessage", id: "a", text: "First" } });
    send("item/completed", { item: { type: "agentMessage", id: "a", text: "First" } });
    send("item/completed", { item: { type: "agentMessage", text: "Next" } });
    expect(live(events)).toBe("First\n\nNext");
    send("item/started", { item: { type: "reasoning", text: "note" } });
    send("item/agentMessage/delta", { itemId: "drop", delta: "transient" });
    send("item/plan/delta", { itemId: "draft", delta: "draft" });
    send("error", { willRetry: true });
    expect(live(events)).not.toContain("transient");
    expect(live(events)).not.toContain("draft");
    send("item/agentMessage/delta", { itemId: "b", delta: "Ab" });
    send("item/plan/delta", { itemId: "p", delta: "first draft" });
    send("item/agentMessage/delta", { itemId: "b", delta: "c" });
    send("item/completed", { item: { type: "plan", id: "p", text: "Final plan" } });
    send("item/completed", { item: { type: "agentMessage", id: "b", text: "Abc" } });
    send("item/completed", { item: { type: "agentMessage", id: "empty", text: "" } });
    expect(live(events)).toContain("Abc\n\n<!-- process-break:1 -->\n\nFinal plan");
    expect(send("thread/closed")).toMatchObject({ type: "completed", text: live(events) });
  });

  test("a tool result during one message never splits its tokens or counts hidden deltas", () => {
    const { events, send } = replay();
    send("item/agentMessage/delta", { itemId: "a", delta: "word" });
    send("item/completed", { item: { type: "commandExecution", id: "late" } });
    send("item/agentMessage/delta", { itemId: "a", delta: "ing" });
    send("item/completed", { item: { type: "agentMessage", id: "a" } });
    send("item/completed", { item: { type: "agentMessage", id: "b", text: "done" } });
    expect(live(events).trim()).toBe(
      "<!-- process-break:0 -->\n\nwording\n\n<!-- process-break:1 -->\n\ndone",
    );
    expect(send("turn/completed")).toMatchObject({ type: "completed", text: live(events) });
  });

  test("goal and token notifications don't replace visible text; failed turns terminate", () => {
    const { send } = replay();
    expect(send("thread/goal/updated", { goal: { objective: "review" } })).toMatchObject({
      goal: { status: "active" },
    });
    expect(send("thread/goal/cleared")).toMatchObject({ goal: { status: "cleared" } });
    const tokenUsage = {
      last: { totalTokens: 12 },
      total: { totalTokens: 40 },
      modelContextWindow: 120,
    };
    send("thread/tokenUsage/updated", { tokenUsage });
    send("item/completed", { item: { type: "agentMessage", id: "a", text: "ok" } });
    expect(send("turn/completed", { turn: { tokenUsage } })).toMatchObject({
      text: "ok",
      usage: { context: { contextWindowTokens: 120 } },
    });
    expect(replay().send("error", { message: "failed" })).toMatchObject({ type: "failed" });
    expect(replay().send("turn/completed", { status: "interrupted" })).toMatchObject({
      type: "canceled",
    });
    expect(replay().send("thread/closed")).toMatchObject({ type: "failed" });
  });
});

async function goal(
  messages: JsonRpcMessage[],
  last: NotificationReadResult = { kind: "eof" },
  interrupt = false,
) {
  const events: RuntimeEvent[] = [];
  let goal: AgentGoal | null = null;
  let active = "";
  let reading = false;
  const queue = messages.slice();
  await runCodexGoalTurn({
    rpc: {
      call: async () => ({ goal: { objective: "review", status: "active" } }),
      getThreadTokenTotals: () => undefined,
      setThreadTokenTotals: () => {},
      async nextNotification() {
        reading = true;
        const msg = queue.shift();
        return msg ? { kind: "message", msg } : last;
      },
      stderrText: "",
      isClosed: false,
    },
    threadId: "thread",
    resolvedModel: "test",
    objective: "review",
    input: { prompt: "review", attachments: [] },
    signal: new AbortController().signal,
    graceMs: 20,
    getActiveTurnId: () => active,
    setActiveTurnId: (id) => {
      active = id;
    },
    getLastGoal: () => goal,
    setLastGoal: (g) => {
      goal = g;
    },
    isInterruptSent: () => interrupt && reading,
    startTurn: async () => {},
    handleServerRequest: async () => {},
    cancelActiveTurn: async () => {
      events.push({ type: "canceled" });
    },
    pushEvent: (ev) => events.push(ev),
  });
  return events;
}

test("goal turns share offsets, stream each answer once, and survive every completion boundary", async () => {
  const text = { method: "item/agentMessage/delta", params: { itemId: "x", delta: "First" } };
  const done = { method: "turn/completed", params: { turn: { status: "completed" } } };
  const tool = {
    method: "item/started",
    params: { item: { type: "commandExecution", id: "one" } },
  };
  const cleared = { method: "thread/goal/cleared" };
  const events = await goal([
    text,
    done,
    tool,
    { ...text, params: { itemId: "x", delta: "Second" } },
    done,
    cleared,
  ]);
  expect(live(events).trim()).toBe(
    "<!-- process-break:0 -->\n\nFirst\n\n<!-- process-break:1 -->\n\nSecond",
  );
  expect(events.at(-1)).toMatchObject({
    type: "completed",
    text: live(events),
    goal: { status: "cleared" },
  });
  for (const boundary of [
    [{ method: "thread/closed" }],
    [done, { method: "thread/goal/updated", params: { status: { kind: "complete" } } }],
    [],
  ]) {
    const actual = await goal([text, ...boundary]);
    expect(actual.at(-1)).toMatchObject({ type: "completed", text: "First" });
    expect(live(actual)).toBe("First");
  }
  expect((await goal([text, done], { kind: "timeout" })).at(-1)).toMatchObject({
    type: "completed",
    text: "First",
  });
  expect((await goal([])).at(-1)).toMatchObject({ type: "failed" });
  expect(
    (await goal([{ method: "turn/completed", params: { status: "failed" } }])).at(-1),
  ).toMatchObject({ type: "failed" });
  expect((await goal([done], { kind: "eof" }, true)).at(-1)).toMatchObject({ type: "canceled" });
  expect((await goal([{ id: 1, method: "approval" }], { kind: "eof" }, true)).at(-1)).toMatchObject(
    { type: "canceled" },
  );
  expect((await goal([], { kind: "aborted" })).at(-1)).toMatchObject({ type: "canceled" });
});
