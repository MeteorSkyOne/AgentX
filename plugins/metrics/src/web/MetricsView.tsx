import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentRunMetric,
  MetricsGroup,
  MetricsOverview,
  MetricsProjectScopesResponse,
  MetricsScopeKind,
} from "../schema.ts";
import { createMetricsClient } from "./client.ts";
import {
  computeOverviewStats,
  formatCost,
  formatInteger,
  formatMilliseconds,
  providerLabel,
} from "./format.ts";
import { MetricsTable } from "./MetricsTable.tsx";

export interface MetricsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

const API_BASE = "/api/plugins/metrics";
const BUILTIN_PROVIDERS = ["claude", "codex", "pi", "agy", "fake"] as const;

interface OwnedMetricsState {
  ownerKey: string;
  rows: AgentRunMetric[];
  overview: MetricsOverview | null;
}

export function MetricsView({ token, projectId }: MetricsViewProps) {
  const client = useMemo(() => createMetricsClient(API_BASE, token), [token]);

  const [scope, setScope] = useState<MetricsScopeKind>("project");
  const [group, setGroup] = useState<MetricsGroup>("agent");
  const [provider, setProvider] = useState("");
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [scopes, setScopes] = useState<MetricsProjectScopesResponse | null>(null);
  const [ownedRows, setOwnedRows] = useState<OwnedMetricsState>({
    ownerKey: "",
    rows: [],
    overview: null,
  });
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const scopesSeqRef = useRef(0);
  const metricsSeqRef = useRef(0);

  // Load project channels/threads whenever projectId or token changes.
  useEffect(() => {
    const seq = ++scopesSeqRef.current;
    setScopes(null);
    setScope("project");
    setSelectedChannelId("");
    setSelectedThreadId("");
    setOwnedRows({ ownerKey: "", rows: [], overview: null });
    setErrorMessage(null);

    if (!projectId || !token) return;

    void (async () => {
      try {
        const res = await client.projects[":projectId"].scopes.$get({
          param: { projectId },
        });
        if (scopesSeqRef.current !== seq) return;
        if (!res.ok) return;
        const data = (await res.json()) as MetricsProjectScopesResponse;
        if (scopesSeqRef.current !== seq) return;
        setScopes(data);
        setSelectedChannelId(data.channels[0]?.id ?? "");
        setSelectedThreadId(data.threads[0]?.id ?? "");
      } catch {
        // Scope dropdown stays project-only on transient errors
      }
    })();
  }, [client, projectId, token]);

  const ownerKey = `${projectId ?? ""}|${scope}|${selectedChannelId}|${selectedThreadId}|${group}|${provider}`;

  const loadMetrics = useCallback(async () => {
    const seq = ++metricsSeqRef.current;
    if (!projectId || !token) {
      setOwnedRows({ ownerKey: "", rows: [], overview: null });
      setLoading(false);
      return;
    }

    if (scope === "channel" && !selectedChannelId) {
      setOwnedRows({ ownerKey, rows: [], overview: null });
      setLoading(false);
      return;
    }
    if (scope === "conversation" && !selectedThreadId) {
      setOwnedRows({ ownerKey, rows: [], overview: null });
      setLoading(false);
      return;
    }

    setLoading(true);
    setErrorMessage(null);
    const query = {
      limit: "100",
      ...(provider ? { provider } : {}),
      ...(group ? { group } : {}),
    };

    try {
      const res =
        scope === "channel"
          ? await client.channels[":channelId"].$get({
              param: { channelId: selectedChannelId },
              query,
            })
          : scope === "conversation"
            ? await client.conversations[":type"][":id"].$get({
                param: { type: "thread", id: selectedThreadId },
                query,
              })
            : await client.projects[":projectId"].$get({
                param: { projectId },
                query,
              });

      if (metricsSeqRef.current !== seq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to load metrics (${res.status})`);
        setLoading(false);
        return;
      }
      const data = (await res.json()) as {
        metrics: AgentRunMetric[];
        overview?: MetricsOverview;
      };
      if (metricsSeqRef.current !== seq) return;
      setOwnedRows({ ownerKey, rows: data.metrics, overview: data.overview ?? null });
      setLoading(false);
    } catch (err) {
      if (metricsSeqRef.current !== seq) return;
      setErrorMessage(err instanceof Error ? err.message : "Failed to load metrics");
      setLoading(false);
    }
  }, [
    client,
    group,
    ownerKey,
    projectId,
    provider,
    scope,
    selectedChannelId,
    selectedThreadId,
    token,
  ]);

  useEffect(() => {
    void refreshTick;
    void loadMetrics();
  }, [loadMetrics, refreshTick]);

  const isOwned = ownedRows.ownerKey === ownerKey;
  const rows = isOwned ? ownedRows.rows : [];
  const grouped = group === "agent";
  const serverOverview = isOwned ? ownedRows.overview : null;
  const overview = useMemo(
    () => serverOverview ?? computeOverviewStats(rows, grouped),
    [serverOverview, rows, grouped],
  );

  const providerOptions = useMemo(() => {
    const set = new Set<string>(BUILTIN_PROVIDERS);
    for (const row of rows) {
      if (row.provider) set.add(row.provider);
    }
    return Array.from(set);
  }, [rows]);

  if (!projectId) {
    return (
      <div data-testid="metrics-view" style={{ padding: 24, color: "#6b7280" }}>
        Select a project to inspect Agent run metrics.
      </div>
    );
  }

  const channels = scopes?.channels ?? [];
  const threads = scopes?.threads ?? [];

  return (
    <div
      data-testid="metrics-view"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        padding: 16,
        gap: 14,
        overflowY: "auto",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Metrics</h2>
          <div style={{ fontSize: 12, color: "#6b7280" }}>
            Token usage, TTFT, throughput (TPS), cache hit rate, and cost across agent runs.
          </div>
        </div>
        <button
          type="button"
          onClick={() => setRefreshTick((t) => t + 1)}
          disabled={loading}
          style={{ padding: "6px 12px" }}
        >
          {loading ? "Loading..." : "Refresh"}
        </button>
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          padding: 10,
          borderRadius: 8,
          background: "#f9fafb",
          border: "1px solid #e5e7eb",
        }}
      >
        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            onClick={() => setScope("project")}
            style={{ fontWeight: scope === "project" ? 700 : 400 }}
          >
            Project
          </button>
          <button
            type="button"
            disabled={channels.length === 0}
            onClick={() => setScope("channel")}
            style={{ fontWeight: scope === "channel" ? 700 : 400 }}
          >
            Channel
          </button>
          <button
            type="button"
            disabled={threads.length === 0}
            onClick={() => setScope("conversation")}
            style={{ fontWeight: scope === "conversation" ? 700 : 400 }}
          >
            Thread
          </button>
        </div>

        {scope === "channel" && channels.length > 0 && (
          <select
            aria-label="Metrics channel"
            value={selectedChannelId}
            onChange={(e) => setSelectedChannelId(e.target.value)}
          >
            {channels.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.type === "forum" ? `Forum: ${ch.name}` : `#${ch.name}`}
              </option>
            ))}
          </select>
        )}

        {scope === "conversation" && threads.length > 0 && (
          <select
            aria-label="Metrics thread"
            value={selectedThreadId}
            onChange={(e) => setSelectedThreadId(e.target.value)}
          >
            {threads.map((thr) => (
              <option key={thr.id} value={thr.id}>
                {thr.title}
              </option>
            ))}
          </select>
        )}

        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            onClick={() => setGroup("agent")}
            style={{ fontWeight: grouped ? 700 : 400 }}
          >
            By Agent
          </button>
          <button
            type="button"
            onClick={() => setGroup("")}
            style={{ fontWeight: !grouped ? 700 : 400 }}
          >
            All Runs
          </button>
        </div>

        <select
          aria-label="Metrics provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
        >
          <option value="">All providers</option>
          {providerOptions.map((item) => (
            <option key={item} value={item}>
              {providerLabel(item)}
            </option>
          ))}
        </select>

        <span style={{ marginLeft: "auto", fontSize: 12, color: "#6b7280" }}>
          {grouped ? `${rows.length} agents` : `${rows.length} runs`}
        </span>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: 10,
        }}
      >
        <StatCard
          label="Total Runs"
          value={formatInteger(overview.totalRuns)}
          testId="metrics-stat-total-runs"
        />
        <StatCard
          label="Total Tokens"
          value={formatInteger(overview.totalTokens)}
          testId="metrics-stat-total-tokens"
        />
        <StatCard
          label="Avg TTFT"
          value={formatMilliseconds(overview.avgTtftMs)}
          testId="metrics-stat-avg-ttft"
        />
        <StatCard
          label="Total Cost"
          value={formatCost(overview.totalCostUsd)}
          testId="metrics-stat-total-cost"
        />
      </div>

      {errorMessage ? (
        <div
          role="alert"
          style={{
            padding: 12,
            borderRadius: 8,
            background: "#fef2f2",
            color: "#b91c1c",
            fontSize: 13,
          }}
        >
          {errorMessage}
        </div>
      ) : loading && rows.length === 0 ? (
        <div style={{ padding: 24, textAlign: "center", color: "#6b7280", fontSize: 13 }}>
          Loading metrics...
        </div>
      ) : rows.length === 0 ? (
        <div
          data-testid="metrics-empty"
          style={{ padding: 24, textAlign: "center", color: "#6b7280", fontSize: 13 }}
        >
          No metrics recorded yet for this scope.
        </div>
      ) : (
        <MetricsTable rows={rows} grouped={grouped} />
      )}
    </div>
  );
}

function StatCard({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      style={{
        padding: 12,
        borderRadius: 8,
        border: "1px solid #e5e7eb",
        background: "#ffffff",
      }}
    >
      <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700 }}>{value}</div>
    </div>
  );
}
