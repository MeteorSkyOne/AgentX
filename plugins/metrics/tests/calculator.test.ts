import { describe, expect, test } from "bun:test";
import {
  buildRunMetricRecord,
  computeMetricCacheHitRate,
  computeMetricGenerationSeconds,
  extractRuntimeUsage,
  normalizeMetricRow,
  normalizeProvider,
} from "../src/server/calculator.ts";

describe("@agentx/plugin-metrics calculator (TDD)", () => {
  test("normalizes v1/v2 provider kinds and preserves custom runtime slugs", () => {
    expect(normalizeProvider("")).toBe("fake");
    expect(normalizeProvider("fake")).toBe("fake");
    expect(normalizeProvider("claude")).toBe("claude");
    expect(normalizeProvider("claude-persistent")).toBe("claude");
    expect(normalizeProvider("codex")).toBe("codex");
    expect(normalizeProvider("codex-persistent")).toBe("codex");
    expect(normalizeProvider("  pi  ")).toBe("pi");
    expect(normalizeProvider("agy")).toBe("agy");
    expect(normalizeProvider(" custom-llm ")).toBe("custom-llm");
  });

  test("computes cache hit rate matching v1 semantics across Anthropic and OpenAI token shapes", () => {
    // Anthropic shape: input + cacheCreation + cacheRead
    expect(
      computeMetricCacheHitRate({
        inputTokens: 200,
        cacheCreationInputTokens: 300,
        cacheReadInputTokens: 500,
        cachedInputTokens: null,
      }),
    ).toBeCloseTo(0.5, 6);

    // OpenAI/Codex shape: cachedInputTokens subset of inputTokens
    expect(
      computeMetricCacheHitRate({
        inputTokens: 1000,
        cachedInputTokens: 750,
        cacheCreationInputTokens: null,
        cacheReadInputTokens: null,
      }),
    ).toBeCloseTo(0.75, 6);

    // Fallback when cachedInputTokens > inputTokens
    expect(
      computeMetricCacheHitRate({
        inputTokens: 200,
        cachedInputTokens: 800,
        cacheCreationInputTokens: null,
        cacheReadInputTokens: null,
      }),
    ).toBeCloseTo(0.8, 6);

    // Zero or absent cached tokens => null
    expect(
      computeMetricCacheHitRate({
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      }),
    ).toBeNull();
  });

  test("computes generation seconds with v1 precedence and 250ms burst fallback", () => {
    // 1. usage.generationDurationMs takes highest precedence
    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 5000,
        firstTokenAt: 2000,
        usage: { generationDurationMs: 1500, durationApiMs: 2500 },
      }),
    ).toBeCloseTo(1.5, 6);

    // 2. usage.durationApiMs takes second precedence
    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 5000,
        firstTokenAt: 2000,
        usage: { durationApiMs: 2500 },
      }),
    ).toBeCloseTo(2.5, 6);

    // 3. observed >= 250ms uses completedAt - firstTokenAt
    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 4000,
        firstTokenAt: 2000,
      }),
    ).toBeCloseTo(2.0, 6);

    // 4. observed < 250ms burst falls back to total duration when total > observed
    expect(
      computeMetricGenerationSeconds({
        startedAt: 1000,
        completedAt: 3100,
        firstTokenAt: 3000,
      }),
    ).toBeCloseTo(2.1, 6);

    // 5. missed start uses usage.durationMs if present, else 0
    expect(
      computeMetricGenerationSeconds({
        startedAt: 5000,
        completedAt: 5000,
        firstTokenAt: null,
        missedStart: true,
        usage: { durationMs: 4000 },
      }),
    ).toBeCloseTo(4.0, 6);
  });

  test("builds full run metric record with inferred totalTokens, usage.firstTokenAt override, clamping, and bounded raw JSON", () => {
    const record = buildRunMetricRecord({
      runId: "run_1",
      orgId: "org_1",
      projectId: "prj_1",
      channelId: "ch_1",
      threadId: "",
      conversationType: "channel",
      conversationId: "ch_1",
      messageId: "msg_user",
      responseMessageId: "msg_reply",
      agentId: "agt_1",
      agentName: "Claude Bot",
      provider: "claude-persistent",
      agentModel: "claude-sonnet-4",
      status: "completed",
      startedAt: 10_000,
      firstTokenAt: 10_600,
      completedAt: 13_000,
      createdAt: 13_005,
      usage: {
        model: "claude-sonnet-4-5",
        inputTokens: 400,
        cacheCreationInputTokens: 100,
        cacheReadInputTokens: 500,
        outputTokens: 200,
        reasoningOutputTokens: 40,
        totalCostUsd: 0.0123,
        firstTokenAt: 10_500,
        raw: { huge: "x".repeat(80_000) },
      },
    });

    expect(record.provider).toBe("claude");
    expect(record.model).toBe("claude-sonnet-4-5");
    expect(record.firstTokenAt).toBe(10_500);
    expect(record.ttftMs).toBe(500);
    expect(record.durationMs).toBe(3000);
    expect(record.tps).toBeCloseTo(200 / 2.5, 6);
    expect(record.totalTokens).toBe(600);
    expect(record.cacheHitRate).toBeCloseTo(0.5, 6);
    expect(record.totalCostUsd).toBeCloseTo(0.0123, 6);

    const parsedRaw = JSON.parse(record.rawUsageJson) as { truncated?: boolean; bytes?: number };
    expect(parsedRaw.truncated).toBe(true);
    expect((parsedRaw.bytes ?? 0) > 65_536).toBe(true);

    // Clamping pre-computed out-of-range cacheHitRate on normalizeMetricRow
    const normalized = normalizeMetricRow({
      ...record,
      inputTokens: null,
      cachedInputTokens: null,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
      cacheHitRate: 1.5,
    });
    expect(normalized.cacheHitRate).toBe(1);
  });

  test("extractRuntimeUsage tolerates malformed metadata without throwing", () => {
    expect(extractRuntimeUsage(null)).toBeUndefined();
    expect(extractRuntimeUsage("bad")).toBeUndefined();
    expect(
      extractRuntimeUsage({
        model: "  gpt-5  ",
        inputTokens: 120.8,
        outputTokens: -5,
        totalCostUsd: Number.NaN,
        durationApiMs: 420,
      }),
    ).toEqual({
      model: "gpt-5",
      inputTokens: 121,
      durationApiMs: 420,
    });
  });
});
