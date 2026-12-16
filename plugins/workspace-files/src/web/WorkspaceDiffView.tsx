import { useLayoutStore } from "@agentx/web-core";
import { Badge, Button, cn } from "@agentx/web-core/ui";
import { DiffEditor, type DiffOnMount } from "@monaco-editor/react";
import { ChevronDown, ChevronUp, FileDiff, FolderOpen } from "lucide-react";
import type { editor } from "monaco-editor";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { WorkspaceGitDiffResponse, WorkspaceGitScope } from "../schema.ts";
import { useMonacoTestOverrides } from "./monacoContext.tsx";
import {
  ensureMonacoConfigured,
  installMonacoCancellationGuard,
  isMonacoConfigured,
  monacoLanguageForPath,
} from "./monacoSetup.ts";

export interface WorkspaceDiffViewProps {
  diff: WorkspaceGitDiffResponse | null;
  scope?: WorkspaceGitScope;
  loading?: boolean;
  error?: string | null;
  toolbarEnd?: ReactNode;
  viewerClassName?: string;
  showTreeButton?: boolean;
  onOpenTree?: () => void;
}

const DIFF_EDITOR_OPTIONS: editor.IDiffEditorConstructionOptions = {
  automaticLayout: true,
  fontSize: 13,
  readOnly: true,
  originalEditable: false,
  renderSideBySide: true,
  hideUnchangedRegions: {
    enabled: true,
    contextLineCount: 3,
    minimumLineCount: 8,
    revealLineCount: 20,
  },
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
};

interface DisposableModelLike {
  isDisposed?: () => boolean;
  dispose?: () => void;
}

function disposeModelsSafely(models: Array<DisposableModelLike | null | undefined>): void {
  for (const model of models) {
    if (!model || typeof model.dispose !== "function") continue;
    try {
      if (!model.isDisposed?.()) {
        model.dispose();
      }
    } catch {
      // Ignore already disposed Monaco TextModels
    }
  }
}

function gitScopeLabel(scope?: WorkspaceGitScope): string {
  if (scope === "branch") return "Branch";
  if (scope === "commit") return "Commit";
  return "Working tree";
}

