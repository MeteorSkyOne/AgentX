import { useLayoutStore, type WorkspacePathTarget } from "@agentx/web-core";
import { cn, copyTextToClipboard } from "@agentx/web-core/ui";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { WorkspaceFileResponse } from "../schema.ts";
import {
  isImageFilePath,
  isMarkdownFilePath,
  isPdfFilePath,
  workspaceEditorCopyText,
} from "./fileTypes.ts";
import { useMonacoTestOverrides } from "./monacoContext.tsx";
import {
  buildWorkspaceFileModelUri,
  ensureMonacoConfigured,
  installMonacoCancellationGuard,
  isMonacoConfigured,
  monacoLanguageForPath,
  setMonacoApi,
} from "./monacoSetup.ts";
import type { MarkdownViewMode } from "./state.ts";
import { WorkspaceEditorHeader } from "./WorkspaceEditorHeader.tsx";
import {
  WorkspaceImagePreview,
  WorkspaceMarkdownPreview,
  WorkspacePdfPreview,
} from "./WorkspaceMediaPreview.tsx";

const EDITOR_OPTIONS: editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  fontSize: 13,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  wordWrap: "on",
};

export interface WorkspaceEditorPanelProps {
  workspaceId: string;
  workspacePath?: string;
  activePath: string | null;
  selectedFile: WorkspaceFileResponse | null;
  loadingFilePath: string | null;
  fileError?: string | null;
  treeLoading?: boolean;
  draftContent: string;
  dirty: boolean;
  statusMessage?: string | null;
  errorMessage?: string | null;
  viewMode: MarkdownViewMode;
  activeViewState?: unknown;
  revealLine?: number;
  revealColumn?: number;
  revealSeq?: number;
  tabsBar?: ReactNode;
  toolbarEnd?: ReactNode;
  editorClassName?: string;
  showTreeButton?: boolean;
  onOpenTree?: () => void;
  onOpenPath: (path: string, pos?: { line?: number; column?: number }) => void;
  onViewModeChange: (mode: MarkdownViewMode) => void;
  onSaveViewState?: (path: string, viewState: unknown) => void;
  onRefreshTree: () => void;
  onDraftChange: (next: string) => void;
  onSave: () => void;
  onDownload: (path: string) => void;
  onDeleteFile: (path: string) => Promise<void>;
  fetchFileBlob: (path: string) => Promise<Blob>;
}

function revealPosition(
  instance: editor.IStandaloneCodeEditor,
  line?: number,
  column?: number,
): void {
  if (!line || line < 1) return;
  const model = instance.getModel();
  if (!model) return;
  const lineNumber = Math.min(Math.max(1, line), model.getLineCount());
  const col = Math.min(Math.max(1, column ?? 1), model.getLineMaxColumn(lineNumber));
  const pos = { lineNumber, column: col };
  instance.setPosition(pos);
  instance.revealPositionInCenter(pos);
  instance.focus();
}

