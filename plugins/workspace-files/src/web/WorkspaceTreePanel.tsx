import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
  ScrollArea,
} from "@agentx/web-core/ui";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Pencil,
  Trash2,
} from "lucide-react";
import { type DragEvent, type MouseEvent, type ReactNode, useMemo, useState } from "react";
import type { WorkspaceTreeEntry } from "../schema.ts";
import { EntryActionDialog, type EntryActionDialogState } from "./FileTreeContextMenu.tsx";

export interface WorkspaceTreePanelProps {
  rootEntries: WorkspaceTreeEntry[];
  childrenByDir: Record<string, WorkspaceTreeEntry[]>;
  loadingDirs: ReadonlySet<string>;
  openDirs: ReadonlySet<string>;
  selectedPath: string | null;
  loading?: boolean;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (relPath: string, opts?: { preview?: boolean }) => void;
  onCreateEntry: (path: string, type: "file" | "directory") => Promise<void>;
  onMoveEntry: (fromPath: string, toPath: string) => Promise<void>;
  onDeleteEntry: (path: string, recursive: boolean) => Promise<void>;
  onDownloadEntry: (entry: WorkspaceTreeEntry) => void;
}

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function canDropOntoDirectory(entryPath: string, targetDir: string): boolean {
  if (!entryPath) return false;
  if (parentDirOf(entryPath) === targetDir) return false;
  if (targetDir === entryPath || targetDir.startsWith(`${entryPath}/`)) return false;
  return true;
}

