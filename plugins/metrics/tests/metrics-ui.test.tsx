import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "../../../packages/web-core/tests/setup-dom.ts";
import type { AgentRunMetric } from "../src/schema.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");
let metricsWeb: typeof import("../src/web/index.ts");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
  metricsWeb = await import("../src/web/index.ts");
});

function makeRow(overrides: Partial<AgentRunMetric> = {}): AgentRunMetric {
  return {
    runId: "run_1",
    orgId: "org_1",
    projectId: "prj_1",
    channelId: "ch_1",
    threadId: "",
    projectName: "AgentX",
    channelName: "general",
    threadTitle: "",
    conversationType: "channel",
    conversationId: "ch_1",
    messageId: "msg_1",
    responseMessageId: "msg_2",
    agentId: "agt_1",
    agentName: "Claude Alpha",
    provider: "claude",
    model: "claude-3-7-sonnet",
    status: "completed",
    startedAt: 1_700_000_000_000,
    firstTokenAt: 1_700_000_000_500,
    completedAt: 1_700_000_003_000,
    ttftMs: 500,
    durationMs: 3000,
    tps: 45.2,
    inputTokens: 1000,
    cachedInputTokens: 200,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 200,
    outputTokens: 150,
    reasoningOutputTokens: 20,
    totalTokens: 1150,
    cacheHitRate: 0.2,
    totalCostUsd: 0.0123,
    rawUsageJson: "{}",
    createdAt: 1_700_000_003_000,
    runCount: 3,
    completedRuns: 2,
    failedRuns: 1,
    canceledRuns: 0,
    ttftSumMs: 1500,
    ttftSampleCount: 3,
    ...overrides,
  };
}

