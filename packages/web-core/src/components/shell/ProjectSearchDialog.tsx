import type { ProjectSearchHit } from "@agentx/protocol";
import { useQuery } from "@tanstack/react-query";
import { MessageSquare, Search } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { Badge } from "../../ui/badge.tsx";
import { cn } from "../../ui/cn.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog.tsx";
import { formatShortDate } from "./shellUtils.ts";

export interface ProjectSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  projectName?: string;
}

export function ProjectSearchDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
}: ProjectSearchDialogProps) {
  const token = useAuthStore((s) => s.token);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const selectThread = useNavStore((s) => s.selectThread);
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const trimmed = query.trim();
  const searchQuery = useQuery({
    queryKey: ["project-search", projectId, trimmed],
    enabled: Boolean(open && token && projectId && trimmed.length > 0),
    queryFn: () =>
      projectId ? api.projectSearch(projectId, trimmed, 30) : Promise.resolve({ hits: [] }),
  });

  const hits = searchQuery.data?.hits ?? [];
  const safeIndex = hits.length > 0 ? activeIndex % hits.length : 0;

  function jumpToHit(hit: ProjectSearchHit) {
    if (!projectId) return;
    selectChannel(projectId, hit.channelId);
    if (hit.threadId) {
      selectThread(hit.threadId);
    }
    onOpenChange(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && hits.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i + 1) % hits.length);
    } else if (event.key === "ArrowUp" && hits.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i - 1 + hits.length) % hits.length);
    } else if (event.key === "Enter" && hits[safeIndex]) {
      event.preventDefault();
      jumpToHit(hits[safeIndex]);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogTitle className="sr-only">Search {projectName ?? "project"}</DialogTitle>
        <DialogDescription className="sr-only">
          Search threads and messages in the active project.
        </DialogDescription>

        <div className="flex items-center gap-2 border-b-2 border-border px-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            className="h-11 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            placeholder="Search threads and messages..."
            aria-label="Search threads and messages"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>

        <div role="listbox" aria-label="Search results" className="max-h-96 overflow-y-auto p-2">
          {!projectId ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              Select a project first to search.
            </div>
          ) : !trimmed ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              Type a keyword to search posts and messages in {projectName ?? "this project"}.
            </div>
          ) : searchQuery.isLoading ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">Searching...</div>
          ) : hits.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              No matching threads or messages.
            </div>
          ) : (
            hits.map((hit, idx) => {
              const isActive = idx === safeIndex;
              return (
                <button
                  key={`${hit.kind}:${hit.threadId}:${hit.messageId ?? "t"}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={cn(
                    "flex w-full flex-col gap-1 rounded-xl px-3 py-2 text-left text-sm transition-colors",
                    isActive ? "bg-primary text-primary-foreground" : "hover:bg-accent/50",
                  )}
                  onMouseMove={() => setActiveIndex(idx)}
                  onClick={() => jumpToHit(hit)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate font-semibold">{hit.threadTitle}</span>
                      <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">
                        #{hit.channelName}
                      </Badge>
                    </div>
                    <time
                      className={cn(
                        "shrink-0 text-[11px]",
                        isActive ? "text-primary-foreground/80" : "text-muted-foreground",
                      )}
                    >
                      {formatShortDate(hit.createdAt)}
                    </time>
                  </div>
                  <p
                    className={cn(
                      "line-clamp-2 text-xs",
                      isActive ? "text-primary-foreground/90" : "text-muted-foreground",
                    )}
                  >
                    {hit.snippet}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