export function WorkspaceTreePanel({
  rootEntries,
  childrenByDir,
  loadingDirs,
  openDirs,
  selectedPath,
  loading,
  onToggleDir,
  onSelectFile,
  onCreateEntry,
  onMoveEntry,
  onDeleteEntry,
  onDownloadEntry,
}: WorkspaceTreePanelProps) {
  const [dialogAction, setDialogAction] = useState<EntryActionDialogState>(null);
  const [contextTargetPath, setContextTargetPath] = useState<string | null>(null);
  const [draggedPath, setDraggedPath] = useState<string | null>(null);
  const [dragOverDir, setDragOverDir] = useState<string | null>(null);

  const entriesByPath = useMemo(() => {
    const map = new Map<string, WorkspaceTreeEntry>();
    for (const e of rootEntries) map.set(e.path, e);
    for (const list of Object.values(childrenByDir)) {
      for (const e of list) map.set(e.path, e);
    }
    return map;
  }, [rootEntries, childrenByDir]);

  const contextEntry = contextTargetPath ? (entriesByPath.get(contextTargetPath) ?? null) : null;
  const contextIsDir =
    contextEntry?.type === "directory" || contextEntry?.targetType === "directory";
  const contextParentDir = contextEntry
    ? contextIsDir
      ? contextEntry.path
      : parentDirOf(contextEntry.path)
    : "";

  function handleTreeContextMenu(event: MouseEvent<HTMLElement>) {
    const target = event.target as HTMLElement | null;
    const row = target?.closest?.("[data-file-tree-path]") as HTMLElement | null;
    setContextTargetPath(row?.getAttribute("data-file-tree-path") ?? null);
  }

  function handleDragStart(event: DragEvent<HTMLElement>, entry: WorkspaceTreeEntry) {
    setDraggedPath(entry.path);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", entry.path);
  }

  function handleDragOverDir(event: DragEvent<HTMLElement>, targetDir: string) {
    if (!draggedPath || !canDropOntoDirectory(draggedPath, targetDir)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (dragOverDir !== targetDir) setDragOverDir(targetDir);
  }

  function handleDropOnDir(event: DragEvent<HTMLElement>, targetDir: string) {
    const sourcePath = draggedPath || event.dataTransfer.getData("text/plain");
    setDraggedPath(null);
    setDragOverDir(null);
    if (!sourcePath || !canDropOntoDirectory(sourcePath, targetDir)) return;
    event.preventDefault();
    event.stopPropagation();
    const baseName = sourcePath.split("/").pop() || sourcePath;
    const destination = targetDir ? `${targetDir}/${baseName}` : baseName;
    void onMoveEntry(sourcePath, destination);
  }

  function renderEntries(entries: WorkspaceTreeEntry[], depth: number): ReactNode {
    return entries.map((entry) => {
      const isDirLike =
        entry.type === "directory" ||
        (entry.type === "symlink" && entry.targetType === "directory");
      if (isDirLike) {
        const isOpen = openDirs.has(entry.path);
        const dirLoading = loadingDirs.has(entry.path);
        const children = childrenByDir[entry.path];
        const canExpand = entry.hasChildren !== false || Boolean(children?.length);

        return (
          <Collapsible key={entry.path} open={isOpen} onOpenChange={() => onToggleDir(entry.path)}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                role="treeitem"
                aria-expanded={canExpand || dirLoading ? isOpen : undefined}
                aria-busy={dirLoading || undefined}
                data-testid={`ws-entry-${entry.path}`}
                data-file-tree-path={entry.path}
                draggable
                onDragStart={(e) => handleDragStart(e, entry)}
                onDragEnd={() => {
                  setDraggedPath(null);
                  setDragOverDir(null);
                }}
                onDragOver={(e) => handleDragOverDir(e, entry.path)}
                onDragLeave={() => {
                  if (dragOverDir === entry.path) setDragOverDir(null);
                }}
                onDrop={(e) => handleDropOnDir(e, entry.path)}
                style={{ paddingLeft: `${depth * 14 + 6}px` }}
                className={cn(
                  "flex h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground",
                  dragOverDir === entry.path && "bg-accent text-foreground ring-1 ring-ring/30",
                  draggedPath === entry.path && "opacity-50",
                )}
              >
                {canExpand || dirLoading ? (
                  isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )
                ) : (
                  <span className="h-3.5 w-3.5 shrink-0" />
                )}
                {isOpen ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-yellow-500" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-yellow-500" />
                )}
                <span className="truncate">{entry.name}</span>
                {entry.type === "symlink" ? (
                  <Link2 className="ml-auto h-3 w-3 shrink-0 text-sky-400" />
                ) : null}
              </button>
            </CollapsibleTrigger>

            <CollapsibleContent role="group">
              {isOpen && dirLoading && !children ? (
                <p
                  className="flex h-7 items-center truncate px-1.5 text-xs text-muted-foreground"
                  style={{ paddingLeft: `${(depth + 1) * 14 + 27}px` }}
                >
                  Loading...
                </p>
              ) : isOpen && children && children.length === 0 ? (
                <p
                  className="flex h-7 items-center truncate px-1.5 text-xs text-muted-foreground"
                  style={{ paddingLeft: `${(depth + 1) * 14 + 27}px` }}
                >
                  empty
                </p>
              ) : isOpen && children ? (
                renderEntries(children, depth + 1)
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        );
      }

      const isSelected = selectedPath === entry.path;
      return (
        <button
          key={entry.path}
          type="button"
          role="treeitem"
          aria-selected={isSelected}
          data-testid={`ws-entry-${entry.path}`}
          data-file-tree-path={entry.path}
          draggable
          onDragStart={(e) => handleDragStart(e, entry)}
          onDragEnd={() => {
            setDraggedPath(null);
            setDragOverDir(null);
          }}
          onClick={() => onSelectFile(entry.path, { preview: true })}
          onDoubleClick={() => onSelectFile(entry.path, { preview: false })}
          style={{ paddingLeft: `${depth * 14 + 24}px` }}
          className={cn(
            "flex h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-xs transition-colors",
            isSelected
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            draggedPath === entry.path && "opacity-50",
          )}
        >
          {entry.type === "symlink" ? (
            <Link2 className="h-3.5 w-3.5 shrink-0 text-sky-400" />
          ) : (
            <FileText className="h-3.5 w-3.5 shrink-0 text-blue-400" />
          )}
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  }

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <section
            aria-label="Project file tree container"
            className={cn(
              "h-full min-h-0 overflow-hidden rounded-md border border-border bg-background/50",
              dragOverDir === "" && "bg-accent/30",
            )}
            // Radix opens its long-press menu before a native contextmenu event may fire.
            onPointerDown={(event) => {
              if (event.pointerType !== "mouse") handleTreeContextMenu(event);
            }}
            onContextMenu={handleTreeContextMenu}
            onDragOver={(e) => handleDragOverDir(e, "")}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dragOverDir === "") {
                setDragOverDir(null);
              }
            }}
            onDrop={(e) => handleDropOnDir(e, "")}
          >
            {loading && rootEntries.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">Loading...</p>
            ) : (
              <ScrollArea className="h-full">
                <div className="min-h-full p-2" role="tree" aria-label="Project files">
                  {rootEntries.length === 0 ? (
                    <p className="px-1 py-1 text-xs text-muted-foreground">empty</p>
                  ) : (
                    renderEntries(rootEntries, 0)
                  )}
                </div>
              </ScrollArea>
            )}
          </section>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            onSelect={() =>
              setDialogAction({ kind: "create", type: "file", parentDir: contextParentDir })
            }
          >
            <FilePlus className="h-3.5 w-3.5" />
            New File
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() =>
              setDialogAction({ kind: "create", type: "directory", parentDir: contextParentDir })
            }
          >
            <FolderPlus className="h-3.5 w-3.5" />
            New Folder
          </ContextMenuItem>
          {contextEntry ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onSelect={() => setDialogAction({ kind: "rename", entry: contextEntry })}
              >
                <Pencil className="h-3.5 w-3.5" />
                Rename / Move
              </ContextMenuItem>
              {contextEntry.type === "file" ||
              (contextEntry.type === "symlink" && contextEntry.targetType === "file") ? (
                <ContextMenuItem onSelect={() => onDownloadEntry(contextEntry)}>
                  <Download className="h-3.5 w-3.5" />
                  Download
                </ContextMenuItem>
              ) : null}
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() => setDialogAction({ kind: "delete", entry: contextEntry })}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>

      <EntryActionDialog
        action={dialogAction}
        onClose={() => setDialogAction(null)}
        onCreateEntry={onCreateEntry}
        onMoveEntry={onMoveEntry}
        onDeleteEntry={onDeleteEntry}
      />
    </>
  );
}