describe("@agentx/plugin-metrics UI (M-FE6c TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    webCore.useSlotStore.getState().clear();
  });

  test("registerMetricsWebPlugin registers nav.projectViews slot and disposes cleanly", async () => {
    const dispose = metricsWeb.registerMetricsWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });
    const slots = webCore.useSlotStore.getState().getSlot("nav.projectViews");
    expect(slots.some((s) => s.id === "metrics" && s.label === "Metrics")).toBe(true);
    await dispose();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toHaveLength(0);
  });

  test("MetricsView renders empty prompt when no projectId is selected", () => {
    expect(metricsWeb.formatTimestamp(null)).toBe("—");
    expect(
      metricsWeb.scopeLabel(makeRow({ threadId: "", channelId: "ch_x", channelName: "" })),
    ).toBe("Channel ch_x");
    expect(
      metricsWeb.scopeLabel(
        makeRow({ threadId: "", channelId: "", projectId: "prj_1", projectName: "" }),
      ),
    ).toBe("Project prj_1");
    expect(metricsWeb.scopeLabel(makeRow({ threadId: "", channelId: "", projectId: "" }))).toBe(
      "—",
    );

    const { getByTestId } = rtl.render(<metricsWeb.MetricsView token="tok_1" projectId={null} />);
    expect(getByTestId("metrics-view").textContent).toContain(
      "Select a project to inspect Agent run metrics.",
    );
  });

  test("MetricsView loads scopes, switches Project/Channel/Thread, By Agent/All Runs, provider filter, and Refresh", async () => {
    const groupedRows = [
      makeRow({ agentId: "agt_1", agentName: "Claude Alpha", provider: "claude" }),
      makeRow({
        runId: "run_2",
        agentId: "agt_long_identifier_1234",
        agentName: "",
        provider: "custom-llm",
        model: "",
        threadId: "thr_1",
        threadTitle: "Thread Alpha",
        cachedInputTokens: null,
        cacheReadInputTokens: 50,
        totalCostUsd: 0.00005,
        ttftMs: 12_000,
        tps: 120,
      }),
    ];
    const rawRows = [
      makeRow({ runId: "run_raw_1", status: "completed", provider: "fake", tps: 5.5 }),
      makeRow({ runId: "run_raw_2", status: "failed", provider: "codex", tps: 15.2 }),
    ];

    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      calls.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/scopes")) {
        return Response.json({
          projectId: "prj_1",
          channels: [
            { id: "ch_1", name: "general", type: "text" },
            { id: "ch_2", name: "forum-1", type: "forum" },
          ],
          threads: [
            { id: "thr_1", channelId: "ch_2", title: "Thread Alpha" },
            { id: "thr_2", channelId: "ch_2", title: "Thread Beta" },
          ],
        });
      }
      const group = url.searchParams.get("group");
      const provider = url.searchParams.get("provider");
      if (provider === "pi") {
        return Response.json({
          metrics: [],
          overview: {
            totalRuns: 0,
            completedRuns: 0,
            failedRuns: 0,
            canceledRuns: 0,
            totalTokens: null,
            totalCostUsd: null,
            ttftSumMs: null,
            ttftSampleCount: 0,
            avgTtftMs: null,
          },
        });
      }
      const metrics = group === "agent" ? groupedRows : rawRows;
      return Response.json({
        metrics,
        overview: {
          totalRuns: 6,
          completedRuns: 4,
          failedRuns: 2,
          canceledRuns: 0,
          totalTokens: 2300,
          totalCostUsd: 0.0124,
          ttftSumMs: 3000,
          ttftSampleCount: 6,
          avgTtftMs: 500,
        },
      });
    }) as typeof fetch;

    const { getByTestId, getByRole, getByLabelText, queryByTestId } = rtl.render(
      <metricsWeb.MetricsView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => expect(getByTestId("metrics-table")).toBeTruthy());
    expect(getByTestId("metrics-stat-total-runs").textContent).toContain("6");
    expect(getByTestId("metrics-stat-total-tokens").textContent).toContain("2,300");
    expect(getByTestId("metrics-stat-avg-ttft").textContent).toContain("500ms");
    expect(getByTestId("metrics-stat-total-cost").textContent).toContain("$0.0124");
    expect(getByTestId("metrics-agent-cards").textContent).toContain("Claude Alpha");
    expect(getByTestId("metrics-table").textContent).toContain("Completed");

    // Switch to All Runs
    rtl.fireEvent.click(getByRole("button", { name: "All Runs" }));
    await rtl.waitFor(() => expect(getByTestId("metrics-table").textContent).toContain("Status"));
    expect(queryByTestId("metrics-agent-cards")).toBeNull();
    expect(getByTestId("metrics-table").textContent).toContain("completed");
    expect(getByTestId("metrics-table").textContent).toContain("failed");

    // Switch to Channel scope and pick forum channel
    rtl.fireEvent.click(getByRole("button", { name: "Channel" }));
    const channelSelect = getByLabelText("Metrics channel") as HTMLSelectElement;
    rtl.fireEvent.change(channelSelect, { target: { value: "ch_2" } });
    await rtl.waitFor(() => expect(calls.some((c) => c.includes("/channels/ch_2"))).toBe(true));

    // Switch to Thread scope
    rtl.fireEvent.click(getByRole("button", { name: "Thread" }));
    const threadSelect = getByLabelText("Metrics thread") as HTMLSelectElement;
    await rtl.waitFor(() => expect(threadSelect.value).toBe("thr_1"));
    rtl.fireEvent.change(threadSelect, { target: { value: "thr_2" } });
    await rtl.waitFor(() =>
      expect(calls.some((c) => c.includes("/conversations/thread/thr_2"))).toBe(true),
    );

    // Filter by provider yielding empty state
    const providerSelect = getByLabelText("Metrics provider") as HTMLSelectElement;
    rtl.fireEvent.change(providerSelect, { target: { value: "pi" } });
    await rtl.waitFor(() => expect(getByTestId("metrics-empty")).toBeTruthy());

    // Restore provider & Refresh
    rtl.fireEvent.change(providerSelect, { target: { value: "" } });
    await rtl.waitFor(() => expect(getByTestId("metrics-table")).toBeTruthy());
    const previous = calls.length;
    const lastQuery = calls.at(-1);
    if (!lastQuery) throw new Error("Expected a metrics request before refresh");
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(calls.slice(previous)).toEqual([lastQuery]));
  });

  test("MetricsView handles HTTP errors, network errors, and stale response race guards", async () => {
    let slowStarted = false;
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let mode: "ok" | "http-err" | "net-err" | "slow-then-fast" = "http-err";

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      if (url.pathname.endsWith("/scopes")) {
        return new Response("bad", { status: 500 });
      }
      if (mode === "http-err") {
        return new Response("fail", { status: 502 });
      }
      if (mode === "net-err") {
        throw new Error("Network offline");
      }
      if (mode === "slow-then-fast" && url.searchParams.get("group") === "agent") {
        slowStarted = true;
        await slow;
        return Response.json({ metrics: [makeRow({ agentName: "Stale Agent" })] });
      }
      return Response.json({
        metrics: [makeRow({ runId: "fast_1", agentName: "Fast Agent", status: "canceled" })],
      });
    }) as typeof fetch;

    const { getByRole, queryByRole, getByTestId } = rtl.render(
      <metricsWeb.MetricsView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() =>
      expect(getByRole("alert").textContent).toContain("Failed to load metrics (502)"),
    );

    mode = "net-err";
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(getByRole("alert").textContent).toContain("Network offline"));

    mode = "slow-then-fast";
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(slowStarted).toBe(true));
    // Switch to All Runs while By Agent is still pending
    rtl.fireEvent.click(getByRole("button", { name: "All Runs" }));
    await rtl.waitFor(() =>
      expect(getByTestId("metrics-table").textContent).toContain("Fast Agent"),
    );
    expect(queryByRole("alert")).toBeNull();
    // Release stale By Agent fetch -> must not overwrite All Runs
    await rtl.act(async () => {
      releaseSlow();
      await slow;
    });
    expect(getByTestId("metrics-table").textContent).toContain("Fast Agent");
    expect(getByTestId("metrics-table").textContent).not.toContain("Stale Agent");
  });
});
