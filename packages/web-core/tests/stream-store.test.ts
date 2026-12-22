import { beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@agentx/protocol";
import { useChatStore } from "../src/stores/chatStore.ts";
import {
  selectQuestionsForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../src/stores/streamStore.ts";

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    orgId: "org_1",
    conversationType: "channel",
    conversationId: "ch_1",
    senderType: "user",
    senderId: "usr_1",
    kind: "text",
    body: "Hello world",
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("streamStore & chatStore", () => {
  beforeEach(() => {
    useStreamStore.getState().reset();
    useChatStore.getState().reset();
  });

  test("handles run.input_resolved and prevents stale question resurrection", () => {
    const store = useStreamStore.getState();
    const scope = { conversationType: "channel" as const, conversationId: "ch_1" };

    store.applyEvent("run.started", { runId: "run_1", agentId: "ag_1" }, scope);
    store.applyEvent(
      "run.input_request",
      {
        runId: "run_1",
        agentId: "ag_1",
        questionId: "q_1",
        question: "Proceed?",
        options: [{ label: "Yes" }, { label: "No" }],
      },
      scope,
    );

    expect(
      selectQuestionsForConversation(useStreamStore.getState().pendingQuestions, "channel", "ch_1"),
    ).toHaveLength(1);

    const fetchedAtSeq = useStreamStore.getState().getConversationSeq("channel", "ch_1");

    store.applyEvent(
      "run.input_resolved",
      { runId: "run_1", agentId: "ag_1", questionId: "q_1" },
      scope,
    );

    expect(
      selectQuestionsForConversation(useStreamStore.getState().pendingQuestions, "channel", "ch_1"),
    ).toHaveLength(0);

    // Late snapshot fetched before run.input_resolved must not resurrect q_1
    store.hydratePendingQuestions(
      "channel",
      "ch_1",
      [
        {
          runId: "run_1",
          agentId: "ag_1",
          questionId: "q_1",
          question: "Proceed?",
          options: [{ label: "Yes" }],
        },
      ],
      fetchedAtSeq,
    );

    expect(
      selectQuestionsForConversation(useStreamStore.getState().pendingQuestions, "channel", "ch_1"),
    ).toHaveLength(0);
  });

  test("tracks startedAt, goal, plan, thinking, and process on active runs", () => {
    const store = useStreamStore.getState();
    const scope = { conversationType: "channel" as const, conversationId: "ch_1" };

    store.applyEvent(
      "run.started",
      { runId: "run_1", agentId: "ag_1", startedAt: 100, elapsedMs: 10 },
      scope,
    );
    store.applyEvent(
      "run.delta",
      {
        runId: "run_1",
        agentId: "ag_1",
        text: "Part 1",
        thinking: "Thinking...",
        process: [{ type: "tool_call", toolName: "bash", toolCallId: "tc_1" }],
      },
      scope,
    );
    store.applyEvent(
      "run.progress",
      {
        runId: "run_1",
        agentId: "ag_1",
        goal: { objective: "Fix tests", status: "active" },
        plan: { steps: [{ step: "Run suite", status: "in_progress" }] },
      },
      scope,
    );

    const runs = selectRunsForConversation(useStreamStore.getState().runs, "channel", "ch_1");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.text).toBe("Part 1");
    expect(runs[0]?.thinking).toBe("Thinking...");
    expect(runs[0]?.process).toHaveLength(1);
    expect(runs[0]?.goal?.objective).toBe("Fix tests");
    expect(runs[0]?.plan?.steps[0]?.status).toBe("in_progress");
    expect(runs[0]).toMatchObject({ startedAt: 100, elapsedMs: 10 });
  });

  test("server timing survives a missed start, reconnect, stale snapshots and failure", () => {
    const store = useStreamStore.getState();
    const scope = { conversationType: "thread" as const, conversationId: "thr_1" };
    const run = {
      runId: "run_1",
      agentId: "ag_1",
      text: "partial",
      startedAt: 100,
      elapsedMs: 73000,
    };
    store.applyEvent("run.delta", run, scope);
    const current = () => useStreamStore.getState().runs.run_1;
    expect(current()).toMatchObject(run);
    const snapshot = { ...run, thinking: "", process: [], elapsedMs: 84000 };
    store.hydrateActiveRuns("thread", "thr_1", [snapshot]);
    expect(current()).toMatchObject(snapshot);
    const sampledAt = current()?.sampledAt;
    expect(typeof sampledAt).toBe("number");
    store.hydrateActiveRuns("thread", "thr_1", [{ ...snapshot, elapsedMs: 500 }]);
    expect(current()).toMatchObject({ elapsedMs: 84000, sampledAt });
    store.applyEvent(
      "run.failed",
      { ...run, elapsedMs: 90000, error: "closed", persisted: false },
      scope,
    );
    expect(current()).toMatchObject({ startedAt: 100, elapsedMs: 90000, error: "closed" });
  });

  test("chatStore manages replyTo, drafts, unread markers, and jump-target state per conversation", () => {
    const chat = useChatStore.getState();
    const key = "channel:ch_1";
    const msg = makeMessage({ id: "msg_42", body: "Quote me" });

    chat.setReplyTo(key, msg);
    expect(useChatStore.getState().replyToByConv[key]?.id).toBe("msg_42");

    chat.setDraft(key, "Draft text");
    expect(useChatStore.getState().draftByConv[key]).toBe("Draft text");

    chat.setUnreadDivider(key, "msg_10");
    expect(useChatStore.getState().unreadDividerByConv[key]).toBe("msg_10");

    chat.clearReplyTo(key);
    expect(useChatStore.getState().replyToByConv[key]).toBeNull();

    chat.reset();
    expect(useChatStore.getState().replyToByConv).toEqual({});
    expect(useChatStore.getState().draftByConv).toEqual({});
  });
});
