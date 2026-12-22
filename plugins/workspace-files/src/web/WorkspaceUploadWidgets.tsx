import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agentx/web-core/ui";
import { AlertCircle, CheckCircle2, RefreshCw, X } from "lucide-react";
import type { WorkspaceUploadConflict } from "./uploadFiles.ts";

export interface WorkspaceUploadStatusBannerProps {
  uploading: boolean;
  uploadStatus: string | null;
  uploadError: string | null;
  onDismiss: () => void;
}

export function WorkspaceUploadStatusBanner({
  uploading,
  uploadStatus,
  uploadError,
  onDismiss,
}: WorkspaceUploadStatusBannerProps) {
  if (!uploading && !uploadError && !uploadStatus) return null;

  const isError = !uploading && Boolean(uploadError);
  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live="polite"
      data-testid={isError ? "ws-upload-error" : "ws-upload-status"}
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs",
        isError
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : "border-border bg-background/80 text-foreground",
      )}
    >
      {uploading ? (
        <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
      ) : isError ? (
        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
      )}
      <span className="min-w-0 flex-1 truncate">
        {uploading ? "Uploading files…" : isError ? uploadError : uploadStatus}
      </span>
      {!uploading ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="h-5 w-5 shrink-0"
          title="Dismiss upload message"
          aria-label="Dismiss upload message"
          onClick={onDismiss}
        >
          <X className="h-3 w-3" />
        </Button>
      ) : null}
    </div>
  );
}

export interface WorkspaceUploadConflictDialogProps {
  conflict: WorkspaceUploadConflict | null;
  uploading: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function WorkspaceUploadConflictDialog({
  conflict,
  uploading,
  onConfirm,
  onCancel,
}: WorkspaceUploadConflictDialogProps) {
  const conflicts = conflict?.conflicts ?? [];
  const previewList = conflicts.slice(0, 5);
  const remaining = conflicts.length - previewList.length;

  return (
    <Dialog
      open={conflict !== null}
      onOpenChange={(open) => {
        if (!open && !uploading) onCancel();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {conflicts.length === 1 ? "Replace existing file?" : "Replace existing files?"}
          </DialogTitle>
          <DialogDescription>
            {conflicts.length === 1
              ? `"${conflicts[0]}" already exists in this workspace. Do you want to replace it?`
              : `${conflicts.length} files already exist in this workspace (${previewList.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}). Do you want to replace them?`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={uploading} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={uploading} onClick={onConfirm}>
            {uploading ? "Replacing…" : "Replace"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
