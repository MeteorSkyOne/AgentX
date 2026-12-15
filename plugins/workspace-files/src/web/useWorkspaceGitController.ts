import { useCallback, useEffect, useRef, useState } from "react";
import type {
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitScope,
  WorkspaceGitStatusResponse,
} from "../schema.ts";
import type { createWorkspaceFilesClient } from "./client.ts";

export function useWorkspaceGitController(
  client: ReturnType<typeof createWorkspaceFilesClient>,
  token: string | null | undefined,
  workspaceId: string | undefined,
) {
  const [gitScope, setGitScope] = useState<WorkspaceGitScope>("working_tree");
  const [branchTarget, setBranchTarget] = useState("");
  const [branchCompare, setBranchCompare] = useState("");
  const [selectedCommit, setSelectedCommit] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  const [gitHistory, setGitHistory] = useState<WorkspaceGitHistoryResponse | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffResponse | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const diffSeqRef = useRef(0);
  const diffAbortRef = useRef<AbortController | null>(null);

  const resetGitState = useCallback(() => {
    diffSeqRef.current += 1;
    diffAbortRef.current?.abort();
    diffAbortRef.current = null;
    setGitStatus(null);
    setGitHistory(null);
    setGitDiff(null);
    setDiffError(null);
  }, []);

  useEffect(() => {
    void workspaceId;
    return () => {
      diffSeqRef.current += 1;
      diffAbortRef.current?.abort();
      diffAbortRef.current = null;
    };
  }, [workspaceId]);

  const loadGitStatus = useCallback(
    async (
      wsId: string,
      nextScope = gitScope,
      nextTarget = branchTarget,
      nextCompare = branchCompare,
      nextCommit = selectedCommit,
    ) => {
      setGitLoading(true);
      try {
        const params = new URLSearchParams({ scope: nextScope });
        if (nextTarget) params.set("target", nextTarget);
        if (nextCompare) params.set("compare", nextCompare);
        if (nextCommit) params.set("commit", nextCommit);
        const res = await fetch(
          `/api/plugins/workspace-files/workspaces/${encodeURIComponent(wsId)}/git/status?${params.toString()}`,
          { headers: token ? { authorization: `Bearer ${token}` } : undefined },
        );
        if (res.ok) setGitStatus((await res.json()) as WorkspaceGitStatusResponse);
      } finally {
        setGitLoading(false);
      }
    },
    [token, gitScope, branchTarget, branchCompare, selectedCommit],
  );

  const loadGitHistory = useCallback(
    async (wsId: string, offset = 0, append = false, q = historyQuery) => {
      const res = await client.workspaces[":workspaceId"].git.history.$get({
        param: { workspaceId: wsId },
        query: { limit: "20", offset: String(offset), ...(q.trim() ? { q: q.trim() } : {}) },
      });
      if (!res.ok) return;
      const data = await res.json();
      setGitHistory((prev) =>
        append && prev ? { ...data, commits: [...prev.commits, ...data.commits] } : data,
      );
    },
    [client, historyQuery],
  );

  const loadGitDiff = useCallback(
    async (
      wsId: string,
      opts: {
        path: string;
        scope: WorkspaceGitScope;
        staged?: boolean;
        commit?: string;
        target?: string;
        compare?: string;
      },
    ) => {
      const seq = ++diffSeqRef.current;
      diffAbortRef.current?.abort();
      const abortController = new AbortController();
      diffAbortRef.current = abortController;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const res = await client.workspaces[":workspaceId"].git.diff.$get(
          {
            param: { workspaceId: wsId },
            query: {
              path: opts.path,
              scope: opts.scope,
              staged: opts.staged ? "true" : "false",
              ...(opts.commit ? { commit: opts.commit } : {}),
              ...(opts.target ? { target: opts.target } : {}),
              ...(opts.compare ? { compare: opts.compare } : {}),
            },
          },
          { init: { signal: abortController.signal } },
        );
        if (diffSeqRef.current !== seq || abortController.signal.aborted) return;
        if (!res.ok) {
          setDiffError(`Diff load failed (${res.status})`);
          return;
        }
        const data = await res.json();
        if (diffSeqRef.current !== seq || abortController.signal.aborted) return;
        setGitDiff(data);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        if (diffSeqRef.current === seq) {
          setDiffError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (diffSeqRef.current === seq) setDiffLoading(false);
      }
    },
    [client],
  );

  return {
    gitScope,
    setGitScope,
    branchTarget,
    setBranchTarget,
    branchCompare,
    setBranchCompare,
    selectedCommit,
    setSelectedCommit,
    historyQuery,
    setHistoryQuery,
    gitStatus,
    gitHistory,
    gitDiff,
    gitLoading,
    diffLoading,
    diffError,
    resetGitState,
    loadGitStatus,
    loadGitHistory,
    loadGitDiff,
  };
}
