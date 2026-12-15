import { Button, cn, Input } from "@agentx/web-core/ui";
import {
  CaseSensitive,
  Eye,
  EyeOff,
  FileSearch,
  FileText,
  FolderOpen,
  GitCompare,
  RefreshCw,
  Regex,
  Search,
  TextSearch,
  WholeWord,
  X,
} from "lucide-react";
import { type ReactNode, useEffect } from "react";
import type { WorkspaceFilesController } from "./useWorkspaceFilesController.ts";
import { WorkspaceGitPanel } from "./WorkspaceGitPanel.tsx";
import { WorkspaceTreePanel } from "./WorkspaceTreePanel.tsx";

const SEARCH_DEBOUNCE_MS = 400;

export interface WorkspaceSidebarPaneProps {
  controller: WorkspaceFilesController;
  title?: string;
  className?: string;
  toolbarEnd?: ReactNode;
  onFileSelected?: () => void;
  onChangeSelected?: () => void;
}

export function WorkspaceSidebarPane({
  controller: c,
  title = "Project files",
  className,
  toolbarEnd,
  onFileSelected,
  onChangeSelected,
}: WorkspaceSidebarPaneProps) {
  const canUseWorkspace = Boolean(c.workspace);
  const trimmedSearch = c.searchQuery.trim();
  const { runSearch } = c;

  useEffect(() => {
    if (!canUseWorkspace) return;
    if (!trimmedSearch) {
      void runSearch("");
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(trimmedSearch);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [canUseWorkspace, trimmedSearch, runSearch]);

  return (
    <div
      className={cn("flex h-full min-h-0 min-w-0 flex-col bg-sidebar", className)}
      data-testid="project-file-tree-pane"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold">{title}</h2>
          <p className="truncate text-xs text-muted-foreground">
            {c.workspace?.path || c.workspace?.name || "Loading workspace…"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={cn("h-8 w-8 shrink-0", c.includeHidden && "bg-accent")}
            disabled={!canUseWorkspace}
            title={c.includeHidden ? "Hide hidden files" : "Show hidden files"}
            aria-label={c.includeHidden ? "Hide hidden files" : "Show hidden files"}
            aria-pressed={c.includeHidden}
            onClick={() => {
              if (!c.workspace) return;
              const next = !c.includeHidden;
              c.setIncludeHidden(next);
              void c.refreshTree(c.workspace.id, next);
            }}
          >
            {c.includeHidden ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0"
            disabled={c.treeLoading || !canUseWorkspace}
            title="Refresh tree"
            aria-label="Refresh tree"
            onClick={() => c.workspace && void c.refreshTree(c.workspace.id)}
          >
            <RefreshCw className={cn("h-4 w-4", c.treeLoading && "animate-spin")} />
          </Button>
          {toolbarEnd}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
        <fieldset
          className="grid grid-cols-2 rounded-md border border-border bg-background p-0.5"
          aria-label="Project files view"
        >
          <Button
            type="button"
            size="sm"
            variant={c.paneView === "files" ? "secondary" : "ghost"}
            className="h-7 justify-center gap-1.5 px-2 text-xs"
            aria-label="Files"
            aria-pressed={c.paneView === "files"}
            onClick={() => c.setPaneView("files")}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Files
          </Button>
          <Button
            type="button"
            size="sm"
            variant={c.paneView === "changes" ? "secondary" : "ghost"}
            className="h-7 justify-center gap-1.5 px-2 text-xs"
            aria-label="Changes"
            aria-pressed={c.paneView === "changes"}
            onClick={() => {
              c.setPaneView("changes");
              if (c.workspace) {
                void c.loadGitStatus(c.workspace.id);
                void c.loadGitHistory(c.workspace.id, 0, false);
              }
            }}
          >
            <GitCompare className="h-3.5 w-3.5" />
            Changes
          </Button>
        </fieldset>

        {c.paneView === "files" ? (
          <div className="flex shrink-0 flex-col gap-2 rounded-md border border-border bg-background/50 p-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={c.searchQuery}
                  onChange={(e) => c.setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void c.runSearch();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      c.clearSearch();
                    }
                  }}
                  placeholder={c.searchMode === "content" ? "Search content" : "Search files"}
                  aria-label="Search workspace"
                  className="h-8 pr-8 pl-7 text-xs"
                />
                {c.searchQuery ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="absolute top-1/2 right-0.5 h-7 w-7 -translate-y-1/2"
                    title="Clear search"
                    aria-label="Clear search"
                    onClick={c.clearSearch}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                ) : null}
              </div>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                title="Run search"
                aria-label="Run search"
                disabled={!trimmedSearch || c.searchLoading}
                onClick={() => void c.runSearch()}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", c.searchLoading && "animate-spin")} />
              </Button>
            </div>

            <div className="flex min-w-0 items-center justify-between gap-2">
              <fieldset
                className="grid grid-cols-2 rounded-md border border-border bg-background p-0.5"
                aria-label="Search mode"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={c.searchMode === "files" ? "secondary" : "ghost"}
                  className="h-7 justify-center gap-1.5 px-2 text-xs"
                  aria-label="Search filenames"
                  aria-pressed={c.searchMode === "files"}
                  onClick={() => c.setSearchMode("files")}
                >
                  <FileSearch className="h-3.5 w-3.5" />
                  Files
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={c.searchMode === "content" ? "secondary" : "ghost"}
                  className="h-7 justify-center gap-1.5 px-2 text-xs"
                  aria-label="Search file content"
                  aria-pressed={c.searchMode === "content"}
                  onClick={() => c.setSearchMode("content")}
                >
                  <TextSearch className="h-3.5 w-3.5" />
                  Text
                </Button>
              </fieldset>
              <fieldset className="flex shrink-0 items-center gap-1" aria-label="Search options">
                <Button
                  type="button"
                  size="icon-sm"
                  variant={c.caseSensitive ? "secondary" : "ghost"}
                  className="h-7 w-7"
                  title="Match case"
                  aria-label="Match case"
                  aria-pressed={c.caseSensitive}
                  onClick={() => c.setCaseSensitive((v) => !v)}
                >
                  <CaseSensitive className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant={c.wholeWord ? "secondary" : "ghost"}
                  className="h-7 w-7"
                  title="Match whole word"
                  aria-label="Match whole word"
                  aria-pressed={c.wholeWord}
                  onClick={() => c.setWholeWord((v) => !v)}
                >
                  <WholeWord className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant={c.regex ? "secondary" : "ghost"}
                  className="h-7 w-7"
                  title="Use regular expression"
                  aria-label="Use regular expression"
                  aria-pressed={c.regex}
                  onClick={() => c.setRegex((v) => !v)}
                >
                  <Regex className="h-3.5 w-3.5" />
                </Button>
              </fieldset>
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1">
          {c.paneView === "changes" ? (
            <WorkspaceGitPanel
              status={c.gitStatus}
              history={c.gitHistory}
              scope={c.gitScope}
              branchTarget={c.branchTarget}
              branchCompare={c.branchCompare}
              selectedCommit={c.selectedCommit}
              selectedDiffPath={c.gitDiff?.path ?? null}
              historyQuery={c.historyQuery}
              loading={c.gitLoading}
              onScopeChange={(next) => {
                if (!c.workspace) return;
                c.setGitScope(next);
                void c.loadGitStatus(
                  c.workspace.id,
                  next,
                  c.branchTarget,
                  c.branchCompare,
                  c.selectedCommit,
                );
                if (next === "commit") void c.loadGitHistory(c.workspace.id, 0, false);
              }}
              onBranchTargetChange={(t) => {
                if (!c.workspace) return;
                c.setBranchTarget(t);
                void c.loadGitStatus(
                  c.workspace.id,
                  "branch",
                  t,
                  c.branchCompare,
                  c.selectedCommit,
                );
              }}
              onBranchCompareChange={(cmp) => {
                if (!c.workspace) return;
                c.setBranchCompare(cmp);
                void c.loadGitStatus(
                  c.workspace.id,
                  "branch",
                  c.branchTarget,
                  cmp,
                  c.selectedCommit,
                );
              }}
              onSelectCommit={(hash) => {
                if (!c.workspace) return;
                c.setSelectedCommit(hash);
                void c.loadGitStatus(
                  c.workspace.id,
                  "commit",
                  c.branchTarget,
                  c.branchCompare,
                  hash,
                );
              }}
              onHistoryQueryChange={(q) => {
                if (!c.workspace) return;
                c.setHistoryQuery(q);
                void c.loadGitHistory(c.workspace.id, 0, false, q);
              }}
              onLoadMoreHistory={() => {
                if (!c.workspace) return;
                void c.loadGitHistory(c.workspace.id, c.gitHistory?.commits.length ?? 0, true);
              }}
              onRefresh={() => {
                if (!c.workspace) return;
                void c.loadGitStatus(c.workspace.id);
                if (c.gitScope === "commit") void c.loadGitHistory(c.workspace.id, 0, false);
              }}
              onSelectChange={(opts) => {
                if (!c.workspace) return;
                void c.loadGitDiff(c.workspace.id, opts);
                onChangeSelected?.();
              }}
            />
          ) : trimmedSearch ? (
            <InlineSearchResults controller={c} onFileSelected={onFileSelected} />
          ) : (
            <WorkspaceTreePanel
              rootEntries={c.rootEntries}
              childrenByDir={c.childrenByDir}
              loadingDirs={c.loadingDirs}
              openDirs={c.openDirs}
              selectedPath={c.activeFilePath}
              loading={c.treeLoading}
              onToggleDir={(dirPath) => c.toggleDir(c.workspace?.id, dirPath)}
              onSelectFile={(relPath, opts) => {
                if (!c.workspace) return;
                void c.openFile(c.workspace.id, relPath, opts);
                onFileSelected?.();
              }}
              onCreateEntry={c.createEntry}
              onMoveEntry={c.moveEntry}
              onDeleteEntry={c.deleteEntry}
              onDownloadEntry={(entry) => void c.handleDownload(entry.path)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function InlineSearchResults({
  controller: c,
  onFileSelected,
}: {
  controller: WorkspaceFilesController;
  onFileSelected?: () => void;
}) {
  const results = c.searchResult?.results ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-md border border-border bg-background/50">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2 text-[11px] text-muted-foreground">
        <Search className="h-3 w-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {c.searchLoading
            ? "Searching..."
            : c.searchError
              ? "Search failed"
              : `${results.length} result${results.length === 1 ? "" : "s"}${c.searchResult?.truncated ? " (limited)" : ""}`}
        </span>
      </div>
      <ul className="min-h-0 flex-1 overflow-auto p-2" aria-label="Search results">
        {c.searchError ? (
          <li className="px-1 py-1 text-xs text-destructive">{c.searchError}</li>
        ) : c.searchLoading && results.length === 0 ? (
          <li className="px-1 py-1 text-xs text-muted-foreground">Searching...</li>
        ) : results.length === 0 ? (
          <li className="px-1 py-1 text-xs text-muted-foreground">No results.</li>
        ) : (
          results.map((r) => {
            const isContent = c.searchMode === "content" && Boolean(r.line);
            const selected = c.activeFilePath === r.path;
            return (
              <li key={`${r.path}:${r.line ?? 0}:${r.column ?? 0}:${r.preview ?? ""}`}>
                <button
                  type="button"
                  className={cn(
                    "flex min-h-8 w-full items-start gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors",
                    selected
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  aria-label={isContent ? `${r.path} line ${r.line}` : r.path}
                  onClick={() => {
                    if (!c.workspace) return;
                    void c.openFile(c.workspace.id, r.path, {
                      line: r.line,
                      column: r.column,
                      preview: true,
                    });
                    onFileSelected?.();
                  }}
                >
                  {isContent ? (
                    <TextSearch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-400" />
                  ) : (
                    <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-400" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {r.path}
                      {isContent ? <span className="text-muted-foreground">:{r.line}</span> : null}
                    </span>
                    {isContent && r.preview ? (
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">
                        {r.preview}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
