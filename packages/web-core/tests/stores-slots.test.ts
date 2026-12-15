import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { flattenMessagePages } from "../src/components/ChatView.tsx";
import { parseMessageCodeBlocks } from "../src/components/MessageBody.tsx";
import { useAuthStore } from "../src/stores/authStore.ts";
import { useLayoutStore } from "../src/stores/layoutStore.ts";
import { useNavStore } from "../src/stores/navStore.ts";
import { destroyClientSession } from "../src/stores/sessionLifecycle.ts";
import { useSlotStore } from "../src/stores/slotStore.ts";
import {
  selectBackgroundTasksForConversation,
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../src/stores/streamStore.ts";

import {
  emitWebKernelEvent,
  getWebEventHubListenerCount,
  subscribeWebKernelEvent,
  subscribeWebSessionReset,
} from "../src/stores/webEventHub.ts";

const DummyA = () => null;
const DummyB = () => null;

describe("@agentx/web-core Zustand stores & UI Slot Registry (TDD)", () => {
  test("useSlotStore registers UI slots sorted by order and cleanly unmounts via disposer", () => {
    useSlotStore.getState().clear();

    const disposeB = useSlotStore.getState().register("nav.projectViews", {
      id: "notes",
      pluginId: "@agentx/plugin-example-notes",
      label: "Notes",
      order: 50,
      component: DummyB,
    });
    const disposeA = useSlotStore.getState().register("nav.projectViews", {
      id: "roadmap",
      pluginId: "@agentx/plugin-roadmap",
      label: "Roadmap",
      order: 10,
      component: DummyA,
    });

    const views = useSlotStore.getState().getSlot("nav.projectViews");
    expect(views.map((v) => v.id)).toEqual(["roadmap", "notes"]);

    // Unload plugin via effect disposer -> UI slot immediately removed
    disposeB();
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((v) => v.id),
    ).toEqual(["roadmap"]);

    // Unload by pluginId removes all slots owned by that plugin
    useSlotStore.getState().unregisterPlugin("@agentx/plugin-roadmap");
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    disposeA();
  });

  test("useStreamStore applies live run.started -> run.delta -> run.input_request -> run.completed events", () => {
    useStreamStore.getState().reset();

    useStreamStore.getState().applyEvent("run.started", { runId: "run_1", agentId: "agt_1" });
    useStreamStore.getState().applyEvent("run.delta", {
      runId: "run_1",
      agentId: "agt_1",
      text: "Hello ",
      thinking: "thinking...",
    });
    useStreamStore.getState().applyEvent("run.delta", {
      runId: "run_1",
      agentId: "agt_1",
      text: "world",
    });

    const active = useStreamStore.getState().runs.run_1;
    expect(active?.text).toBe("Hello world");
    expect(active?.thinking).toBe("thinking...");

    useStreamStore.getState().applyEvent("run.input_request", {
      runId: "run_1",
      agentId: "agt_1",
      questionId: "q_1",
      question: "Proceed?",
      options: [{ label: "yes" }],
    });
    expect(useStreamStore.getState().pendingQuestions.q_1?.question).toBe("Proceed?");

    useStreamStore.getState().applyEvent("run.completed", { runId: "run_1", agentId: "agt_1" });
    expect(useStreamStore.getState().runs.run_1).toBeUndefined();
    expect(useStreamStore.getState().pendingQuestions.q_1).toBeUndefined();
  });

  test("useStreamStore isolates streaming runs and pending questions across channels and supports refresh hydration", () => {
    useStreamStore.getState().reset();

    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_a", agentId: "agt_1" },
        { conversationType: "channel", conversationId: "chn_a" },
      );
    useStreamStore
      .getState()
      .applyEvent(
        "run.delta",
        { runId: "run_a", agentId: "agt_1", text: "In channel A" },
        { conversationType: "channel", conversationId: "chn_a" },
      );
    useStreamStore.getState().applyEvent(
      "run.input_request",
      {
        runId: "run_a",
        agentId: "agt_1",
        questionId: "ir_a",
        question: "Allow in A?",
        options: [],
      },
      { conversationType: "channel", conversationId: "chn_a" },
    );

    // Channel B must NOT see Channel A's streaming run or pending question!
    const state = useStreamStore.getState();
    expect(selectRunsForConversation(state.runs, "channel", "chn_a")).toHaveLength(1);
    expect(selectRunsForConversation(state.runs, "channel", "chn_b")).toHaveLength(0);
    expect(selectQuestionsForConversation(state.pendingQuestions, "channel", "chn_a")).toHaveLength(
      1,
    );
    expect(selectQuestionsForConversation(state.pendingQuestions, "channel", "chn_b")).toHaveLength(
      0,
    );

    // Hydrate pending questions for channel B (simulates page reload recovery)
    useStreamStore.getState().hydratePendingQuestions("channel", "chn_b", [
      {
        runId: "run_b",
        agentId: "agt_2",
        questionId: "ir_b",
        question: "Recovered B?",
        options: [{ label: "yes" }],
      },
    ]);
    expect(
      selectQuestionsForConversation(
        useStreamStore.getState().pendingQuestions,
        "channel",
        "chn_b",
      ),
    ).toHaveLength(1);
    expect(
      selectQuestionsForConversation(
        useStreamStore.getState().pendingQuestions,
        "channel",
        "chn_a",
      ),
    ).toHaveLength(1);
  });

  test("auth, nav, and layout stores manage independent client slices cleanly", () => {
    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "admin",
      displayName: "Admin",
      createdAt: 1,
      updatedAt: 1,
    });
    expect(useAuthStore.getState().token).toBe("tok_1");

    useNavStore.getState().selectChannel("prj_1", "chn_1");
    useNavStore.getState().setActiveView("example-notes");
    expect(useNavStore.getState().activeViewId).toBe("example-notes");

    expect(useLayoutStore.getState().theme).toBe("dark");
    useLayoutStore.getState().toggleTheme();
    expect(useLayoutStore.getState().theme).toBe("light");
    useLayoutStore.getState().toggleTheme();
    expect(useLayoutStore.getState().theme).toBe("dark");

    useAuthStore.getState().clearSession();
    expect(useAuthStore.getState().token).toBeNull();
  });

  test("P0 #1 (R2): destroyClientSession clears QueryClient cache, navStore, streamStore, and authStore across account switches", async () => {
    const qc = new QueryClient();
    qc.setQueryData(["messages", "usr_alice", "channel", "chn_a"], [{ id: "msg_secret" }]);
    useAuthStore
      .getState()
      .setSession(
        "tok_alice",
        { id: "usr_alice", username: "alice", displayName: "Alice", createdAt: 1, updatedAt: 1 },
        "org_alice",
      );
    useNavStore.getState().selectChannel("prj_alice", "chn_alice");
    useNavStore.getState().selectThread("thr_alice");
    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_alice", agentId: "agt_alice" },
        { conversationType: "channel", conversationId: "chn_alice" },
      );

    await destroyClientSession(qc);

    expect(qc.getQueryCache().getAll()).toHaveLength(0);
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().orgId).toBeNull();
    expect(useNavStore.getState().projectId).toBeNull();
    expect(useNavStore.getState().channelId).toBeNull();
    expect(useNavStore.getState().threadId).toBeNull();
    expect(useNavStore.getState().activeViewId).toBe("chat");
    expect(Object.keys(useStreamStore.getState().runs)).toHaveLength(0);
    expect(Object.keys(useStreamStore.getState().pendingQuestions)).toHaveLength(0);
  });

  test("P1 #8 & #9 (R2): hydrateActiveRuns reconciles stale runs on reconnect and infinite query page flattening has zero gaps", () => {
    useStreamStore.getState().reset();
    // Local store still thinks run_old is running in chn_1 and run_other is running in chn_2
    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_old", agentId: "agt_1" },
        { conversationType: "channel", conversationId: "chn_1" },
      );
    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_other", agentId: "agt_2" },
        { conversationType: "channel", conversationId: "chn_2" },
      );

    // After WS reconnect, server reports only run_new active in chn_1
    useStreamStore.getState().hydrateActiveRuns("channel", "chn_1", [
      {
        runId: "run_new",
        agentId: "agt_1",
        conversationType: "channel",
        conversationId: "chn_1",
        text: "synced",
        thinking: "",
        process: [],
      },
    ]);

    const ch1Runs = selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_1");
    const ch2Runs = selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_2");
    expect(ch1Runs.map((r) => r.runId)).toEqual(["run_new"]);
    expect(ch2Runs.map((r) => r.runId)).toEqual(["run_other"]);

    // P1 #4 (R3): Stale snapshot fetched BEFORE a newer live WS event must NOT clobber the newer run!
    const seqBeforeNewEvent = useStreamStore.getState().getConversationSeq("channel", "chn_1");
    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_live_newer", agentId: "agt_1" },
        { conversationType: "channel", conversationId: "chn_1" },
      );
    useStreamStore.getState().hydrateActiveRuns("channel", "chn_1", [], seqBeforeNewEvent);
    expect(
      selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_1").map(
        (r) => r.runId,
      ),
    ).toContain("run_live_newer");

    // Snapshot fetched AFTER (matching seq) with [] DOES clear runs canceled offline!
    const currentSeq = useStreamStore.getState().getConversationSeq("channel", "chn_1");
    useStreamStore.getState().hydrateActiveRuns("channel", "chn_1", [], currentSeq);
    expect(selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_1")).toEqual(
      [],
    );

    // Verify gapless infinite query pagination when page 0 shifts from [6..105] to [7..106] and page 1 refetches [1..6]
    const makeMsg = (n: number) => ({
      id: `msg_${n}`,
      orgId: "org_1",
      conversationType: "channel" as const,
      conversationId: "chn_1",
      senderType: "user" as const,
      senderId: "usr_1",
      kind: "text",
      body: `msg-${n}`,
      metadata: {},
      replyToId: null,
      attachments: [],
      createdAt: n,
      updatedAt: n,
    });
    const page0AfterNew = Array.from({ length: 100 }, (_, i) => makeMsg(i + 7)); // 7..106
    const page1Refetched = Array.from({ length: 6 }, (_, i) => makeMsg(i + 1)); // 1..6
    const flattened = flattenMessagePages([page0AfterNew, page1Refetched]);
    expect(flattened).toHaveLength(106);
    expect(flattened.map((m) => m.body)).toEqual(
      Array.from({ length: 106 }, (_, i) => `msg-${i + 1}`),
    );
  });

  test("P1 #2 (R4): multi-agent WS reconnect merges snapshots by runId/questionId without dropping or retaining stale questions", () => {
    const scope = { conversationType: "channel" as const, conversationId: "chn_multi" };

    // Scenario A: old question canceled offline + new question arrives live while delayed snapshot is in flight
    useStreamStore.getState().reset();
    useStreamStore
      .getState()
      .applyEvent("run.started", { runId: "run_old", agentId: "agt_1" }, scope);
    useStreamStore.getState().applyEvent(
      "run.input_request",
      {
        runId: "run_old",
        agentId: "agt_1",
        questionId: "q_old",
        question: "Old question?",
        options: [{ label: "proceed" }],
      },
      scope,
    );

    // WS reconnects -> snapshot fetch starts at seqA (server returns empty because old was canceled offline)
    const seqA = useStreamStore.getState().getConversationSeq("channel", "chn_multi");
    // While snapshot HTTP response is delayed, live WS delivers a brand-new run + question
    useStreamStore
      .getState()
      .applyEvent("run.started", { runId: "run_new", agentId: "agt_1" }, scope);
    useStreamStore.getState().applyEvent(
      "run.input_request",
      {
        runId: "run_new",
        agentId: "agt_1",
        questionId: "q_new",
        question: "New question?",
        options: [{ label: "proceed" }],
      },
      scope,
    );

    // Delayed empty snapshot arrives -> MUST remove stale run_old/q_old AND keep live run_new/q_new!
    useStreamStore.getState().hydrateActiveRuns("channel", "chn_multi", [], seqA);
    useStreamStore.getState().hydratePendingQuestions("channel", "chn_multi", [], seqA);
    expect(
      selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_multi").map(
        (r) => r.runId,
      ),
    ).toEqual(["run_new"]);
    expect(
      selectQuestionsForConversation(
        useStreamStore.getState().pendingQuestions,
        "channel",
        "chn_multi",
      ).map((q) => q.questionId),
    ).toEqual(["q_new"]);

    // Scenario B: bot1 asked q1 while offline; while reconnect snapshot is in flight, bot2 asks q2 via live WS
    useStreamStore.getState().reset();
    const seqB = useStreamStore.getState().getConversationSeq("channel", "chn_multi");
    // Live WS delivers bot2 before delayed snapshot returns bot1
    useStreamStore
      .getState()
      .applyEvent("run.started", { runId: "run_b2", agentId: "agt_2" }, scope);
    useStreamStore.getState().applyEvent(
      "run.input_request",
      {
        runId: "run_b2",
        agentId: "agt_2",
        questionId: "q_b2",
        question: "Bot2 question?",
        options: [{ label: "proceed" }],
      },
      scope,
    );

    // Delayed snapshot returns bot1's missed run & question -> MUST preserve BOTH bot1 AND bot2!
    useStreamStore.getState().hydrateActiveRuns(
      "channel",
      "chn_multi",
      [
        {
          runId: "run_b1",
          agentId: "agt_1",
          conversationType: "channel",
          conversationId: "chn_multi",
          text: "bot1 waiting",
          thinking: "",
          process: [],
        },
      ],
      seqB,
    );
    useStreamStore.getState().hydratePendingQuestions(
      "channel",
      "chn_multi",
      [
        {
          runId: "run_b1",
          agentId: "agt_1",
          questionId: "q_b1",
          question: "Bot1 offline question?",
          options: [{ label: "proceed" }],
        },
      ],
      seqB,
    );

    expect(
      selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_multi")
        .map((r) => r.runId)
        .sort(),
    ).toEqual(["run_b1", "run_b2"]);
    expect(
      selectQuestionsForConversation(
        useStreamStore.getState().pendingQuestions,
        "channel",
        "chn_multi",
      )
        .map((q) => q.questionId)
        .sort(),
    ).toEqual(["q_b1", "q_b2"]);

    // Scenario C: bot1's q_b1 is answered OR canceled via live WS while a stale snapshot still containing q_b1 is in flight
    const seqC = useStreamStore.getState().getConversationSeq("channel", "chn_multi");
    useStreamStore.getState().resolveQuestion("q_b1");
    useStreamStore
      .getState()
      .applyEvent("run.canceled", { runId: "run_b2", agentId: "agt_2" }, scope);

    useStreamStore.getState().hydrateActiveRuns(
      "channel",
      "chn_multi",
      [
        {
          runId: "run_b2",
          agentId: "agt_2",
          conversationType: "channel",
          conversationId: "chn_multi",
          text: "",
          thinking: "",
          process: [],
        },
      ],
      seqC,
    );
    useStreamStore.getState().hydratePendingQuestions(
      "channel",
      "chn_multi",
      [
        {
          runId: "run_b1",
          agentId: "agt_1",
          questionId: "q_b1",
          question: "Bot1 offline question?",
          options: [{ label: "proceed" }],
        },
        {
          runId: "run_b2",
          agentId: "agt_2",
          questionId: "q_b2",
          question: "Bot2 question?",
          options: [{ label: "proceed" }],
        },
      ],
      seqC,
    );

    expect(
      selectRunsForConversation(useStreamStore.getState().runs, "channel", "chn_multi"),
    ).toEqual([]);
    expect(
      selectQuestionsForConversation(
        useStreamStore.getState().pendingQuestions,
        "channel",
        "chn_multi",
      ),
    ).toEqual([]);
  });

  test("M2 Batch 3a: queue.added / queue.removed and hydrateQueuedPrompts merge reconnect snapshots cleanly", () => {
    useStreamStore.getState().reset();
    const store = useStreamStore.getState();

    // Seed an existing queued item (seq=1)
    store.applyEvent(
      "queue.added",
      {
        queueId: "que_offline_gone",
        messageId: "msg_1",
        agentId: "agt_1",
        body: "will be steered offline",
        canSteer: true,
        createdAt: 1000,
      },
      { conversationType: "channel", conversationId: "ch_q" },
    );

    // Snapshot starts at seq=1
    const fetchedAtSeq = useStreamStore.getState().getConversationSeq("channel", "ch_q");

    // While snapshot is in flight, live WS adds que_live_new AND removes que_offline_added!
    store.applyEvent(
      "queue.added",
      {
        queueId: "que_live_new",
        messageId: "msg_3",
        agentId: "agt_2",
        body: "live queued",
        canSteer: false,
        createdAt: 3000,
      },
      { conversationType: "channel", conversationId: "ch_q" },
    );
    store.applyEvent(
      "queue.removed",
      { queueId: "que_offline_added", status: "steered" },
      { conversationType: "channel", conversationId: "ch_q" },
    );

    // Delayed snapshot arrives: offline_gone removed, offline_added NOT resurrected, live_new preserved, offline_kept merged!
    store.hydrateQueuedPrompts(
      "channel",
      "ch_q",
      [
        {
          queueId: "que_offline_added",
          messageId: "msg_2",
          agentId: "agt_1",
          conversationType: "channel",
          conversationId: "ch_q",
          body: "already steered live",
          canSteer: true,
          createdAt: 2000,
        },
        {
          queueId: "que_offline_kept",
          messageId: "msg_4",
          agentId: "agt_1",
          conversationType: "channel",
          conversationId: "ch_q",
          body: "missed while offline",
          canSteer: true,
          createdAt: 2500,
        },
      ],
      fetchedAtSeq,
    );

    const visible = selectQueueForConversation(
      useStreamStore.getState().queuedPrompts,
      "channel",
      "ch_q",
    );
    expect(visible.map((q) => q.queueId).sort()).toEqual(["que_live_new", "que_offline_kept"]);

    // Cross-turn reconnect: Run 2 startup snapshot sets canSteer=false, then Run 2 steer_ready
    // re-emits queue.added(canSteer=true) and restores the Steer button cleanly.
    const seqBeforeRun2Snap = useStreamStore.getState().getConversationSeq("channel", "ch_q");
    store.hydrateQueuedPrompts(
      "channel",
      "ch_q",
      [
        {
          queueId: "que_offline_kept",
          messageId: "msg_4",
          agentId: "agt_1",
          conversationType: "channel",
          conversationId: "ch_q",
          body: "missed while offline",
          canSteer: false,
          createdAt: 2500,
        },
      ],
      seqBeforeRun2Snap,
    );
    expect(useStreamStore.getState().queuedPrompts.que_offline_kept?.canSteer).toBe(false);

    store.applyEvent(
      "queue.added",
      {
        queueId: "que_offline_kept",
        messageId: "msg_4",
        agentId: "agt_1",
        body: "missed while offline",
        canSteer: true,
        createdAt: 2500,
      },
      { conversationType: "channel", conversationId: "ch_q" },
    );
    expect(useStreamStore.getState().queuedPrompts.que_offline_kept?.canSteer).toBe(true);
  });

  test("M2 Batch 3b: useStreamStore preserves TeamMetadata across live run/question events and reconnect hydration", () => {
    useStreamStore.getState().reset();
    const store = useStreamStore.getState();
    const team = {
      sessionId: "team_1",
      rootMessageId: "msg_root",
      leaderAgentId: "agt_lead",
      phase: "discussion",
      turn: 1,
      sourceMessageId: "msg_src",
    };

    store.applyEvent(
      "run.started",
      { runId: "run_t1", agentId: "agt_dev", team },
      { conversationType: "channel", conversationId: "ch_t" },
    );
    expect(useStreamStore.getState().runs.run_t1?.team).toEqual(team);

    store.applyEvent(
      "run.input_request",
      {
        runId: "run_t1",
        agentId: "agt_dev",
        questionId: "ir_t1",
        question: "Proceed?",
        options: [{ label: "yes" }],
        team,
      },
      { conversationType: "channel", conversationId: "ch_t" },
    );
    expect(useStreamStore.getState().pendingQuestions.ir_t1?.team).toEqual(team);

    // Reconnect snapshot also hydrates team metadata cleanly
    const seq = useStreamStore.getState().getConversationSeq("channel", "ch_t");
    store.hydrateActiveRuns(
      "channel",
      "ch_t",
      [
        {
          runId: "run_t2",
          agentId: "agt_qa",
          conversationType: "channel",
          conversationId: "ch_t",
          text: "working",
          thinking: "",
          process: [],
          team: { ...team, phase: "summary", turn: 2 },
        },
      ],
      seq,
    );
    expect(useStreamStore.getState().runs.run_t2?.team?.phase).toBe("summary");
    expect(useStreamStore.getState().runs.run_t2?.team?.turn).toBe(2);
  });

  test("M2 Batch 3d: useStreamStore isolates background_tasks.updated across channels/agents and merges reconnect hydration without resurrecting stopped tasks", () => {
    useStreamStore.getState().reset();
    const store = useStreamStore.getState();

    // Live WS adds tasks across ch1 (agent 1 & 2) and ch2 (agent 1)
    store.applyEvent(
      "background_tasks.updated",
      {
        agentId: "agt_1",
        tasks: [
          {
            id: "t_old",
            agentId: "agt_1",
            kind: "shell",
            description: "Old dev server",
            status: "running",
            hasOutput: true,
            startedAt: 1000,
            endedAt: null,
          },
          {
            id: "t_done",
            agentId: "agt_1",
            kind: "shell",
            status: "completed",
            hasOutput: false,
            startedAt: 900,
            endedAt: 1100,
          },
        ],
      },
      { conversationType: "channel", conversationId: "ch_bg1" },
    );
    store.applyEvent(
      "background_tasks.updated",
      {
        agentId: "agt_1",
        tasks: [
          {
            id: "t_ch2",
            agentId: "agt_1",
            kind: "monitor",
            status: "running",
            hasOutput: false,
            startedAt: 1200,
            endedAt: null,
          },
        ],
      },
      { conversationType: "channel", conversationId: "ch_bg2" },
    );

    // Completed task filtered out; ch_bg1 and ch_bg2 strictly isolated
    expect(
      selectBackgroundTasksForConversation(
        useStreamStore.getState().backgroundTasks,
        "channel",
        "ch_bg1",
      ).map((t) => t.id),
    ).toEqual(["t_old"]);
    expect(
      selectBackgroundTasksForConversation(
        useStreamStore.getState().backgroundTasks,
        "channel",
        "ch_bg2",
      ).map((t) => t.id),
    ).toEqual(["t_ch2"]);

    // Reconnect snapshot starts at seqBefore, while live WS updates agt_2 AND user stops t_old!
    const seqBefore = useStreamStore.getState().getConversationSeq("channel", "ch_bg1");
    store.removeBackgroundTask("channel", "ch_bg1", "agt_1", "t_old");
    store.applyEvent(
      "background_tasks.updated",
      {
        agentId: "agt_2",
        tasks: [
          {
            id: "t_live_a2",
            agentId: "agt_2",
            kind: "agent",
            status: "running",
            hasOutput: false,
            startedAt: 2000,
            endedAt: null,
          },
        ],
      },
      { conversationType: "channel", conversationId: "ch_bg1" },
    );

    // Delayed snapshot still has t_old for agt_1 + missed t_offline_a3 for agt_3:
    // -> t_old MUST NOT resurrect, t_live_a2 MUST stay, t_offline_a3 MUST merge, ch_bg2 untouched!
    store.hydrateBackgroundTasks(
      "channel",
      "ch_bg1",
      [
        {
          id: "t_old",
          agentId: "agt_1",
          kind: "shell",
          status: "running",
          hasOutput: true,
          startedAt: 1000,
          endedAt: null,
        },
        {
          id: "t_offline_a3",
          agentId: "agt_3",
          kind: "shell",
          status: "running",
          hasOutput: true,
          startedAt: 1500,
          endedAt: null,
        },
      ],
      seqBefore,
    );

    expect(
      selectBackgroundTasksForConversation(
        useStreamStore.getState().backgroundTasks,
        "channel",
        "ch_bg1",
      ).map((t) => t.id),
    ).toEqual(["t_offline_a3", "t_live_a2"]);
    expect(
      selectBackgroundTasksForConversation(
        useStreamStore.getState().backgroundTasks,
        "channel",
        "ch_bg2",
      ).map((t) => t.id),
    ).toEqual(["t_ch2"]);

    // Fresh empty snapshot at current seq clears tasks that ended while offline
    const seqNow = useStreamStore.getState().getConversationSeq("channel", "ch_bg1");
    store.hydrateBackgroundTasks("channel", "ch_bg1", [], seqNow);
    expect(
      selectBackgroundTasksForConversation(
        useStreamStore.getState().backgroundTasks,
        "channel",
        "ch_bg1",
      ),
    ).toEqual([]);

    // Reset clears all background tasks cleanly
    store.reset();
    expect(useStreamStore.getState().backgroundTasks).toEqual({});
  });

  test("webEventHub dispatches kernel events, isolates listener errors, fires session reset on destroyClientSession, and unsubscribes cleanly", async () => {
    const received: string[] = [];
    let resets = 0;

    const offBad = subscribeWebKernelEvent(() => {
      throw new Error("boom");
    });
    const offGood = subscribeWebKernelEvent((ev) => {
      received.push(ev.type);
    });
    const offReset = subscribeWebSessionReset(() => {
      resets += 1;
    });

    expect(getWebEventHubListenerCount().events).toBe(2);
    expect(getWebEventHubListenerCount().sessionResets).toBe(1);

    emitWebKernelEvent({ type: "message.created", payload: { message: { id: "m1" } } });
    emitWebKernelEvent({ type: "run.input_request", payload: { questionId: "q1" } });
    expect(received).toEqual(["message.created", "run.input_request"]);

    const qc = new QueryClient();
    await destroyClientSession(qc);
    expect(resets).toBe(1);

    offBad();
    offGood();
    offReset();
    expect(getWebEventHubListenerCount()).toEqual({ events: 0, sessionResets: 0 });
  });

  test("webEventHub isolates async listener promise rejections without leaking unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let eventPeers = 0;
    let resetPeers = 0;

    const offAsyncEvent = subscribeWebKernelEvent(async () => {
      throw new Error("async-event-boom");
    });
    const offSyncEventPeer = subscribeWebKernelEvent(() => {
      eventPeers += 1;
    });
    const offAsyncReset = subscribeWebSessionReset(async () => {
      throw new Error("async-reset-boom");
    });
    const offSyncResetPeer = subscribeWebSessionReset(() => {
      resetPeers += 1;
    });

    try {
      emitWebKernelEvent({ type: "plugin.custom", payload: { ok: true } });
      const qc = new QueryClient();
      await destroyClientSession(qc);
      await Bun.sleep(20);

      expect(eventPeers).toBe(1);
      expect(resetPeers).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      offAsyncEvent();
      offSyncEventPeer();
      offAsyncReset();
      offSyncResetPeer();
      process.off("unhandledRejection", onUnhandled);
    }
    expect(getWebEventHubListenerCount()).toEqual({ events: 0, sessionResets: 0 });
  });

  test("parseMessageCodeBlocks parses CommonMark fenced blocks and ignores unclosed or inline-backtick fences", () => {
    expect(parseMessageCodeBlocks("plain text")).toEqual([{ kind: "text", text: "plain text" }]);

    const parsed = parseMessageCodeBlocks(
      [
        "Before diagram",
        "```mermaid",
        "flowchart TD",
        "  A --> B",
        "```",
        "Between",
        "~~~~d2",
        "x -> y",
        "~~~~",
        "```unclosed",
        "still text",
      ].join("\n"),
    );

    expect(parsed).toEqual([
      { kind: "text", text: "Before diagram" },
      {
        kind: "code",
        language: "mermaid",
        source: "flowchart TD\n  A --> B",
        raw: "```mermaid\nflowchart TD\n  A --> B\n```",
      },
      { kind: "text", text: "Between" },
      {
        kind: "code",
        language: "d2",
        source: "x -> y",
        raw: "~~~~d2\nx -> y\n~~~~",
      },
      { kind: "text", text: "```unclosed\nstill text" },
    ]);

    // P2 #3 (R1): CRLF fences work, Tab / 4-space indented examples are NOT parsed as fences,
    // and unclosed/closed outer 4-backtick fences swallow inner 3-backtick diagram examples.
    expect(parseMessageCodeBlocks("```mermaid\r\nflowchart TD\r\n  A --> B\r\n```\r\n")).toEqual([
      {
        kind: "code",
        language: "mermaid",
        source: "flowchart TD\n  A --> B",
        raw: "```mermaid\nflowchart TD\n  A --> B\n```",
      },
      { kind: "text", text: "" },
    ]);

    expect(parseMessageCodeBlocks("\t```d2\n\ta -> b\n\t```")).toEqual([
      { kind: "text", text: "\t```d2\n\ta -> b\n\t```" },
    ]);

    expect(parseMessageCodeBlocks("    ```d2\n    a -> b\n    ```")).toEqual([
      { kind: "text", text: "    ```d2\n    a -> b\n    ```" },
    ]);

    const unclosedOuter = "````markdown\n```d2\na -> b\n```";
    expect(parseMessageCodeBlocks(unclosedOuter)).toEqual([{ kind: "text", text: unclosedOuter }]);

    const closedOuter = "````markdown\n```d2\na -> b\n```\n````";
    expect(parseMessageCodeBlocks(closedOuter)).toEqual([
      {
        kind: "code",
        language: "markdown",
        source: "```d2\na -> b\n```",
        raw: closedOuter,
      },
    ]);

    // P2 #3 (R2): CommonMark container blocks (unordered lists, ordered lists, blockquotes,
    // nested containers) wrapping outer fences must NEVER emit inner example diagram fences.
    const unorderedListNested = ["- ~~~~md", "  ~~~d2", "  A -> B", "  ~~~", "  ~~~~"].join("\n");
    expect(parseMessageCodeBlocks(unorderedListNested)).toEqual([
      { kind: "text", text: unorderedListNested },
    ]);

    const orderedListNested = ["1. ~~~~md", "   ~~~d2", "   A -> B", "   ~~~", "   ~~~~"].join(
      "\n",
    );
    expect(parseMessageCodeBlocks(orderedListNested)).toEqual([
      { kind: "text", text: orderedListNested },
    ]);

    const orderedParenNested = [
      "1) ````markdown",
      "   ```d2",
      "   A -> B",
      "   ```",
      "   ````",
    ].join("\n");
    expect(parseMessageCodeBlocks(orderedParenNested)).toEqual([
      { kind: "text", text: orderedParenNested },
    ]);

    const blockquoteNested = ["> ~~~~md", "> ~~~d2", "> A -> B", "> ~~~", "> ~~~~"].join("\n");
    expect(parseMessageCodeBlocks(blockquoteNested)).toEqual([
      { kind: "text", text: blockquoteNested },
    ]);

    const nestedListAndQuote = [
      "- > ~~~~md",
      "  > ~~~d2",
      "  > A -> B",
      "  > ~~~",
      "  > ~~~~",
    ].join("\n");
    expect(parseMessageCodeBlocks(nestedListAndQuote)).toEqual([
      { kind: "text", text: nestedListAndQuote },
    ]);

    // Unclosed outer fence inside a list item ends when the list item ends; a subsequent top-level fence still parses.
    const unclosedInListThenTopLevel = [
      "- ~~~~md",
      "  ~~~d2",
      "  A -> B",
      "  ~~~",
      "",
      "```mermaid",
      "graph TD; A-->B",
      "```",
    ].join("\n");
    expect(parseMessageCodeBlocks(unclosedInListThenTopLevel)).toEqual([
      {
        kind: "text",
        text: ["- ~~~~md", "  ~~~d2", "  A -> B", "  ~~~", ""].join("\n"),
      },
      {
        kind: "code",
        language: "mermaid",
        source: "graph TD; A-->B",
        raw: "```mermaid\ngraph TD; A-->B\n```",
      },
    ]);
  });
});
