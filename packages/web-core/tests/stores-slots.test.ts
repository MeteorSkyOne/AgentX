import { describe, expect, test } from "bun:test";
import { useAuthStore } from "../src/stores/authStore.ts";
import { useLayoutStore } from "../src/stores/layoutStore.ts";
import { useNavStore } from "../src/stores/navStore.ts";
import { useSlotStore } from "../src/stores/slotStore.ts";
import {
  selectQuestionsForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../src/stores/streamStore.ts";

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

    useLayoutStore.getState().toggleTheme();
    expect(useLayoutStore.getState().theme).toBe("dark");

    useAuthStore.getState().clearSession();
    expect(useAuthStore.getState().token).toBeNull();
  });
});
