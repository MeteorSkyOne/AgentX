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
});
