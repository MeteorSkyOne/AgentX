import { Button, ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@agentx/web-core/ui";
import { ChevronLeft, ChevronRight, FolderOpen } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { FileTabsBar } from "./FileTabsBar.tsx";
import { useWorkspaceFilesController } from "./useWorkspaceFilesController.ts";
import { WorkspaceSidebarPane } from "./WorkspaceSidebarPane.tsx";

const LazyWorkspaceEditorPanel = lazy(() =>
  import("./WorkspaceEditorPanel.tsx").then((m) => ({ default: m.WorkspaceEditorPanel })),
);
const LazyWorkspaceDiffView = lazy(() =>
  import("./WorkspaceDiffView.tsx").then((m) => ({ default: m.WorkspaceDiffView })),
);

export interface WorkspaceFilesViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  workspaceId?: string;
  workspacePath?: string;
  initialPath?: string;
  compact?: boolean;
  onClose?: () => void;
}

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(max-width: 767px)").matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 767px)");
    const onChange = (e: MediaQueryListEvent) => setCompact(e.matches);
    setCompact(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return compact;
}

export function WorkspaceFilesView({
  token,
  projectId,
  workspaceId,
  workspacePath,
  initialPath,
  compact = false,
  onClose,
}: WorkspaceFilesViewProps) {
  const c = useWorkspaceFilesController(
    token,
    projectId,
    workspaceId ? { workspaceId, workspacePath, initialPath } : undefined,
  );
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const isCompact = useIsCompactViewport() || compact;
  const [mobilePane, setMobilePane] = useState<"tree" | "editor">(() =>
    isCompact && initialPath ? "editor" : "tree",
  );
  const revealSeq = c.activeTab?.revealSeq ?? 0;
  const lastOpenedRef = useRef<{ path: string | null; revealSeq: number }>({
    path: null,
    revealSeq: 0,
  });

  useEffect(() => {
    if (isCompact && initialPath) {
      setMobilePane("editor");
    }
  }, [isCompact, initialPath]);

  useEffect(() => {
    if (!isCompact) return;
    const prev = lastOpenedRef.current;
    if (c.activeFilePath && (c.activeFilePath !== prev.path || revealSeq !== prev.revealSeq)) {
      setMobilePane("editor");
    }
    lastOpenedRef.current = { path: c.activeFilePath, revealSeq };
  }, [isCompact, c.activeFilePath, revealSeq]);

  useEffect(() => {
    if (isCompact && c.paneView === "changes" && c.gitDiff) {
      setMobilePane("editor");
    }
  }, [isCompact, c.paneView, c.gitDiff]);

  if (!projectId && !workspaceId) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        Select a project to browse workspace files.
      </div>
    );
  }

  const closeOverlayButton = onClose ? (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="h-8 w-8 shrink-0 bg-accent"
      title="Close project files"
      aria-label="Close files overlay"
      aria-pressed={true}
      onClick={onClose}
    >
      <FolderOpen className="h-4 w-4" />
    </Button>
  ) : null;

  const tabsBar = (
    <FileTabsBar
      tabs={c.tabs}
      activePath={c.activeFilePath}
      onSelectTab={c.setActiveFilePath}
      onPinTab={c.pinTab}
      onReorderTabs={c.reorderTabs}
      onCloseTab={c.closeTab}
      onCloseOtherTabs={c.closeOtherTabs}
      onCloseAllTabs={c.closeAllTabs}
    />
  );

  const rightPane = (
    <Suspense
      fallback={
        <div className="flex h-full min-h-0 items-center justify-center bg-background text-xs text-muted-foreground">
          {c.paneView === "changes" ? "Loading diff editor…" : "Loading editor…"}
        </div>
      }
    >
      {c.paneView === "changes" ? (
        <LazyWorkspaceDiffView
          diff={c.gitDiff}
          scope={c.gitScope}
          loading={c.diffLoading}
          error={c.diffError}
          toolbarEnd={closeOverlayButton}
          viewerClassName={treeCollapsed ? "md:mx-6" : undefined}
          showTreeButton={isCompact}
          onOpenTree={() => setMobilePane("tree")}
        />
      ) : (
        <LazyWorkspaceEditorPanel
          workspaceId={c.workspace?.id ?? ""}
          workspacePath={c.workspace?.path}
          activePath={c.activeFilePath}
          selectedFile={c.activeTab?.file ?? null}
          loadingFilePath={c.activeTab?.loading ? c.activeTab.path : null}
          fileError={c.activeTab?.error ?? null}
          treeLoading={c.treeLoading}
          draftContent={c.activeTab?.draftContent ?? ""}
          dirty={Boolean(c.activeTab?.dirty)}
          statusMessage={c.statusMessage}
          errorMessage={c.errorMessage}
          viewMode={c.activeTab?.viewMode ?? "edit"}
          activeViewState={c.activeTab?.viewState}
          revealLine={c.activeTab?.revealLine}
          revealColumn={c.activeTab?.revealColumn}
          revealSeq={c.activeTab?.revealSeq}
          tabsBar={tabsBar}
          toolbarEnd={closeOverlayButton}
          editorClassName={treeCollapsed ? "md:mx-6" : undefined}
          showTreeButton={isCompact}
          onOpenTree={() => setMobilePane("tree")}
          onOpenPath={(relPath, pos) => {
            if (!c.workspace) return;
            void c.openFile(c.workspace.id, relPath, {
              line: pos?.line,
              column: pos?.column,
              preview: false,
            });
          }}
          onViewModeChange={(mode) => {
            if (c.activeTab) c.setTabViewMode(c.activeTab.path, mode);
          }}
          onSaveViewState={c.saveTabViewState}
          onRefreshTree={() => c.workspace && void c.refreshTree(c.workspace.id)}
          onDraftChange={(next) => {
            if (c.activeTab) c.updateDraft(c.activeTab.path, next);
          }}
          onSave={() => void c.handleSave()}
          onDownload={(p) => void c.handleDownload(p)}
          onDeleteFile={(p) => c.deleteEntry(p, false)}
          fetchFileBlob={c.fetchFileBlob}
        />
      )}
    </Suspense>
  );

  if (isCompact) {
    return (
      <div
        data-testid="workspace-files-view"
        className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      >
        {mobilePane === "tree" ? (
          <WorkspaceSidebarPane
            controller={c}
            toolbarEnd={closeOverlayButton}
            onFileSelected={() => setMobilePane("editor")}
            onChangeSelected={() => setMobilePane("editor")}
          />
        ) : (
          rightPane
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="workspace-files-view"
      className="h-full min-h-0 min-w-0 overflow-hidden bg-background"
    >
      {treeCollapsed ? (
        <div className="relative h-full min-h-0 min-w-0">
          {rightPane}
          <div className="pointer-events-none absolute top-1/2 left-0 z-40 -translate-y-1/2">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="pointer-events-auto h-10 w-5 cursor-pointer rounded-l-none rounded-r-full border border-l-0 border-border bg-sidebar shadow-md hover:bg-accent"
              title="Show project file tree"
              aria-label="Show project file tree"
              aria-expanded={false}
              onClick={() => setTreeCollapsed(false)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      ) : (
        <ResizablePanelGroup direction="horizontal" className="h-full">
          <ResizablePanel defaultSize={24} minSize={18} maxSize={36}>
            <WorkspaceSidebarPane
              controller={c}
              toolbarEnd={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="h-8 w-8"
                  title="Hide project file tree"
                  aria-label="Hide project file tree"
                  aria-expanded={true}
                  onClick={() => setTreeCollapsed(true)}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
              }
            />
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel defaultSize={76} minSize={48}>
            {rightPane}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </div>
  );
}
