import { describe, expect, test } from "bun:test";
import { buildRunMetricRecord, computeMetricGenerationSeconds } from "../src/server/calculator.ts";
import { TurnTimer } from "../src/server/timer.ts";

describe("@agentx/plugin-metrics TurnTimer multi-step generation timing (P1 #2 TDD)", () => {
  test("excludes main-agent tool execution time across 0ms and 9000ms tool durations (exact TPS parity)", () => {
    const runWithToolMs = (toolDurationMs: number) => {
      const timer = new TurnTimer(1000);
      // Step 1: prefill 100ms + stream 500ms -> tool starts at 1600
      timer.observeDelta({ text: "Thinking..." }, 1100);
      timer.observeDelta(
        { process: [{ type: "tool_call", toolCallId: "t1", status: "running" }] },
        1600,
      );
      // Tool runs for toolDurationMs
      const resumeAt = 1600 + toolDurationMs;
      timer.observeDelta({ process: [{ type: "tool_result", toolCallId: "t1" }] }, resumeAt);
      // Step 2: prefill 100ms + stream 500ms -> reply lands at resumeAt + 600
      timer.observeDelta({ text: "Final answer" }, resumeAt + 100);
      const completedAt = resumeAt + 600;
      const observedGenerationMs = timer.finishAt(completedAt);

      const record = buildRunMetricRecord({
        runId: `run_tool_${toolDurationMs}`,
        orgId: "org_1",
        projectId: "prj_1",
        channelId: "ch_1",
        threadId: "",
        conversationType: "channel",
        conversationId: "ch_1",
        messageId: "m1",
        responseMessageId: "m2",
        agentId: "agt_1",
        agentName: "Bot",
        provider: "claude",
        agentModel: "claude-sonnet-4",
        status: "completed",
        startedAt: 1000,
        firstTokenAt: timer.firstTokenAt,
        completedAt,
        createdAt: completedAt,
        observedGenerationMs,
        usage: { outputTokens: 100 },
      });
      return { observedGenerationMs, tps: record.tps, ttftMs: record.ttftMs };
    };

    const fastTool = runWithToolMs(0);
    const slowTool = runWithToolMs(9000);

    expect(fastTool.observedGenerationMs).toBe(1000);
    expect(slowTool.observedGenerationMs).toBe(1000);
    expect(fastTool.tps).toBeCloseTo(100, 5);
    expect(slowTool.tps).toBeCloseTo(100, 5);
    expect(fastTool.ttftMs).toBe(100);
    expect(slowTool.ttftMs).toBe(100);
  });

  test("handles parallel tools, subagent-only process items, terminal tool_call statuses, and user input waits", () => {
    const timer = new TurnTimer(1000);

    // Step 1 streams 1100..1600 (500ms)
    timer.observeDelta({ text: "Starting tools" }, 1100);
    // Two parallel main-agent tools start
    timer.observeDelta(
      {
        process: [
          { type: "tool_call", toolCallId: "t1", status: "running" },
          { type: "tool_call", toolCallId: "t2", status: "in_progress" },
        ],
      },
      1600,
    );
    // Subagent thinking & tool_call while main tools are open must be ignored completely
    timer.observeDelta(
      {
        thinking: "subagent inner thought",
        process: [{ type: "tool_call", toolCallId: "sub_1", parentToolCallId: "t1" }],
      },
      2500,
    );
    // t1 completes via terminal tool_call status, t2 still running -> remains paused!
    timer.observeDelta(
      { process: [{ type: "tool_call", toolCallId: "t1", status: "completed" }] },
      3000,
    );
    // t2 completes via terminal status "failed" at 5000 -> resumes fresh step at 5000
    timer.observeDelta(
      { process: [{ type: "tool_call", toolCallId: "t2", status: "failed" }] },
      5000,
    );
    // Step 2 streams 5100..5500 (400ms), then pauses for user input request
    timer.observeDelta({ text: "Need confirmation" }, 5100);
    timer.inputWaitStartedAt(5500);
    // User thinks for 10,000ms (5500..15500), then answers; model streams 15600..16100 (500ms)
    timer.observeDelta({ text: "Done!" }, 15600);
    const totalGenMs = timer.finishAt(16100);

    // 500ms (step 1) + 400ms (step 2) + 500ms (step 3) = 1400ms
    expect(totalGenMs).toBe(1400);
    expect(timer.firstTokenAt).toBe(1100);
  });

  test("preserves 250ms single-step burst fallback and usage duration precedence", () => {
    // Single-step burst: started 1000, first stream 2000, finished 2100 (100ms < 250ms -> uses full 1100ms)
    const burst = new TurnTimer(1000);
    burst.observeDelta({ text: "ok" }, 2000);
    expect(burst.finishAt(2100)).toBe(1100);

    // Precedence: generationDurationMs > durationApiMs > observedGenerationMs > fallback
    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 5000,
        firstTokenAt: 2000,
        observedGenerationMs: 1200,
        usage: { generationDurationMs: 800, durationApiMs: 900 },
      }),
    ).toBeCloseTo(0.8, 6);

    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 5000,
        firstTokenAt: 2000,
        observedGenerationMs: 1200,
        usage: { durationApiMs: 900 },
      }),
    ).toBeCloseTo(0.9, 6);

    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 5000,
        firstTokenAt: 2000,
        observedGenerationMs: 1200,
      }),
    ).toBeCloseTo(1.2, 6);
  });

  test("R2 P1 #1: inputWaitCompletedAt resumes for short bursts, reply-only turns, and preserves open tools", () => {
    // 1. Short stream (<250ms) after user answer counts full post-answer prefill + stream
    const shortAfterAnswer = new TurnTimer(1000);
    shortAfterAnswer.observeDelta({ text: "step1" }, 1050);
    shortAfterAnswer.inputWaitStartedAt(1330, "q1"); // 280ms streamed
    // 450ms user wait (1330..1780)
    shortAfterAnswer.inputWaitCompletedAt(1780, "q1");
    // 700ms post-answer prefill (1780..2480) + 50ms short stream (2480..2530) => 750ms stepTotal
    shortAfterAnswer.observeDelta({ text: "ok" }, 2480);
    expect(shortAfterAnswer.finishAt(2530)).toBe(280 + 750);

    // 2. Final reply only (0 text deltas after answer)
    const replyOnly = new TurnTimer(1000);
    replyOnly.observeDelta({ text: "step1" }, 1050);
    replyOnly.inputWaitStartedAt(1350, "q2"); // 300ms streamed
    replyOnly.inputWaitCompletedAt(2000, "q2"); // 650ms user wait excluded
    expect(replyOnly.observeCompleted("Final answer without deltas", false, 2600)).toBe(300 + 600);

    // 3. Input resolved while main-agent tool is still running preserves tool pause
    const toolPermission = new TurnTimer(1000);
    toolPermission.observeDelta({ text: "running tool" }, 1100);
    toolPermission.toolStartedAt("t1", 1600); // 500ms step 1
    toolPermission.inputWaitStartedAt(1650, "q_perm");
    toolPermission.inputWaitCompletedAt(2150, "q_perm"); // t1 still open!
    toolPermission.toolCompletedAt("t1", 3150); // 1000ms tool exec after approval excluded
    toolPermission.observeDelta({ text: "done" }, 3250);
    expect(toolPermission.finishAt(3750)).toBe(500 + 500);
  });

  test("R2 P1 #2: observePlanAt preserves standalone plan TTFT without clearing open tools or input waits", () => {
    // 1. Standalone plan while unpaused sets TTFT and step output
    const standalone = new TurnTimer(1000);
    standalone.observePlanAt(1200);
    expect(standalone.firstTokenAt).toBe(1200);
    expect(standalone.finishAt(1500)).toBe(500);

    // 2. Plan emitted right after tool_call (like Pi update_plan split across run.delta + run.progress)
    const withTool = new TurnTimer(1000);
    withTool.observeDelta({ text: "step1" }, 1100);
    withTool.toolStartedAt("plan_call", 1600); // 500ms step 1
    withTool.observePlanAt(1600); // MUST NOT clear openTools!
    withTool.toolCompletedAt("plan_call", 10600); // 9000ms tool duration excluded
    withTool.observeDelta({ text: "step2" }, 10700);
    expect(withTool.finishAt(11200)).toBe(1000);

    // 3. Plan emitted while waiting for user input MUST NOT clear openInputs
    const withInput = new TurnTimer(1000);
    withInput.observeDelta({ text: "asking" }, 1100);
    withInput.inputWaitStartedAt(1600, "q1"); // 500ms step 1
    withInput.observePlanAt(2000); // MUST NOT unpause!
    withInput.inputWaitCompletedAt(6000, "q1");
    withInput.observeDelta({ text: "final" }, 6100);
    expect(withInput.finishAt(6600)).toBe(1000);
  });
});
