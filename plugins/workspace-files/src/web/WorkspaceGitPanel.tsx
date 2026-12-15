import { Button, cn, Input, Select } from "@agentx/web-core/ui";
import { GitBranch, History, RefreshCw } from "lucide-react";
import type {
  WorkspaceGitHistoryResponse,
  WorkspaceGitScope,
  WorkspaceGitStatusResponse,
} from "../schema.ts";

export interface WorkspaceGitPanelProps {
  status: WorkspaceGitStatusResponse | null;
  history: WorkspaceGitHistoryResponse | null;
  scope: WorkspaceGitScope;
  branchTarget: string;
  branchCompare: string;
  selectedCommit: string;
  selectedDiffPath: string | null;
  historyQuery: string;
  loading?: boolean;
  onScopeChange: (scope: WorkspaceGitScope) => void;
  onBranchTargetChange: (target: string) => void;
  onBranchCompareChange: (compare: string) => void;
  onSelectCommit: (hash: string) => void;
  onHistoryQueryChange: (q: string) => void;
  onLoadMoreHistory: () => void;
  onRefresh: () => void;
  onSelectChange: (opts: {
    path: string;
    scope: WorkspaceGitScope;
    staged?: boolean;
    commit?: string;
    target?: string;
    compare?: string;
  }) => void;
}

function gitStatusTone(code: string): string {
  const c = code.trim().toUpperCase();
  if (c.includes("A") || c === "U" || c === "??") {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  }
  if (c.includes("D")) {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (c.includes("R")) {
    return "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-400";
  }
  return "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400";
}

export function WorkspaceGitPanel({
  status,
  history,
  scope,
  branchTarget,
  branchCompare,
  selectedCommit,
  selectedDiffPath,
  historyQuery,
  loading,
  onScopeChange,
  onBranchTargetChange,
  onBranchCompareChange,
  onSelectCommit,
  onHistoryQueryChange,
  onLoadMoreHistory,
  onRefresh,
  onSelectChange,
}: WorkspaceGitPanelProps) {
  if (status && !status.isGitRepo) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-md border border-border bg-background/50 p-3 text-xs text-muted-foreground">
        This workspace is not a Git repository.
      </div>
    );
  }

  const branches = status?.branches ?? (status?.branch ? [status.branch] : []);
  const effectiveTarget = branchTarget || branches[0] || "";
  const effectiveCompare = branchCompare || status?.branch || branches[0] || "";

  const workingItems: Array<{ path: string; code: string; staged: boolean }> = status
    ? [
        ...status.staged.map((f) => ({ path: f.path, code: f.status || "M", staged: true })),
        ...status.unstaged.map((f) => ({ path: f.path, code: f.status || "M", staged: false })),
        ...status.untracked.map((p) => ({ path: p, code: "U", staged: false })),
      ]
    : [];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-md border border-border bg-background/50">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-2">
        <div className="flex items-center gap-1.5">
          <Select
            aria-label="Git diff scope"
            value={scope}
            onChange={(e) => onScopeChange(e.target.value as WorkspaceGitScope)}
            className="min-w-0 flex-1"
            selectClassName="h-8 text-xs"
          >
            <option value="working_tree">Working tree</option>
            <option value="branch">Branch</option>
            <option value="commit">Commit</option>
          </Select>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title="Refresh changes"
            aria-label="Refresh git status"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>

        {scope === "branch" ? (
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
            <Select
              aria-label="Base branch"
              value={effectiveTarget}
              onChange={(e) => onBranchTargetChange(e.target.value)}
              className="min-w-0"
              selectClassName="h-8 text-xs"
            >
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </Select>
            <span className="shrink-0 text-[11px] text-muted-foreground">vs</span>
            <Select
              aria-label="Compare branch"
              value={effectiveCompare}
              onChange={(e) => onBranchCompareChange(e.target.value)}
              className="min-w-0"
              selectClassName="h-8 text-xs"
            >
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </div>

      {status ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5 text-[11px] text-muted-foreground">
          <GitBranch className="h-3 w-3 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-medium">
            {status.branch || "(detached)"}
          </span>
          <span className="shrink-0">
            +{status.ahead} / -{status.behind}
          </span>
        </div>
      ) : null}

      {scope === "commit" ? (
        <div className="flex min-h-0 flex-1 flex-col border-b border-border">
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-border p-2">
            <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1">
                <History className="h-3 w-3" />
                Commits
              </span>
              {history?.hasMore ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
                  onClick={onLoadMoreHistory}
                >
                  More
                </Button>
              ) : null}
            </div>
            <Input
              value={historyQuery}
              onChange={(e) => onHistoryQueryChange(e.target.value)}
              placeholder="Search commits"
              aria-label="Filter commits"
              className="h-8 text-xs"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {(history?.commits ?? []).map((c) => (
              <button
                key={c.hash}
                type="button"
                data-testid={`git-commit-${c.shortHash}`}
                onClick={() => onSelectCommit(c.hash)}
                className={cn(
                  "flex min-h-10 w-full items-start gap-2 rounded px-1.5 py-1.5 text-left text-xs transition-colors",
                  selectedCommit === c.hash
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <span className="mt-0.5 shrink-0 font-mono text-[10px] text-muted-foreground">
                  {c.shortHash}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground">{c.subject}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {c.author}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div
        className={cn("min-h-0 overflow-y-auto p-2", scope === "commit" ? "flex-[1.2]" : "flex-1")}
      >
        {scope === "working_tree" ? (
          workingItems.length === 0 ? (
            <p className="px-1 py-1 text-xs text-muted-foreground">No changes.</p>
          ) : (
            <ul className="grid gap-0.5" aria-label="Git changes">
              {workingItems.map((item) => (
                <li key={`${item.staged ? "S" : "U"}:${item.path}`}>
                  <button
                    type="button"
                    data-testid={`git-change-${item.path}`}
                    onClick={() =>
                      onSelectChange({
                        path: item.path,
                        scope: "working_tree",
                        staged: item.staged,
                      })
                    }
                    className={cn(
                      "flex min-h-8 w-full items-center gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors",
                      selectedDiffPath === item.path
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "flex h-5 min-w-5 shrink-0 items-center justify-center rounded border px-1 text-[10px] font-semibold uppercase",
                        gitStatusTone(item.code),
                      )}
                    >
                      {item.staged ? `S:${item.code}` : item.code}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{item.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : (status?.changes ?? []).length === 0 ? (
          <p className="px-1 py-1 text-xs text-muted-foreground">
            {scope === "commit" && !selectedCommit
              ? "Select a commit to view changed files."
              : "No changes."}
          </p>
        ) : (
          <ul className="grid gap-0.5" aria-label="Git changes">
            {(status?.changes ?? []).map((ch) => (
              <li key={`${ch.status}:${ch.path}`}>
                <button
                  type="button"
                  data-testid={`git-change-${ch.path}`}
                  onClick={() =>
                    onSelectChange({
                      path: ch.path,
                      scope,
                      commit: scope === "commit" ? selectedCommit : undefined,
                      target: scope === "branch" ? effectiveTarget : undefined,
                      compare: scope === "branch" ? effectiveCompare : undefined,
                    })
                  }
                  className={cn(
                    "flex min-h-8 w-full items-center gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors",
                    selectedDiffPath === ch.path
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-5 min-w-5 shrink-0 items-center justify-center rounded border px-1 text-[10px] font-semibold uppercase",
                      gitStatusTone(ch.status),
                    )}
                  >
                    {ch.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{ch.path}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
