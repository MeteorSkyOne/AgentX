import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@agentx/web-core/ui";
import { Download, FilePlus, FolderPlus, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import type { WorkspaceTreeEntry } from "../schema.ts";

export type EntryActionDialogState =
  | { kind: "create"; type: "file" | "directory"; parentDir: string }
  | { kind: "rename"; entry: WorkspaceTreeEntry }
  | { kind: "delete"; entry: WorkspaceTreeEntry }
  | null;

export interface FileTreeContextMenuProps {
  entry: WorkspaceTreeEntry;
  onStartAction: (action: NonNullable<EntryActionDialogState>) => void;
  onDownload: (entry: WorkspaceTreeEntry) => void;
  children: ReactNode;
}

export function FileTreeContextMenu({
  entry,
  onStartAction,
  onDownload,
  children,
}: FileTreeContextMenuProps) {
  const parentDir =
    entry.type === "directory"
      ? entry.path
      : entry.path.includes("/")
        ? entry.path.slice(0, entry.path.lastIndexOf("/"))
        : "";

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem
          onSelect={() => onStartAction({ kind: "create", type: "file", parentDir })}
        >
          <FilePlus className="h-3.5 w-3.5" />
          New File
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => onStartAction({ kind: "create", type: "directory", parentDir })}
        >
          <FolderPlus className="h-3.5 w-3.5" />
          New Folder
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => onStartAction({ kind: "rename", entry })}>
          <Pencil className="h-3.5 w-3.5" />
          Rename / Move
        </ContextMenuItem>
        {entry.type === "file" ? (
          <ContextMenuItem onSelect={() => onDownload(entry)}>
            <Download className="h-3.5 w-3.5" />
            Download
          </ContextMenuItem>
        ) : null}
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onSelect={() => onStartAction({ kind: "delete", entry })}
        >
          <Trash2 className="h-3.5 w-3.5" />
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface EntryActionDialogProps {
  action: EntryActionDialogState;
  onClose: () => void;
  onCreateEntry: (path: string, type: "file" | "directory") => Promise<void>;
  onMoveEntry: (fromPath: string, toPath: string) => Promise<void>;
  onDeleteEntry: (path: string, recursive: boolean) => Promise<void>;
}

export function EntryActionDialog({
  action,
  onClose,
  onCreateEntry,
  onMoveEntry,
  onDeleteEntry,
}: EntryActionDialogProps) {
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initialValue =
    action?.kind === "create"
      ? action.parentDir
        ? `${action.parentDir}/`
        : ""
      : action?.kind === "rename"
        ? action.entry.path
        : "";

  const effectiveValue = value || initialValue;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!action) return;
    setPending(true);
    setError(null);
    try {
      if (action.kind === "create") {
        await onCreateEntry(effectiveValue.trim(), action.type);
      } else if (action.kind === "rename") {
        await onMoveEntry(action.entry.path, effectiveValue.trim());
      } else {
        await onDeleteEntry(action.entry.path, action.entry.type === "directory");
      }
      setValue("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open) {
          setValue("");
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {action?.kind === "create"
              ? action.type === "directory"
                ? "New Folder"
                : "New File"
              : action?.kind === "rename"
                ? "Rename / Move Entry"
                : "Delete Entry"}
          </DialogTitle>
          <DialogDescription>
            {action?.kind === "delete"
              ? `Delete "${action.entry.path}"${action.entry.type === "directory" ? " and its contents" : ""}?`
              : "Enter a workspace-relative POSIX path."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="grid gap-3">
          {action?.kind !== "delete" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="ws-entry-path-input">Path</Label>
              <Input
                id="ws-entry-path-input"
                aria-label="Entry path"
                value={effectiveValue}
                onChange={(e) => setValue(e.target.value)}
                autoFocus
              />
            </div>
          ) : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={action?.kind === "delete" ? "destructive" : "default"}
              disabled={pending || (action?.kind !== "delete" && !effectiveValue.trim())}
            >
              {pending ? "Working…" : action?.kind === "delete" ? "Delete" : "Confirm"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
