import { Button, cn } from "@agentx/web-core/ui";
import { Eye, EyeOff, FolderOpen, GitCompare, RefreshCw, Upload } from "lucide-react";
import { type ChangeEvent, type ReactNode, useCallback, useEffect, useRef } from "react";
import { filesFromInputList } from "./uploadFiles.ts";
import type { WorkspaceFilesController } from "./useWorkspaceFilesController.ts";
import { WorkspaceGitPanel } from "./WorkspaceGitPanel.tsx";
import { WorkspaceSearchControls, WorkspaceSearchResultsList } from "./WorkspaceSidebarSearch.tsx";
import { WorkspaceTreePanel } from "./WorkspaceTreePanel.tsx";
import {
  WorkspaceUploadConflictDialog,
  WorkspaceUploadStatusBanner,
} from "./WorkspaceUploadWidgets.tsx";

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
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetDirRef = useRef("");

  const openUploadPicker = useCallback((targetDir = "") => {
    uploadTargetDirRef.current = targetDir;
    uploadInputRef.current?.click();
  }, []);

  const handleUploadInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const items = filesFromInputList(event.currentTarget.files);
      event.currentTarget.value = "";
      if (items.length > 0) {
        void c.uploadFiles(items, uploadTargetDirRef.current);
      }
    },
    [c.uploadFiles],
  );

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
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        data-testid="ws-upload-input"
        aria-label="Upload workspace files"
        className="sr-only"
        tabIndex={-1}
        onChange={handleUploadInputChange}
      />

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
            className="h-8 w-8 shrink-0"
            disabled={!canUseWorkspace || c.uploading}
            title="Upload files"
            aria-label="Upload files"
            onClick={() => openUploadPicker("")}
          >
            <Upload className="h-4 w-4" />
          </Button>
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

        {c.paneView === "files" ? <WorkspaceSearchControls controller={c} /> : null}

        <WorkspaceUploadStatusBanner
          uploading={c.uploading}
          uploadStatus={c.uploadStatus}
          uploadError={c.uploadError}
          onDismiss={c.dismissUploadMessage}
        />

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
              onLoadMoreHistory={() =>
                c.workspace &&
                void c.loadGitHistory(c.workspace.id, c.gitHistory?.commits.length ?? 0, true)
              }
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
            <WorkspaceSearchResultsList controller={c} onFileSelected={onFileSelected} />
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
              onUploadFiles={c.uploadFiles}
              onRequestUpload={openUploadPicker}
            />
          )}
        </div>
      </div>

      <WorkspaceUploadConflictDialog
        conflict={c.uploadConflict}
        uploading={c.uploading}
        onConfirm={() => void c.confirmReplaceUpload()}
        onCancel={c.cancelReplaceUpload}
      />
    </div>
  );
}
