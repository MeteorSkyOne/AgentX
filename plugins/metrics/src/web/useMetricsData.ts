import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentRunMetric,
  MetricsGroup,
  MetricsOverview,
  MetricsProjectScopesResponse,
  MetricsScopeKind,
} from "../schema.ts";
import { createMetricsClient } from "./client.ts";
import { computeOverviewStats } from "./format.ts";

const API_BASE = "/api/plugins/metrics";
const BUILTIN_PROVIDERS = ["claude", "codex", "pi", "agy", "fake"] as const;

interface OwnedMetricsState {
  ownerKey: string;
  rows: AgentRunMetric[];
  overview: MetricsOverview | null;
}

export function useMetricsData(token?: string | null, projectId?: string | null) {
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
    if (
      (scope === "channel" && !selectedChannelId) ||
      (scope === "conversation" && !selectedThreadId)
    ) {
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

  return {
    scope,
    setScope,
    group,
    setGroup,
    grouped,
    provider,
    setProvider,
    providerOptions,
    selectedChannelId,
    setSelectedChannelId,
    selectedThreadId,
    setSelectedThreadId,
    channels: scopes?.channels ?? [],
    threads: scopes?.threads ?? [],
    rows,
    overview,
    loading,
    errorMessage,
    refresh: () => setRefreshTick((t) => t + 1),
  };
}