export function WorkspaceDiffView({
  diff,
  scope,
  loading,
  error,
  toolbarEnd,
  viewerClassName,
  showTreeButton,
  onOpenTree,
}: WorkspaceDiffViewProps) {
  const theme = useLayoutStore((s) => s.theme);
  const testOverrides = useMonacoTestOverrides();
  const modelNamespace = useId();
  const [monacoReady, setMonacoReady] = useState(
    () => Boolean(testOverrides?.DiffEditor) || isMonacoConfigured(),
  );
  const [rawMode, setRawMode] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const diffEditorRef = useRef<editor.IStandaloneDiffEditor | null>(null);

  useEffect(() => installMonacoCancellationGuard(), []);

  useEffect(() => {
    if (testOverrides?.DiffEditor || monacoReady) return;
    let active = true;
    void ensureMonacoConfigured().then(() => {
      if (active) setMonacoReady(true);
    });
    return () => {
      active = false;
    };
  }, [testOverrides?.DiffEditor, monacoReady]);

  const handleMount = useCallback<DiffOnMount>((instance) => {
    diffEditorRef.current = instance;
    const maybeModelGetter = (
      instance as unknown as {
        getModel?: () => { original?: DisposableModelLike; modified?: DisposableModelLike } | null;
      }
    ).getModel;
    let trackedModels = maybeModelGetter?.call(instance) ?? null;

    const update = () => {
      trackedModels = maybeModelGetter?.call(instance) ?? trackedModels;
      setHasChanges((instance.getLineChanges()?.length ?? 0) > 0);
    };
    update();
    const diffSub = instance.onDidUpdateDiff(update);
    const dispSub = instance.onDidDispose(() => {
      diffSub.dispose();
      dispSub.dispose();
      if (diffEditorRef.current === instance) {
        diffEditorRef.current = null;
      }
      const latestModels = maybeModelGetter?.call(instance) ?? trackedModels;
      const modelsToDispose = [latestModels?.original, latestModels?.modified];
      queueMicrotask(() => disposeModelsSafely(modelsToDispose));
    });
  }, []);

  const language = useMemo(
    () => (diff?.path ? monacoLanguageForPath(diff.path) : "plaintext"),
    [diff?.path],
  );
  const editorTheme = theme === "dark" ? "vs-dark" : "light";
  const DiffEditorImpl = testOverrides?.DiffEditor ?? DiffEditor;

  const diffKey = diff
    ? `${diff.scope}:${diff.commit}:${diff.target ?? ""}:${diff.compare ?? ""}:${diff.path}`
    : "";

  const subtitle = `${gitScopeLabel(diff?.scope ?? scope)}${
    diff?.target || diff?.base
      ? ` - ${diff.target || diff.base} vs ${diff.compare || diff.branch || "HEAD"}`
      : diff?.branch
        ? ` - ${diff.branch}`
        : ""
  }`;

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      data-testid="project-git-diff-pane"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-3 text-xs text-muted-foreground">
        {showTreeButton && onOpenTree ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 md:hidden"
            onClick={onOpenTree}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Changes
          </Button>
        ) : null}
        <FileDiff className="h-3.5 w-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-sm font-semibold text-foreground">
              {diff
                ? diff.oldPath
                  ? `${diff.oldPath} → ${diff.path}`
                  : diff.path || "Git diff"
                : "Git diff"}
            </h1>
            {diff ? (
              <Badge variant="outline" className="shrink-0 text-[10px]">
                {diff.status}
              </Badge>
            ) : null}
          </div>
          <p className="truncate">{subtitle}</p>
        </div>
        {diff ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <div className="flex overflow-hidden rounded-md border border-border bg-background shadow-sm">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="rounded-none"
                title="Previous change"
                aria-label="Previous change"
                disabled={!hasChanges || diff.isBinary || rawMode}
                onClick={() => diffEditorRef.current?.goToDiff("previous")}
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="rounded-none border-l border-border"
                title="Next change"
                aria-label="Next change"
                disabled={!hasChanges || diff.isBinary || rawMode}
                onClick={() => diffEditorRef.current?.goToDiff("next")}
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setRawMode((v) => !v)}>
              {rawMode ? "Side-by-side" : "Raw patch"}
            </Button>
          </div>
        ) : null}
        {toolbarEnd}
      </div>

      <div className={cn("relative min-h-0 flex-1 overflow-hidden", viewerClassName)}>
        {loading ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Loading diff…
          </div>
        ) : error ? (
          <div
            role="alert"
            className="flex h-full items-center justify-center p-4 text-xs text-destructive"
          >
            {error}
          </div>
        ) : !diff ? (
          <div className="flex h-full items-center justify-center p-6" role="status">
            <div className="max-w-md rounded-md border border-border bg-background p-4 text-center shadow-sm">
              <FileDiff className="mx-auto mb-3 h-8 w-8 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">No change selected</h2>
              <p className="mt-2 text-xs text-muted-foreground">
                Select a changed file to preview its diff.
              </p>
            </div>
          </div>
        ) : (
          <div
            data-testid="workspace-git-diff-viewer"
            className="h-full min-h-0 w-full overflow-hidden"
          >
            {diff.isBinary ? (
              <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
                Binary file changed — diff preview unavailable.
              </div>
            ) : rawMode || !diff.path ? (
              <pre className="h-full overflow-auto p-3 font-mono text-xs">
                {diff.diff || "No textual changes."}
              </pre>
            ) : !monacoReady ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Loading diff editor…
              </div>
            ) : (
              <DiffEditorImpl
                key={diffKey}
                height="100%"
                width="100%"
                language={language}
                original={diff.original}
                modified={diff.modified}
                originalModelPath={`agentx://diff/${encodeURIComponent(modelNamespace)}/${encodeURIComponent(diffKey)}/orig/${diff.oldPath ?? diff.path}`}
                modifiedModelPath={`agentx://diff/${encodeURIComponent(modelNamespace)}/${encodeURIComponent(diffKey)}/mod/${diff.path}`}
                keepCurrentOriginalModel
                keepCurrentModifiedModel
                theme={editorTheme}
                options={DIFF_EDITOR_OPTIONS}
                onMount={handleMount as never}
                loading={
                  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                    Loading diff editor…
                  </div>
                }
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
