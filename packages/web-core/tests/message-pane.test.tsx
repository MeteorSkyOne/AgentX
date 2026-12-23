import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Agent, Message } from "@agentx/protocol";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

function makeMsg(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    orgId: "org_1",
    conversationType: "channel",
    conversationId: "ch_1",
    senderType: "user",
    senderId: "usr_1",
    kind: "text",
    body: "Hello",
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude",
    handle: "claude",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "",
    effort: "",
    configWorkspaceId: "ws_1",
    defaultWorkspaceId: null,
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("MessagePane & MessageItems", () => {
  beforeEach(async () => {
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");
    usePreferencesStore.getState().reset();
  });

  test("renders edit, delete, reply, retry, metrics respecting preferences, and team grouping", async () => {
    const { MessagePane } = await import("../src/components/chat/MessagePane.tsx");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

    const updated: Array<{ id: string; body: string }> = [];
    const deleted: string[] = [];
    const replied: string[] = [];
    const retried: string[] = [];

    const origConfirm = window.confirm;
    window.confirm = () => true;

    const messages: Message[] = [
      makeMsg({ id: "m1", senderType: "user", body: "Ask question", createdAt: 1000 }),
      makeMsg({
        id: "m2",
        senderType: "agent",
        senderId: "ag_1",
        body: "Discuss 1",
        createdAt: 2000,
        metadata: {
          team: {
            sessionId: "ts_1",
            rootMessageId: "m1",
            leaderAgentId: "ag_1",
            phase: "discuss",
            turn: 1,
          },
        },
      }),
      makeMsg({
        id: "m3",
        senderType: "agent",
        senderId: "ag_1",
        body: "Final summary",
        replyToId: "m1",
        createdAt: 3000,
        metadata: {
          team: {
            sessionId: "ts_1",
            rootMessageId: "m1",
            leaderAgentId: "ag_1",
            phase: "summary",
            turn: 2,
          },
          metrics: { ttftMs: 250, tps: 42.5, durationMs: 1200, outputTokens: 51 },
          contextUsage: { totalTokens: 76000, contextWindowTokens: 200000 },
        },
      }),
    ];

    try {
      const { getByText, getByRole, queryByText, getAllByRole, getAllByText } = rtl.render(
        <MessagePane
          conversationKey="channel:ch_1"
          messages={messages}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[makeAgent()]}
          onLoadOlder={() => false}
          onUpdateMessage={async (id, body) => {
            updated.push({ id, body });
            return makeMsg({ id, body });
          }}
          onDeleteMessage={async (msg) => {
            deleted.push(msg.id);
          }}
          onReplyMessage={(msg) => {
            replied.push(msg.id);
          }}
          onRetryMessage={async (msg) => {
            retried.push(msg.id);
          }}
          getToken={() => "tok"}
        />,
      );

      // Team discussion collapsed by default
      expect(getByText(/Team discussion/)).toBeTruthy();
      expect(queryByText("Discuss 1")).toBeNull();
      rtl.fireEvent.click(getByText(/Team discussion/));
      expect(getByText("Discuss 1")).toBeTruthy();

      // An agent summary retains its trigger for retry without repeating the question.
      expect(getAllByText("Ask question")).toHaveLength(1);
      expect(getByText("TTFT 250ms")).toBeTruthy();
      expect(getByText("TPS 42.5")).toBeTruthy();
      expect(getByText("Working 1.2s")).toBeTruthy();
      expect(getByText("Context 76k/200k (38%)")).toBeTruthy();

      // Toggle preferences -> hide TTFT/TPS
      rtl.act(() => {
        usePreferencesStore.getState().updatePreferences({ showTtft: false, showTps: false });
      });
      expect(queryByText("TTFT 250ms")).toBeNull();
      expect(queryByText("TPS 42.5")).toBeNull();

      // Retry only on trailing agent message
      const retryButtons = getAllByRole("button", { name: "Retry" });
      expect(retryButtons).toHaveLength(1);
      const retryBtn = retryButtons[0];
      if (!retryBtn) throw new Error("Expected retry button");
      rtl.fireEvent.click(retryBtn);
      await rtl.waitFor(() => {
        expect(retried).toEqual(["m3"]);
      });

      // Reply
      const replyButtons = getAllByRole("button", { name: "Reply" });
      const replyBtn = replyButtons[0];
      if (!replyBtn) throw new Error("Expected reply button");
      rtl.fireEvent.click(replyBtn);
      expect(replied).toEqual(["m1"]);

      // Edit first message
      const editButtons = getAllByRole("button", { name: "Edit message" });
      expect(editButtons).toHaveLength(1);
      const editBtn = editButtons[0];
      if (!editBtn) throw new Error("Expected edit button");
      rtl.fireEvent.click(editBtn);
      const editBox = getByRole("textbox", { name: "Message body" });
      rtl.fireEvent.change(editBox, { target: { value: "Edited question" } });
      rtl.fireEvent.click(getByRole("button", { name: "Save" }));
      await rtl.waitFor(() => {
        expect(updated).toEqual([{ id: "m1", body: "Edited question" }]);
      });

      // Delete (wait for edit save pending state to clear first)
      await rtl.waitFor(() => {
        const btn = getAllByRole("button", { name: "Delete message" })[0] as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
      });
      const deleteButtons = getAllByRole("button", { name: "Delete message" });
      const deleteBtn = deleteButtons[0];
      if (!deleteBtn) throw new Error("Expected delete button");
      rtl.fireEvent.click(deleteBtn);
      await rtl.waitFor(() => {
        expect(deleted).toEqual(["m1"]);
      });
    } finally {
      window.confirm = origConfirm;
    }
  });

  test("supports 30-item pagination, Load earlier messages, scroll anchor preservation, unread divider, and jump-to-latest", async () => {
    const { MessagePane } = await import("../src/components/chat/MessagePane.tsx");
    const messages = Array.from({ length: 30 }, (_, idx) =>
      makeMsg({ id: `m_${idx + 1}`, body: `Msg ${idx + 1}`, createdAt: 1000 + idx }),
    );

    let loadOlderCalled = 0;
    const scrollIntoViewCalls: Array<ScrollIntoViewOptions | undefined> = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = (opts?: ScrollIntoViewOptions) => {
      scrollIntoViewCalls.push(opts);
    };

    try {
      const { getByTestId, getByRole, getByText, rerender } = rtl.render(
        <MessagePane
          conversationKey="channel:ch_pag"
          messages={messages}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={true}
          unreadDividerMessageId="m_25"
          streaming={[]}
          pendingQuestions={[]}
          agents={[]}
          onLoadOlder={() => {
            loadOlderCalled += 1;
            return true;
          }}
          getToken={() => "tok"}
        />,
      );

      expect(getByText("Unread")).toBeTruthy();

      const loadBtn = getByRole("button", { name: "Load earlier messages" });
      rtl.fireEvent.click(loadBtn);
      expect(loadOlderCalled).toBe(1);

      // Simulate scroll away from bottom -> jump-to-latest button appears
      const scroller = getByTestId("chat-scroll-container");
      expect(scroller.classList.contains("[scrollbar-width:thin]")).toBe(true);
      Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scroller, "scrollTop", {
        value: 500,
        writable: true,
        configurable: true,
      });
      rtl.fireEvent.scroll(scroller);

      await rtl.waitFor(() => {
        expect(getByRole("button", { name: "Scroll to bottom" })).toBeTruthy();
      });

      // Scroll to top -> triggers onLoadOlder with anchor ref
      scroller.scrollTop = 10;
      rtl.fireEvent.scroll(scroller);
      expect(loadOlderCalled).toBe(2);

      // Prepend older messages -> anchor scrollIntoView({ block: "start" }) invoked
      const older = [makeMsg({ id: "m_0", body: "Msg 0", createdAt: 999 }), ...messages];
      rerender(
        <MessagePane
          conversationKey="channel:ch_pag"
          messages={older}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[]}
          onLoadOlder={() => false}
          getToken={() => "tok"}
        />,
      );

      expect(scrollIntoViewCalls.some((o) => o?.block === "start")).toBe(true);

      // Click jump-to-bottom button
      rtl.fireEvent.click(getByRole("button", { name: "Scroll to bottom" }));
      expect(scrollIntoViewCalls.some((o) => o?.block === "end")).toBe(true);

      // Switch conversation key resets stickiness
      rerender(
        <MessagePane
          conversationKey="channel:ch_other"
          messages={[]}
          isLoading={true}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[]}
          onLoadOlder={() => false}
          getToken={() => "tok"}
        />,
      );
      expect(getByText("Loading messages...")).toBeTruthy();

      rerender(
        <MessagePane
          conversationKey="channel:ch_other"
          messages={[]}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[]}
          onLoadOlder={() => false}
          getToken={() => "tok"}
        />,
      );
      expect(getByText("No messages yet")).toBeTruthy();
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  test("covers copy, cancel edit, referenced message jump, error handling, and context separator", async () => {
    const { MessagePane } = await import("../src/components/chat/MessagePane.tsx");
    const {
      messageWorkingLabel,
      workingDurationBetween,
      formatTokenCount,
      formatMilliseconds,
      formatTPS,
      contextUsageLabel,
    } = await import("../src/components/chat/messageMetrics.ts");

    expect(formatTokenCount(2_500_000)).toBe("2.5m");
    expect(formatMilliseconds(12_000)).toBe("12s");
    expect(formatTPS(120)).toBe("120");
    expect(formatTPS(4.56)).toBe("4.56");
    expect(contextUsageLabel({ usedPercent: 50 })).toBe("Context 50%");
    expect(messageWorkingLabel(undefined)).toBeNull();
    expect(workingDurationBetween(1000, new Date(3000))).toBe("Working 2s");
    expect(workingDurationBetween("invalid", 3000)).toBeNull();

    const scrollIntoViewCalls: Array<ScrollIntoViewOptions | undefined> = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = (opts?: ScrollIntoViewOptions) => {
      scrollIntoViewCalls.push(opts);
    };
    const origConfirm = window.confirm;
    window.confirm = () => true;

    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          if (text === "fail-copy") throw new Error("Clipboard denied");
          copied.push(text);
        },
      },
      configurable: true,
    });

    try {
      const m1 = makeMsg({ id: "m_ref", body: "Original text", createdAt: 1000 });
      const m2 = makeMsg({
        id: "m_ctx",
        senderType: "system",
        kind: "system",
        body: "Context cleared",
        metadata: { command: true, commandName: "new", separator: true },
        createdAt: 1500,
      });
      const m3 = makeMsg({
        id: "m_rep",
        body: "fail-copy",
        replyToId: "m_ref",
        createdAt: 2000,
      });
      const answer = makeMsg({
        id: "m_answer",
        senderType: "agent",
        senderId: "ag_1",
        body: "<!-- process-break:0 -->\n\nUpdate\n\n<!-- process-break:1 -->\n\nAnswer",
        metadata: { process: [{ type: "thinking", text: "private note" }] },
        replyToId: m3.id,
        replyTo: { id: m3.id, senderType: "user", senderId: m3.senderId, body: m3.body },
        createdAt: 2100,
      });

      const edits: string[] = [];
      const { getAllByRole, getByRole, getByText, queryByRole } = rtl.render(
        <MessagePane
          conversationKey="channel:ch_cov"
          messages={[m1, m2, m3, answer]}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[makeAgent()]}
          onLoadOlder={() => false}
          onUpdateMessage={async (_id, body) => {
            edits.push(body);
            throw new Error("Save failed");
          }}
          onDeleteMessage={async () => {
            throw new Error("Delete failed");
          }}
          onRetryMessage={async () => {
            throw new Error("Retry failed");
          }}
          getToken={() => "tok"}
        />,
      );

      // Only the user quote links to a message. The agent reply has no quote card.
      rtl.fireEvent.click(getByRole("button", { name: "Open referenced message" }));
      expect(scrollIntoViewCalls.some((o) => o?.block === "center")).toBe(true);

      // Copy success & failure
      const copyButtons = getAllByRole("button", { name: "Copy message" });
      rtl.fireEvent.click(copyButtons[0] as HTMLElement);
      await rtl.waitFor(() => expect(copied).toEqual(["Original text"]));
      rtl.fireEvent.click(copyButtons[1] as HTMLElement);
      await rtl.waitFor(() => expect(getByText("Clipboard denied")).toBeTruthy());

      rtl.fireEvent.click(copyButtons[2] as HTMLElement);
      await rtl.waitFor(() => expect(copied.at(-1)).toBe("Update\n\nAnswer"));

      // Edit error then Cancel
      rtl.fireEvent.click(getAllByRole("button", { name: "Edit message" })[0] as HTMLElement);
      rtl.fireEvent.change(getByRole("textbox", { name: "Message body" }), {
        target: { value: "Updated" },
      });
      rtl.fireEvent.click(getByRole("button", { name: "Save" }));
      await rtl.waitFor(() => expect(getByText("Save failed")).toBeTruthy());
      expect(edits).toEqual(["Updated"]);
      rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
      expect(queryByRole("textbox", { name: "Message body" })).toBeNull();
      expect(document.querySelector('[data-message-id="m_ref"]')?.textContent).toContain(
        "Original text",
      );

      // Delete & Retry errors
      rtl.fireEvent.click(getAllByRole("button", { name: "Delete message" })[0] as HTMLElement);
      await rtl.waitFor(() => expect(getByText("Delete failed")).toBeTruthy());
      rtl.fireEvent.click(getByRole("button", { name: "Retry" }));
      await rtl.waitFor(() => expect(getByText("Retry failed")).toBeTruthy());

      // Interleaved process item rendered directly by MessagePane + TeamDiscussionItem
      const { rerender } = rtl.render(
        <MessagePane
          conversationKey="channel:ch_proc"
          messages={[
            makeMsg({ id: "sys_ref", senderType: "system", body: "System note", createdAt: 1000 }),
            makeMsg({ id: "u_int", body: "User interrupt", replyToId: "sys_ref", createdAt: 2000 }),
            makeMsg({
              id: "t_other",
              senderType: "agent",
              senderId: "ag_1",
              body: "Team A",
              metadata: {
                team: {
                  sessionId: "sess_a",
                  rootMessageId: "u_int",
                  leaderAgentId: "ag_1",
                  phase: "worker",
                  turn: 1,
                },
              },
              createdAt: 2500,
            }),
            makeMsg({
              id: "t_other_b",
              senderType: "agent",
              senderId: "ag_1",
              body: "Team B",
              metadata: {
                team: {
                  sessionId: "sess_b",
                  rootMessageId: "u_int",
                  leaderAgentId: "ag_1",
                  phase: "worker",
                  turn: 1,
                },
              },
              createdAt: 2600,
            }),
            makeMsg({
              id: "b_proc",
              senderType: "agent",
              senderId: "ag_1",
              body: "Part 1\n<!-- process-break:1 -->\nPart 2",
              metadata: {
                process: [{ type: "thinking", text: "Early thought", createdAt: 1500 }],
              },
              createdAt: 3000,
            }),
          ]}
          isLoading={false}
          isLoadingOlder={false}
          hasOlderMessages={false}
          streaming={[]}
          pendingQuestions={[]}
          agents={[makeAgent()]}
          onLoadOlder={() => false}
          getToken={() => "tok"}
        />,
      );
      expect(getByText("Part 2")).toBeTruthy();
      void rerender;
    } finally {
      window.confirm = origConfirm;
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  test("renders v1 snake_case metrics, usage.context fallback, and scrollable tool-call viewports", async () => {
    const { MessagePane } = await import("../src/components/chat/MessagePane.tsx");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");
    usePreferencesStore.getState().updatePreferences({ showTtft: true, showTps: true });

    const longBody = Array.from({ length: 40 }, (_, i) => `tool output line ${i + 1}`).join("\n");
    const { getByText, container } = rtl.render(
      <MessagePane
        conversationKey="u1:channel:ch_metrics"
        messages={[
          makeMsg({
            id: "msg_v1_migrated",
            senderType: "agent",
            senderId: "ag_1",
            body: "Migrated v1 reply",
            metadata: {
              metrics: {
                ttft_ms: 40_000,
                tps: 55.7,
                duration_ms: 338_000,
              },
              context_usage: {
                total_tokens: 186_000,
                context_window_tokens: 1_000_000,
                used_percent: 18,
              },
              process: [
                {
                  type: "tool_call",
                  toolName: "Bash",
                  toolCallId: "call_scroll_1",
                  status: "completed",
                  input: { command: "echo hi && seq 1 40" },
                },
                {
                  type: "tool_result",
                  toolName: "Bash",
                  toolCallId: "call_scroll_1",
                  status: "completed",
                  output: longBody,
                },
              ],
            },
            createdAt: 1000,
          }),
          makeMsg({
            id: "msg_v2_usage_fallback",
            senderType: "agent",
            senderId: "ag_1",
            body: "V2 usage.context fallback reply",
            metadata: {
              metrics: {
                started_at: "2026-12-16T00:00:00.000Z",
                completed_at: "2026-12-16T00:01:05.000Z",
                ttftMs: 1200,
                tps: 42.3,
              },
              usage: {
                context: {
                  totalTokens: 50_000,
                  contextWindowTokens: 200_000,
                },
              },
            },
            createdAt: 2000,
          }),
        ]}
        isLoading={false}
        isLoadingOlder={false}
        hasOlderMessages={false}
        streaming={[]}
        pendingQuestions={[]}
        agents={[makeAgent()]}
        onLoadOlder={() => false}
        getToken={() => "tok"}
      />,
    );

    expect(getByText("Working 5m 38s")).toBeTruthy();
    expect(getByText("TTFT 40s")).toBeTruthy();
    expect(getByText("TPS 55.7")).toBeTruthy();
    expect(getByText("Context 186k/1m (18%)")).toBeTruthy();

    expect(getByText("Working 1m 5s")).toBeTruthy();
    expect(getByText("TTFT 1.2s")).toBeTruthy();
    expect(getByText("TPS 42.3")).toBeTruthy();
    expect(getByText("Context 50k/200k (25%)")).toBeTruthy();

    // Open ProcessBlock -> open Tools fragment -> open Bash tool call card -> verify scrollable viewports
    rtl.fireEvent.click(getByText("Process"));
    rtl.fireEvent.click(getByText("Tools"));
    const bashButtons = Array.from(container.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes("Bash"),
    );
    const toolBtn = bashButtons[bashButtons.length - 1];
    expect(toolBtn).toBeTruthy();
    if (toolBtn) rtl.fireEvent.click(toolBtn);
    const viewports = Array.from(container.querySelectorAll('[data-slot="scroll-area-viewport"]'));
    expect(viewports.some((el) => el.className.includes("max-h-64"))).toBe(true);
    expect(viewports.some((el) => el.className.includes("max-h-80"))).toBe(true);
  });
});
