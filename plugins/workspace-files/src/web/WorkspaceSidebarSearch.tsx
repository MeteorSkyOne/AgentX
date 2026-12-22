import { Button, cn, Input } from "@agentx/web-core/ui";
import {
  CaseSensitive,
  FileSearch,
  FileText,
  RefreshCw,
  Regex,
  Search,
  TextSearch,
  WholeWord,
  X,
} from "lucide-react";
import type { WorkspaceFilesController } from "./useWorkspaceFilesController.ts";

export function WorkspaceSearchControls({
  controller: c,
}: {
  controller: WorkspaceFilesController;
}) {
  const trimmedSearch = c.searchQuery.trim();

  return (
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
  );
}

export function WorkspaceSearchResultsList({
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
