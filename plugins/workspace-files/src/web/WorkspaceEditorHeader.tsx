import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from "@agentx/web-core/ui";
import {
  ChevronDown,
  ChevronUp,
  Code2,
  Columns2,
  Database,
  Download,
  Eye,
  FileText,
  FolderOpen,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { WorkspaceFileResponse } from "../schema.ts";
import { isBinaryPreviewFilePath, isMarkdownFilePath } from "./fileTypes.ts";
import type { MarkdownViewMode } from "./state.ts";

export interface WorkspaceEditorHeaderProps {
  workspacePath?: string;
  activePath: string | null;
  selectedFile: WorkspaceFileResponse | null;
  loading?: boolean;
  treeLoading?: boolean;
  dirty?: boolean;
  statusMessage?: string | null;
  errorMessage?: string | null;
  viewMode: MarkdownViewMode;
  toolbarEnd?: ReactNode;
  showTreeButton?: boolean;
  onOpenTree?: () => void;
  onOpenPath: (path: string) => void;
  onViewModeChange: (mode: MarkdownViewMode) => void;
  onRefreshTree: () => void;
  onDownload: (path: string) => void;
  onSave: () => void;
  onDeleteFile: (path: string) => Promise<void>;
}

export function WorkspaceEditorHeader({
  workspacePath,
  activePath,
  selectedFile,
  loading,
  treeLoading,
  dirty,
  statusMessage,
  errorMessage,
  viewMode,
  toolbarEnd,
  showTreeButton,
  onOpenTree,
  onOpenPath,
  onViewModeChange,
  onRefreshTree,
  onDownload,
  onSave,
  onDeleteFile,
}: WorkspaceEditorHeaderProps) {
  const resolvedPath = activePath ?? selectedFile?.path ?? "";
  const [headerCollapsed, setHeaderCollapsed] = useState(false);
  const [pathInput, setPathInput] = useState(resolvedPath);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setPathInput(resolvedPath);
  }, [resolvedPath]);

  const trimmedPath = pathInput.trim();
  const displayPath = selectedFile?.path ?? activePath ?? "";
  const isMarkdown = isMarkdownFilePath(displayPath || trimmedPath);
  const isBinaryPreview = isBinaryPreviewFilePath(displayPath || trimmedPath);
  const showSaveButton = !selectedFile || selectedFile.editable;

  return (
    <>
      {headerCollapsed ? (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
          {showTreeButton && onOpenTree ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="h-8 w-8 shrink-0 md:hidden"
              title="File tree"
              aria-label="File tree"
              onClick={onOpenTree}
            >
              <FolderOpen className="h-4 w-4" />
            </Button>
          ) : null}
          <span
            data-testid="ws-selected-file-path"
            className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
          >
            {displayPath || "Project file"}
          </span>
          {statusMessage ? (
            <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">
              {statusMessage}
            </span>
          ) : null}
          <div className="flex shrink-0 items-center gap-1">{toolbarEnd}</div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title="Show file path bar"
            aria-label="Show file path bar"
            aria-expanded={false}
            onClick={() => setHeaderCollapsed(false)}
          >
            <ChevronDown className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 flex-col gap-2 border-b border-border p-3">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <Database className="h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <h1 className="flex items-center gap-1.5 truncate text-sm font-semibold text-foreground">
                <span data-testid="ws-selected-file-path" className="truncate">
                  {displayPath || "Project file"}
                </span>
                {dirty ? <span className="text-xs text-primary">•</span> : null}
              </h1>
              <p className="truncate">{workspacePath || "No workspace"}</p>
            </div>
            {errorMessage ? (
              <span role="alert" className="shrink-0 text-xs text-destructive">
                {errorMessage}
              </span>
            ) : statusMessage ? (
              <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">
                {statusMessage}
              </span>
            ) : null}
            {toolbarEnd}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              title="Hide file path bar"
              aria-label="Hide file path bar"
              aria-expanded={true}
              onClick={() => setHeaderCollapsed(true)}
            >
              <ChevronUp className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {showTreeButton && onOpenTree ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="gap-1.5 md:hidden"
                onClick={onOpenTree}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                File tree
              </Button>
            ) : null}
            <Input
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && trimmedPath) {
                  e.preventDefault();
                  onOpenPath(trimmedPath);
                }
              }}
              aria-label="File path"
              placeholder="path/to/file"
              className="h-8 min-w-0 flex-[1_1_12rem] text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={loading || !trimmedPath}
              onClick={() => trimmedPath && onOpenPath(trimmedPath)}
            >
              <FileText className="h-3.5 w-3.5" />
              Open
            </Button>
            {isMarkdown ? (
              <fieldset
                className="flex shrink-0 items-center rounded-md border border-border bg-background p-0.5"
                aria-label="Markdown view"
              >
                {(
                  [
                    { mode: "edit", label: "Edit Markdown", Icon: Code2 },
                    { mode: "preview", label: "Preview Markdown", Icon: Eye },
                    { mode: "split", label: "Split Markdown view", Icon: Columns2 },
                  ] as const
                ).map(({ mode, label, Icon }) => (
                  <Button
                    key={mode}
                    type="button"
                    size="icon-sm"
                    variant={viewMode === mode ? "secondary" : "ghost"}
                    className="h-7 w-7"
                    title={label}
                    aria-label={label}
                    aria-pressed={viewMode === mode}
                    onClick={() => onViewModeChange(mode)}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </Button>
                ))}
              </fieldset>
            ) : null}
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={treeLoading}
              title="Refresh tree"
              aria-label="Refresh tree"
              onClick={onRefreshTree}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", treeLoading && "animate-spin")} />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={!trimmedPath}
              title="Download file"
              aria-label="Download file"
              onClick={() => trimmedPath && onDownload(trimmedPath)}
            >
              <Download className="h-3.5 w-3.5" />
            </Button>
            {showSaveButton ? (
              <Button
                type="button"
                size="sm"
                className="gap-1.5"
                disabled={!selectedFile?.editable || isBinaryPreview}
                onClick={onSave}
              >
                <Save className="h-3.5 w-3.5" />
                Save
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-sm"
              variant="destructive"
              disabled={deleting || !trimmedPath}
              title="Delete file"
              aria-label="Delete file"
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete file?</DialogTitle>
            <DialogDescription>
              {trimmedPath
                ? `${trimmedPath} will be removed from this workspace.`
                : "This file will be removed from this workspace."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => setDeleteDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting || !trimmedPath}
              onClick={async () => {
                if (!trimmedPath) return;
                setDeleting(true);
                try {
                  await onDeleteFile(trimmedPath);
                  setDeleteDialogOpen(false);
                } finally {
                  setDeleting(false);
                }
              }}
            >
              Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