export function WorkspaceEditorPanel({
  workspaceId,
  workspacePath,
  activePath,
  selectedFile,
  loadingFilePath,
  fileError,
  treeLoading,
  draftContent,
  dirty,
  statusMessage,
  errorMessage,
  viewMode,
  activeViewState,
  revealLine,
  revealColumn,
  revealSeq = 0,
  tabsBar,
  toolbarEnd,
  editorClassName,
  showTreeButton,
  onOpenTree,
  onOpenPath,
  onViewModeChange,
  onSaveViewState,
  onRefreshTree,
  onDraftChange,
  onSave,
  onDownload,
  onDeleteFile,
  fetchFileBlob,
}: WorkspaceEditorPanelProps) {
  const theme = useLayoutStore((s) => s.theme);
  const testOverrides = useMonacoTestOverrides();
  const [monacoReady, setMonacoReady] = useState(
    () => Boolean(testOverrides?.Editor) || isMonacoConfigured(),
  );
  const [copyError, setCopyError] = useState<string | null>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const activePathRef = useRef(activePath ?? "");
  activePathRef.current = selectedFile?.path ?? activePath ?? "";
  const lastRevealSeqRef = useRef(0);

  useEffect(() => installMonacoCancellationGuard(), []);

  useEffect(() => {
    if (testOverrides?.Editor || monacoReady) return;
    let active = true;
    void ensureMonacoConfigured().then(() => {
      if (active) setMonacoReady(true);
    });
    return () => {
      active = false;
    };
  }, [testOverrides?.Editor, monacoReady]);

  const currentFilePath = selectedFile?.path ?? activePath ?? "";
  const isImage = currentFilePath ? isImageFilePath(currentFilePath) : false;
  const isPdf = currentFilePath ? isPdfFilePath(currentFilePath) : false;
  const isMarkdown = currentFilePath ? isMarkdownFilePath(currentFilePath) : false;
  const effectiveViewMode: MarkdownViewMode = isMarkdown ? viewMode : "edit";

  const modelPath = useMemo(
    () => (selectedFile ? buildWorkspaceFileModelUri(workspaceId, selectedFile.path) : ""),
    [workspaceId, selectedFile],
  );

  const prevModelPathRef = useRef(modelPath);
  const prevActivePathRef = useRef(activePath);
  const pendingRestoreRef = useRef<unknown>(null);

  useLayoutEffect(() => {
    if (prevModelPathRef.current !== modelPath) {
      const instance = editorRef.current;
      const prevPath = prevActivePathRef.current;
      if (instance && prevPath && typeof instance.saveViewState === "function") {
        onSaveViewState?.(prevPath, instance.saveViewState());
      }
      pendingRestoreRef.current = activeViewState ?? null;
      prevModelPathRef.current = modelPath;
      prevActivePathRef.current = activePath;
    }
  }, [modelPath, activePath, activeViewState, onSaveViewState]);

  useEffect(() => {
    const viewState = pendingRestoreRef.current;
    if (!viewState) return;
    pendingRestoreRef.current = null;
    const instance = editorRef.current;
    if (instance && typeof instance.restoreViewState === "function") {
      instance.restoreViewState(viewState as editor.ICodeEditorViewState);
    }
  });

  const handleMount = useCallback<OnMount>(
    (editorInstance, monacoInstance) => {
      editorRef.current = editorInstance;
      const maybeMonaco = monacoInstance as Partial<typeof import("monaco-editor")> | undefined;
      if (maybeMonaco?.Uri && maybeMonaco?.editor) {
        setMonacoApi(maybeMonaco as typeof import("monaco-editor"));
      }
      editorInstance.onDidDispose(() => {
        if (editorRef.current === editorInstance) {
          editorRef.current = null;
        }
      });
      if (monacoInstance?.KeyMod && monacoInstance?.KeyCode) {
        editorInstance.addCommand(
          monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS,
          () => {
            saveRef.current();
          },
        );
      }
      if (typeof editorInstance.addAction === "function") {
        for (const includeContent of [false, true]) {
          editorInstance.addAction({
            id: includeContent ? "agentx.copyWithLineNumbers" : "agentx.copyLineNumbers",
            label: includeContent
              ? "Copy with Path and Line Numbers"
              : "Copy Path and Line Numbers",
            contextMenuGroupId: "9_cutcopypaste",
            contextMenuOrder: includeContent ? 4 : 3,
            run: async (instance) => {
              setCopyError(null);
              const text = workspaceEditorCopyText(instance, includeContent, activePathRef.current);
              if (text === null) return;
              try {
                await copyTextToClipboard(text);
              } catch {
                setCopyError("Copy failed. Please try again.");
              } finally {
                instance.focus();
              }
            },
          });
        }
      }
      if (revealLine && revealSeq !== lastRevealSeqRef.current) {
        revealPosition(editorInstance, revealLine, revealColumn);
        lastRevealSeqRef.current = revealSeq;
      }
    },
    [revealLine, revealColumn, revealSeq],
  );

  useEffect(() => {
    if (!revealLine || revealSeq === lastRevealSeqRef.current) return;
    if (!editorRef.current) return;
    revealPosition(editorRef.current, revealLine, revealColumn);
    lastRevealSeqRef.current = revealSeq;
  }, [revealLine, revealColumn, revealSeq]);

  const handleOpenPreviewTarget = useCallback(
    (target: WorkspacePathTarget) => {
      onOpenPath(target.path, { line: target.lineNumber, column: target.column });
    },
    [onOpenPath],
  );

  const language = useMemo(
    () => (selectedFile ? monacoLanguageForPath(selectedFile.path) : "plaintext"),
    [selectedFile],
  );
  const editorTheme = theme === "dark" ? "vs-dark" : "light";
  const EditorImpl = testOverrides?.Editor ?? Editor;

  const monacoElement = !monacoReady ? (
    <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
      Loading editor…
    </div>
  ) : (
    <EditorImpl
      height="100%"
      width="100%"
      language={language}
      path={modelPath}
      value={draftContent}
      theme={editorTheme}
      options={EDITOR_OPTIONS}
      onChange={(val) => onDraftChange(val ?? "")}
      onMount={handleMount as never}
      loading={
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          Loading editor…
        </div>
      }
    />
  );

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      data-testid="project-file-editor-pane"
    >
      <WorkspaceEditorHeader
        workspacePath={workspacePath}
        activePath={activePath}
        selectedFile={selectedFile}
        loading={Boolean(loadingFilePath)}
        treeLoading={treeLoading}
        dirty={dirty}
        statusMessage={statusMessage}
        errorMessage={errorMessage}
        viewMode={effectiveViewMode}
        toolbarEnd={toolbarEnd}
        showTreeButton={showTreeButton}
        onOpenTree={onOpenTree}
        onOpenPath={(p) => onOpenPath(p)}
        onViewModeChange={onViewModeChange}
        onRefreshTree={onRefreshTree}
        onDownload={onDownload}
        onSave={onSave}
        onDeleteFile={onDeleteFile}
      />

      {tabsBar}

      <div
        className={cn("relative min-h-0 flex-1 overflow-hidden bg-background", editorClassName)}
        data-testid="workspace-file-editor"
      >
        {copyError ? (
          <div
            role="alert"
            className="absolute top-3 right-3 z-10 rounded border border-destructive/30 bg-background px-2 py-1 text-xs text-destructive shadow-sm"
          >
            {copyError}
          </div>
        ) : null}

        {selectedFile ? (
          isImage ? (
            <WorkspaceImagePreview filePath={selectedFile.path} fetchFileBlob={fetchFileBlob} />
          ) : isPdf ? (
            <WorkspacePdfPreview filePath={selectedFile.path} fetchFileBlob={fetchFileBlob} />
          ) : selectedFile.isBinary ? (
            <div data-testid="ws-file-readonly" className="p-4 text-xs text-muted-foreground">
              Binary file ({selectedFile.size} bytes)
            </div>
          ) : !selectedFile.editable ? (
            <div className="flex h-full min-h-0 flex-col gap-2 p-3">
              <div data-testid="ws-file-readonly" className="text-xs text-muted-foreground">
                {selectedFile.lineEnding === "mixed"
                  ? `Mixed line endings (CRLF/LF); file is read-only to preserve exact bytes (${selectedFile.size} bytes)`
                  : `Unsupported text encoding (not valid UTF-8); file is read-only (${selectedFile.size} bytes)`}
              </div>
              {selectedFile.lineEnding === "mixed" ? (
                <pre className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-xs">
                  {selectedFile.content}
                </pre>
              ) : null}
            </div>
          ) : effectiveViewMode === "preview" ? (
            <WorkspaceMarkdownPreview
              content={draftContent}
              workspaceId={workspaceId}
              workspacePath={workspacePath}
              relativeLinkBasePath={selectedFile.path}
              onOpenWorkspacePath={handleOpenPreviewTarget}
              onFetchWorkspaceFile={fetchFileBlob}
            />
          ) : effectiveViewMode === "split" ? (
            <div className="flex h-full min-h-0 min-w-0 flex-col md:flex-row">
              <div className="min-h-0 min-w-0 flex-1 border-b border-border md:border-r md:border-b-0">
                {monacoElement}
              </div>
              <WorkspaceMarkdownPreview
                content={draftContent}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                relativeLinkBasePath={selectedFile.path}
                onOpenWorkspacePath={handleOpenPreviewTarget}
                onFetchWorkspaceFile={fetchFileBlob}
                className="min-h-[12rem] flex-1 md:min-h-0"
              />
            </div>
          ) : (
            monacoElement
          )
        ) : loadingFilePath ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Loading {loadingFilePath}…
          </div>
        ) : fileError ? (
          <div
            role="alert"
            data-testid="ws-file-load-error"
            className="flex h-full items-center justify-center p-6 text-xs text-destructive"
          >
            {fileError}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Select a file to inspect or edit.
          </div>
        )}
      </div>
    </div>
  );
}
