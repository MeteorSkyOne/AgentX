import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Message, ProcessItem } from "@agentx/protocol";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

describe("ProcessTimeline, RunProgress, QuestionPrompt & Subagent grouping", () => {
  test("a persisted reply replaces only its own preview before the terminal event", async () => {
    const { buildConversationTimeline } = await import(
      "../src/components/chat/conversationTimeline.ts"
    );
    const message = (id: string, runId: string): Message => ({
      id,
      orgId: "o",
      conversationType: "channel",
      conversationId: "c",
      senderType: "agent",
      senderId: "a",
      kind: "text",
      body: "same reply",
      metadata: { runId },
      replyToId: null,
      attachments: [],
      createdAt: 2,
      updatedAt: 2,
    });
    const preview = { agentId: "a", text: "same reply", thinking: "", process: [] };
    const rows = buildConversationTimeline(
      [
        { type: "message", message: { ...message("question", "live"), senderType: "user" } },
        { type: "message", message: message("reply", "done") },
        { type: "team", sessionID: "team", messages: [message("member", "grouped")] },
      ],
      [
        // The preview's process fragment must also disappear above the question.
        { ...preview, runId: "done", process: [{ type: "thinking", text: "stale", createdAt: 1 }] },
        { ...preview, runId: "grouped" },
        { ...preview, runId: "live" },
      ],
    );
    expect(rows.map((row) => (row.type === "stream" ? row.item.runId : row.type))).toEqual([
      "message",
      "message",
      "team",
      "live",
    ]);
  });

  test("renders the server duration, interpolates between updates and freezes on error", async () => {
    const { StreamingItem } = await import("../src/components/chat/ProcessTimeline.tsx");
    const item = {
      runId: "timed",
      agentId: "a",
      thinking: "",
      process: [],
      text: "",
      startedAt: 42,
      elapsedMs: 125000,
      sampledAt: performance.now() - 2100,
    };
    const view = rtl.render(<StreamingItem item={item} />);
    try {
      expect(view.getByText("Working 2m 7s")).toBeTruthy();
      view.rerender(<StreamingItem item={{ ...item, elapsedMs: 132000, error: "disconnected" }} />);
      expect(view.getByText("Working 2m 12s")).toBeTruthy();
    } finally {
      view.unmount();
    }
  });

  test("keeps public progress in sequence in both timeline formats and leaves thinking collapsed", async () => {
    const { InterleavedMessageBody } = await import("../src/components/chat/ProcessTimeline.tsx");
    const { replyPlainText } = await import("../src/components/chat/subagentGrouping.ts");
    const process: ProcessItem[] = [
      { type: "thinking", text: "private note" },
      { type: "commentary", text: "First" },
      { type: "tool_call", toolName: "Agent", toolCallId: "a" },
      { type: "subagent_started", toolCallId: "a" },
      { type: "commentary", text: "child note", parentToolCallId: "a" },
      { type: "tool_result", toolCallId: "a" },
      { type: "commentary", text: "Second" },
      { type: "tool_call", toolName: "read" },
    ];
    // Exercise the loaded Markdown renderer, not only the synchronous Suspense fallback.
    await import("../src/components/chat/MarkdownRenderer.tsx");
    const view = rtl.render(<InterleavedMessageBody text="**Answer**" processItems={process} />);
    try {
      await rtl.waitFor(() =>
        expect(view.container.querySelector("strong")?.textContent).toBe("Answer"),
      );
      const order = () =>
        Array.from(view.container.querySelectorAll('button, [data-testid="message-body"]'), (n) =>
          n.tagName === "BUTTON" ? "Process" : n.textContent,
        );
      expect(order()).toEqual(["Process", "First", "Process", "Second", "Process", "Answer"]);
      expect(view.container.textContent).not.toContain("private note");
      expect(replyPlainText("Answer", process)).toBe("First\n\nSecond\n\nAnswer");
      const text =
        "<!-- process-break:1 -->\nFirst\n<!-- process-break:5 -->\nSecond\n<!-- process-break:6 -->\nAnswer";
      view.rerender(
        <InterleavedMessageBody
          text={text}
          processItems={process.filter(
            (item) => item.type !== "commentary" || item.parentToolCallId,
          )}
        />,
      );
      expect(order()).toEqual(["Process", "First", "Process", "Second", "Process", "Answer"]);
      expect(replyPlainText(text, [])).toBe("First\n\nSecond\n\nAnswer");
    } finally {
      view.unmount();
    }
  });

  test("groups subagent items under parent tool call and interleaves process-break segments", async () => {
    const { partitionSubagentItems } = await import("../src/components/chat/subagentGrouping.ts");
    const { InterleavedMessageBody } = await import("../src/components/chat/ProcessTimeline.tsx");

    const items: ProcessItem[] = [
      { type: "thinking", text: "Planning step" },
      {
        type: "tool_call",
        toolName: "Agent",
        toolCallId: "sub_1",
        input: { description: "Search docs" },
      },
      { type: "subagent_started", toolCallId: "sub_1" },
      {
        type: "tool_call",
        toolName: "read_file",
        toolCallId: "rf_1",
        parentToolCallId: "sub_1",
      },
      { type: "tool_result", toolCallId: "rf_1", output: "ok", parentToolCallId: "sub_1" },
      { type: "subagent_completed", toolCallId: "sub_1" },
      { type: "tool_result", toolCallId: "sub_1", output: "found" },
    ];

    const partitioned = partitionSubagentItems(items);
    expect(partitioned.subagentGroups).toHaveLength(1);
    expect(partitioned.subagentGroups[0]?.description).toBe("Search docs");
    expect(partitioned.subagentGroups[0]?.active).toBe(false);
    expect(partitioned.subagentGroups[0]?.items).toHaveLength(2);

    const { getByText } = rtl.render(
      <InterleavedMessageBody
        text={"Intro\n<!-- process-break:7 -->\nConclusion"}
        processItems={items}
        defaultProcessOpen
      />,
    );

    expect(getByText("Intro")).toBeTruthy();
    expect(getByText("Conclusion")).toBeTruthy();
    expect(getByText("Subagent")).toBeTruthy();
    expect(getByText("Search docs")).toBeTruthy();
  });

  test("lazy-fetches redacted process item details on expand and retries on error", async () => {
    const { InterleavedMessageBody } = await import("../src/components/chat/ProcessTimeline.tsx");

    let attempts = 0;
    const fetchedIndices: number[] = [];
    const fetchProcessItem = async (_messageId: string, index: number) => {
      fetchedIndices.push(index);
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Network hiccup");
      }
      return {
        item: {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "call_bash_1",
          input: { command: "echo hi" },
        },
        result: {
          type: "tool_result",
          toolCallId: "call_bash_1",
          status: "completed",
          output: "hi from bash",
        },
      };
    };

    const summaryItems: Array<ProcessItem & { processIndex?: number; hasDetails?: boolean }> = [
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call_bash_1",
        status: "completed",
        processIndex: 0,
        hasDetails: true,
      },
    ];

    const { getByText, getByRole } = rtl.render(
      <InterleavedMessageBody
        text="Done."
        processItems={summaryItems}
        messageID="msg_lazy_1"
        defaultProcessOpen
        onFetchProcessItem={fetchProcessItem}
      />,
    );

    // Open Tools fragment then Tool row
    rtl.fireEvent.click(getByText("Tools"));
    rtl.fireEvent.click(getByRole("button", { name: /Tool call.*bash/i }));

    await rtl.waitFor(() => {
      expect(getByText("Network hiccup")).toBeTruthy();
    });
    expect(fetchedIndices).toEqual([0]);

    rtl.fireEvent.click(getByRole("button", { name: "Retry" }));
    await rtl.waitFor(() => {
      expect(getByText("echo hi")).toBeTruthy();
      expect(getByText("hi from bash")).toBeTruthy();
    });
  });

  test("triggers stop subagent callback on active subagent", async () => {
    const { InterleavedMessageBody } = await import("../src/components/chat/ProcessTimeline.tsx");

    const stopped: string[] = [];
    const items: ProcessItem[] = [
      {
        type: "tool_call",
        toolName: "Task",
        toolCallId: "sub_active_1",
        input: { description: "Long task" },
      },
      { type: "subagent_started", toolCallId: "sub_active_1" },
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "c1",
        parentToolCallId: "sub_active_1",
      },
    ];

    const { getByTitle } = rtl.render(
      <InterleavedMessageBody
        text=""
        processItems={items}
        defaultProcessOpen
        onStopSubagent={async (id) => {
          stopped.push(id);
        }}
      />,
    );

    rtl.fireEvent.click(getByTitle("Stop subagent"));
    await rtl.waitFor(() => {
      expect(stopped).toEqual(["sub_active_1"]);
    });
  });

  test("renders RunProgress goal & collapsible plan steps", async () => {
    const { RunProgress } = await import("../src/components/chat/RunProgress.tsx");
    const { getByTestId, getByText } = rtl.render(
      <RunProgress
        goal={{
          objective: "Ship M-FE2",
          status: "active",
          tokensUsed: 12000,
          tokenBudget: 50000,
          timeUsedSeconds: 125,
          iterations: 2,
          lastReason: "Checking coverage",
        }}
        plan={{
          explanation: "Step-by-step rollout",
          steps: [
            { step: "Write tests", status: "completed" },
            { step: "Implement UI", status: "in_progress" },
          ],
        }}
        live
      />,
    );

    expect(getByTestId("run-goal").textContent).toContain("Pursuing goal");
    expect(getByTestId("run-goal").textContent).toContain("Ship M-FE2");
    expect(getByTestId("run-goal").textContent).toContain("12k / 50k tokens");
    expect(getByTestId("run-plan").textContent).toContain("1/2");
    expect(getByText("Write tests")).toBeTruthy();
    expect(getByText("Implement UI")).toBeTruthy();
  });

  test("QuestionPrompt renders options with descriptions and submits free-text or selected option", async () => {
    const { QuestionPrompt } = await import("../src/components/chat/QuestionPrompt.tsx");
    const submitted: string[] = [];

    const { getByText, getByPlaceholderText, getByRole } = rtl.render(
      <QuestionPrompt
        question={{
          runId: "run_1",
          agentId: "ag_1",
          questionId: "q_1",
          question: "Choose a deployment mode",
          options: [
            { label: "canary", description: "10% traffic" },
            { label: "full", description: "100% traffic" },
          ],
        }}
        agentName="Deployer"
        onSubmit={(ans) => {
          submitted.push(ans);
        }}
      />,
    );

    expect(getByText("10% traffic")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: /canary/i }));
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));
    await rtl.waitFor(() => {
      expect(submitted).toEqual(["canary"]);
    });

    const input = getByPlaceholderText("Type your response...");
    rtl.fireEvent.change(input, { target: { value: "custom rollout" } });
    rtl.fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    await rtl.waitFor(() => {
      expect(submitted).toEqual(["canary", "custom rollout"]);
    });
  });

  test("renders StreamingItem, conversationTimeline splitting, Skill cards, and all RunProgress goal statuses", async () => {
    const { StreamingItem } = await import("../src/components/chat/ProcessTimeline.tsx");
    const { buildConversationTimeline } = await import(
      "../src/components/chat/conversationTimeline.ts"
    );
    const { goalStatusLabel, RunProgress } = await import("../src/components/chat/RunProgress.tsx");

    expect(goalStatusLabel({ objective: "o", status: "complete" }).tone).toBe("success");
    expect(goalStatusLabel({ objective: "o", status: "paused" }).tone).toBe("warning");
    expect(goalStatusLabel({ objective: "o", status: "blocked" }).tone).toBe("warning");
    expect(goalStatusLabel({ objective: "o", status: "usage_limited" }).tone).toBe("warning");
    expect(
      goalStatusLabel({ objective: "o", status: "budget_limited", tokenBudget: 10 }).label,
    ).toBe("Goal unmet");
    expect(goalStatusLabel({ objective: "o", status: "cleared" }).tone).toBe("muted");

    const rows = buildConversationTimeline(
      [
        {
          type: "message",
          message: {
            id: "u1",
            orgId: "o1",
            conversationType: "channel",
            conversationId: "c1",
            senderType: "user",
            senderId: "u1",
            kind: "text",
            body: "Interrupt",
            metadata: {},
            replyToId: null,
            attachments: [],
            createdAt: 2000,
            updatedAt: 2000,
          },
        },
        {
          type: "message",
          message: {
            id: "b1",
            orgId: "o1",
            conversationType: "channel",
            conversationId: "c1",
            senderType: "agent",
            senderId: "ag1",
            kind: "text",
            body: "Before\n<!-- process-break:1 -->\nAfter",
            metadata: {
              process: [
                {
                  type: "tool_call",
                  toolName: "Skill",
                  toolCallId: "s1",
                  input: { skill: "review", args: "--fast" },
                  createdAt: 1500,
                },
                { type: "tool_result", toolCallId: "s1", output: "done", createdAt: 2500 },
              ],
            },
            replyToId: null,
            attachments: [],
            createdAt: 3000,
            updatedAt: 3000,
          },
        },
      ],
      [
        {
          runId: "r_live",
          agentId: "ag1",
          text: "Streaming reply",
          thinking: "",
          process: [{ type: "tool_call", toolName: "bash", toolCallId: "tc_1", createdAt: 2500 }],
          team: {
            sessionId: "ts1",
            rootMessageId: "u1",
            leaderAgentId: "ag1",
            phase: "lead",
            turn: 1,
          },
          startedAt: Date.now() - 2000,
        },
      ],
    );
    expect(rows.some((r) => r.type === "process")).toBe(true);
    expect(rows.some((r) => r.type === "stream")).toBe(true);

    let canceledAgent = "";
    const { getByRole, getByText } = rtl.render(
      <>
        <StreamingItem
          item={{
            runId: "r_live",
            agentId: "ag1",
            text: "Working...",
            thinking: "",
            process: [
              {
                type: "tool_call",
                toolName: "Skill",
                toolCallId: "sk_1",
                input: { skill: "deploy", args: "prod" },
              },
              {
                type: "tool_call",
                toolName: "Agent",
                toolCallId: "sa_1",
                input: { description: "Helper" },
              },
              { type: "subagent_started", toolCallId: "sa_1" },
            ],
            team: {
              sessionId: "ts1",
              rootMessageId: "u1",
              leaderAgentId: "ag1",
              phase: "lead",
              turn: 1,
            },
            startedAt: Date.now() - 1000,
          }}
          agentName="Bot"
          onCancel={(id) => {
            canceledAgent = id;
          }}
        />
        <RunProgress goal={{ objective: "Done", status: "complete", tokenBudget: 100 }} />
      </>,
    );

    expect(getByText("1 subagent")).toBeTruthy();
    rtl.fireEvent.click(getByText("Tools"));
    expect(getByText("/deploy")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Cancel ag1" }));
    expect(canceledAgent).toBe("ag1");
  });

  test("covers processItemPreview, subagentGrouping fallbacks, QuestionPrompt queue, and raw JSON toggle", async () => {
    const { toolPreview, shortID, formatJSON, rawProcessValue } = await import(
      "../src/components/chat/processItemPreview.ts"
    );
    const { mergeToolProcessItems, partitionSubagentItems } = await import(
      "../src/components/chat/subagentGrouping.ts"
    );
    const { QuestionPrompt } = await import("../src/components/chat/QuestionPrompt.tsx");
    const { ProcessEntryRow } = await import("../src/components/chat/ProcessItemCard.tsx");

    expect(shortID("abcdefghijklmnop123456")).toContain("...");
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(typeof formatJSON(circ)).toBe("string");

    // toolPreview variants
    const bashPreview = toolPreview({
      type: "tool_call",
      toolName: "Bash",
      input: { command: ["echo", "hello world"], description: "Run echo", extra: 1 },
      result: { type: "tool_result", output: { stdout: "hello world" } },
    });
    expect(bashPreview.title).toBe("Run echo");
    expect(bashPreview.command).toContain("echo");
    expect(bashPreview.body).toBe("hello world");
    expect(bashPreview.params.length).toBeGreaterThan(0);

    const readPreview = toolPreview({
      type: "tool_call",
      toolName: "read_file",
      input: { file_path: "src/app.ts" },
      result: { type: "tool_result", output: { content: "code" } },
    });
    expect(readPreview.params).toContainEqual(["file_path", "src/app.ts"]);
    expect(readPreview.body).toBe("code");

    const rawMixed = rawProcessValue({
      type: "tool_call",
      toolName: "grep",
      input: { pattern: "foo" },
      result: { type: "tool_result", output: "bar" },
    });
    expect(rawMixed).toBeTruthy();

    // subagentDescription fallbacks via partitionSubagentItems
    const variantItems: ProcessItem[] = [
      {
        type: "tool_call",
        toolName: "Agent",
        toolCallId: "v1",
        input: { Role: "Dev", TypeName: "self" },
      },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v1", parentToolCallId: "v1" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v2", input: { TypeName: "self" } },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v2", parentToolCallId: "v2" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v3", input: { prompt: "do x" } },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v3", parentToolCallId: "v3" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v4", input: { Prompt: "do y" } },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v4", parentToolCallId: "v4" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v5", input: { task: "t", agent: "a" } },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v5", parentToolCallId: "v5" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v6", input: { agent: "only-a" } },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v6", parentToolCallId: "v6" },
      { type: "tool_call", toolName: "Agent", toolCallId: "v7", input: {} },
      { type: "tool_call", toolName: "bash", toolCallId: "c_v7", parentToolCallId: "v7" },
    ];
    const variantGroups = partitionSubagentItems(variantItems).subagentGroups.map(
      (g) => g.description,
    );
    expect(variantGroups).toEqual([
      "Dev (self)",
      "self",
      "do x",
      "do y",
      "a: t",
      "only-a",
      "Subagent",
    ]);

    // mergeToolProcessItems fallback without toolCallId + subagent_failed
    const merged = mergeToolProcessItems([
      { type: "tool_call", toolName: "bash", input: { cmd: "ls" } },
      { type: "tool_result", toolName: "bash", output: "ok" },
    ]);
    expect(merged).toHaveLength(1);
    const failedSub = partitionSubagentItems([
      { type: "tool_call", toolName: "Agent", toolCallId: "sa_f" },
      { type: "tool_call", toolName: "bash", toolCallId: "c_f", parentToolCallId: "sa_f" },
      { type: "subagent_failed", toolCallId: "sa_f", text: "boom" },
    ]);
    expect(failedSub.subagentGroups[0]?.active).toBe(false);

    // StopSubagentButton error resets stopping state + QuestionPrompt IME guard
    const { StopSubagentButton } = await import("../src/components/chat/SubagentSection.tsx");
    const qSubmitted: string[] = [];
    const attempts: string[] = [];
    const { getByTitle, getByPlaceholderText: getQPlaceholder } = rtl.render(
      <>
        <StopSubagentButton
          toolCallID="sa_err"
          onStopSubagent={async (id) => {
            attempts.push(id);
            throw new Error("stop failed");
          }}
        />
        <QuestionPrompt
          question={{ runId: "r1", agentId: "a1", questionId: "q2", question: "IME?", options: [] }}
          onSubmit={(ans) => {
            qSubmitted.push(ans);
          }}
        />
      </>,
    );
    rtl.fireEvent.click(getByTitle("Stop subagent"));
    expect(attempts).toEqual(["sa_err"]);
    await rtl.waitFor(() => {
      expect((getByTitle("Stop subagent") as HTMLButtonElement).disabled).toBe(false);
    });
    const qInput = getQPlaceholder("Type your response...");
    rtl.fireEvent.change(qInput, { target: { value: "hold" } });
    const clock = spyOn(performance, "now").mockReturnValue(1000);
    try {
      rtl.fireEvent.compositionStart(qInput);
      expect(rtl.fireEvent.keyDown(qInput, { key: "Enter" })).toBe(true);
      rtl.fireEvent.compositionEnd(qInput);
      clock.mockReturnValue(1039);
      expect(rtl.fireEvent.keyDown(qInput, { key: "Enter" })).toBe(true);
      clock.mockReturnValue(1040);
      expect(rtl.fireEvent.keyDown(qInput, { key: "Enter", shiftKey: true })).toBe(true);
      expect(qSubmitted).toEqual([]);
      await rtl.act(async () => {
        expect(rtl.fireEvent.keyDown(qInput, { key: "Enter" })).toBe(false);
      });
    } finally {
      clock.mockRestore();
    }
    expect(qSubmitted).toEqual(["hold"]);

    // ProcessEntryRow raw toggle
    const { getByRole, getByText } = rtl.render(
      <ProcessEntryRow
        item={{
          type: "tool_call",
          toolName: "bash",
          toolCallId: "tc_raw",
          input: { command: "ls" },
          result: { type: "tool_result", output: "done" },
        }}
      />,
    );
    rtl.fireEvent.click(getByRole("button", { name: /Tool bash/i }));
    const summary = getByText("Details").closest("summary");
    if (!summary) throw new Error("Missing raw tool summary");
    expect(summary.closest("details")?.open).toBe(false);
    rtl.fireEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    expect(getByText(/command/)).toBeTruthy();

    // QuestionPrompt without options renders free-text prompt
    const { getByText: getQText } = rtl.render(
      <QuestionPrompt
        question={{ runId: "r1", agentId: "a1", questionId: "q1", question: "First?", options: [] }}
        onSubmit={() => {}}
      />,
    );
    expect(getQText("First?")).toBeTruthy();
  });

  test("ProcessEntryRow clears stale detail when messageID or processIndex changes", async () => {
    const { ProcessEntryRow } = await import("../src/components/chat/ProcessItemCard.tsx");
    const fetchItem = async (msgId: string) => ({
      item: {
        type: "tool_call",
        toolName: "bash",
        toolCallId: `tc_${msgId}`,
        input: { command: `cmd-${msgId}` },
      },
      result: { type: "tool_result", toolCallId: `tc_${msgId}`, output: `out-${msgId}` },
    });

    const { getByRole, getByText, queryByText, rerender } = rtl.render(
      <ProcessEntryRow
        item={{
          type: "tool_call",
          toolName: "bash",
          toolCallId: "tc_1",
          status: "completed",
          processIndex: 0,
          hasDetails: true,
        }}
        messageID="msg_a"
        onFetchProcessItem={fetchItem}
      />,
    );

    rtl.fireEvent.click(getByRole("button", { name: /Tool call.*bash/i }));
    await rtl.waitFor(() => expect(getByText("out-msg_a")).toBeTruthy());

    rerender(
      <ProcessEntryRow
        item={{
          type: "tool_call",
          toolName: "bash",
          toolCallId: "tc_2",
          status: "completed",
          processIndex: 0,
          hasDetails: true,
        }}
        messageID="msg_b"
        onFetchProcessItem={fetchItem}
      />,
    );

    await rtl.waitFor(() => {
      expect(queryByText("out-msg_a")).toBeNull();
      expect(getByText("out-msg_b")).toBeTruthy();
    });
  });
});
