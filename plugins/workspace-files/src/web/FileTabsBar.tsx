import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
  copyTextToClipboard,
} from "@agentx/web-core/ui";
import { FileText, X } from "lucide-react";
import { type DragEvent, useState } from "react";
import type { OpenFileTab } from "./state.ts";

export interface FileTabsBarProps {
  tabs: OpenFileTab[];
  activePath: string | null;
  onSelectTab: (path: string) => void;
  onPinTab?: (path: string) => void;
  onReorderTabs?: (fromIndex: number, toIndex: number) => void;
  onCloseTab: (path: string) => void;
  onCloseOtherTabs: (path: string) => void;
  onCloseAllTabs: () => void;
}

export function FileTabsBar({
  tabs,
  activePath,
  onSelectTab,
  onPinTab,
  onReorderTabs,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
}: FileTabsBarProps) {
  const [dragTabPath, setDragTabPath] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    index: number;
    side: "left" | "right";
  } | null>(null);

  if (tabs.length === 0) return null;

  function handleDragStart(e: DragEvent, path: string) {
    setDragTabPath(path);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("application/x-agentx-tab", path);
  }

  function handleDragOver(e: DragEvent, index: number) {
    if (!dragTabPath) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const side = e.clientX < rect.left + rect.width / 2 ? "left" : "right";
    setDropIndicator({ index, side });
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    if (!dragTabPath || !dropIndicator) return;
    const fromIndex = tabs.findIndex((t) => t.path === dragTabPath);
    if (fromIndex === -1) return;
    let toIndex = dropIndicator.side === "right" ? dropIndicator.index + 1 : dropIndicator.index;
    if (fromIndex < toIndex) toIndex -= 1;
    if (fromIndex !== toIndex) {
      onReorderTabs?.(fromIndex, toIndex);
    }
    setDragTabPath(null);
    setDropIndicator(null);
  }

  function handleDragEnd() {
    setDragTabPath(null);
    setDropIndicator(null);
  }

  return (
    <div
      role="tablist"
      aria-label="Open files"
      className="flex shrink-0 items-center overflow-x-auto border-b border-border bg-muted/30"
      style={{ scrollbarWidth: "none" }}
      onDrop={handleDrop}
      onDragOver={(e) => {
        if (dragTabPath) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDropIndicator(null);
        }
      }}
    >
      {tabs.map((tab, index) => {
        const active = tab.path === activePath;
        const dragging = tab.path === dragTabPath;
        const showLeft = dropIndicator?.index === index && dropIndicator.side === "left";
        const showRight = dropIndicator?.index === index && dropIndicator.side === "right";
        return (
          <ContextMenu key={tab.path}>
            <ContextMenuTrigger asChild>
              <div
                role="tab"
                tabIndex={0}
                aria-selected={active}
                data-testid={`ws-file-tab-${tab.path}`}
                title={tab.path}
                draggable={Boolean(onReorderTabs)}
                onDragStart={(e) => handleDragStart(e, tab.path)}
                onDragEnd={handleDragEnd}
                onDragOver={(e) => handleDragOver(e, index)}
                onClick={() => onSelectTab(tab.path)}
                onDoubleClick={() => {
                  if (tab.preview) onPinTab?.(tab.path);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectTab(tab.path);
                  }
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onCloseTab(tab.path);
                  }
                }}
                className={cn(
                  "group relative flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-border px-3 py-1.5 text-xs outline-none transition-colors",
                  active
                    ? "bg-background text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  dragging && "opacity-40",
                )}
              >
                {showLeft ? (
                  <span className="pointer-events-none absolute top-1 bottom-1 -left-px w-0.5 rounded-full bg-primary" />
                ) : null}
                <FileText className="h-3 w-3 shrink-0 text-blue-400" />
                <span className={cn("max-w-40 truncate", tab.preview && "italic")}>{tab.name}</span>
                {tab.dirty ? (
                  <span
                    role="status"
                    aria-label="Unsaved changes"
                    className="ml-0.5 inline-block h-2 w-2 shrink-0 rounded-full bg-current group-hover:hidden"
                  />
                ) : null}
                <button
                  type="button"
                  aria-label={`Close ${tab.name}`}
                  title={`Close ${tab.name}`}
                  draggable={false}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.path);
                  }}
                  className={cn(
                    "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm hover:bg-accent",
                    tab.dirty
                      ? "hidden group-hover:inline-flex"
                      : "opacity-0 group-hover:opacity-100 focus:opacity-100",
                  )}
                >
                  <X className="h-3 w-3" />
                </button>
                {showRight ? (
                  <span className="pointer-events-none absolute top-1 -right-px bottom-1 w-0.5 rounded-full bg-primary" />
                ) : null}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => onCloseTab(tab.path)}>Close</ContextMenuItem>
              <ContextMenuItem onSelect={() => onCloseOtherTabs(tab.path)}>
                Close Others
              </ContextMenuItem>
              <ContextMenuItem onSelect={onCloseAllTabs}>Close All</ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                onSelect={() => {
                  void copyTextToClipboard(tab.path).catch(() => {});
                }}
              >
                Copy Path
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
    </div>
  );
}
