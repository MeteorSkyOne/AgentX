import type { Agent, ConversationSkill, ConversationType, Thread } from "@agentx/protocol";
import { MessageSquare, Pencil, RotateCcw, Save, Search, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { CreateThreadOptions } from "../../api/types.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Input } from "../../ui/input.tsx";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import { CopyPostIDButton } from "./PostShareActions.tsx";
import { formatShortDate } from "./shellUtils.ts";
import { ThreadForumComposer } from "./ThreadForumComposer.tsx";

export interface ThreadForumProps {
  channelId: string;
  threads: Thread[];
  mentionAgents?: Array<Pick<Agent, "id" | "name" | "handle" | "kind">>;
  fetchSkills?: (type: ConversationType, id: string) => Promise<ConversationSkill[]>;
  onSelectThread: (thread: Thread) => void;
  onCreateThread: (opts: CreateThreadOptions) => Promise<Thread>;
  onUpdateThread: (
    threadId: string,
    patch: { title?: string; archived?: boolean },
  ) => Promise<Thread>;
  onArchiveThread: (thread: Thread) => Promise<void>;
}

export function ThreadForum({
  channelId,
  threads,
  mentionAgents = [],
  fetchSkills,
  onSelectThread,
  onCreateThread,
  onUpdateThread,
  onArchiveThread,
}: ThreadForumProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);

  const filteredThreads = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    return threads.filter((t) => {
      if (!showArchived && t.archivedAt !== null) return false;
      if (!needle) return true;
      return t.title.toLowerCase().includes(needle);
    });
  }, [threads, showArchived, filterQuery]);

  async function saveEdit(thread: Thread) {
    const next = draftTitle.trim();
    if (!next) return;
    setPendingId(thread.id);
    setError(null);
    try {
      await onUpdateThread(thread.id, { title: next });
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update post failed");
    } finally {
      setPendingId(null);
    }
  }

  async function archivePost(thread: Thread) {
    const confirmFn =
      typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm.bind(window)
        : typeof globalThis.confirm === "function"
          ? globalThis.confirm
          : null;
    if (confirmFn && !confirmFn(`Archive "${thread.title}"?`)) return;
    setPendingId(thread.id);
    setError(null);
    try {
      await onArchiveThread(thread);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Archive post failed");
    } finally {
      setPendingId(null);
    }
  }

  async function reopenPost(thread: Thread) {
    setPendingId(thread.id);
    setError(null);
    try {
      await onUpdateThread(thread.id, { archived: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reopen post failed");
    } finally {
      setPendingId(null);
    }
  }

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden p-3 md:p-4"
      aria-label="Threads"
    >
      <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter posts..."
            aria-label="Filter posts"
            className="h-9 pl-8 text-sm"
          />
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
            className="h-3.5 w-3.5 accent-primary"
          />
          <span>Show archived posts</span>
        </label>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-1">
          {filteredThreads.map((thread) => (
            <div
              key={thread.id}
              className={cn(
                "group flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-accent/50 md:min-h-0",
                thread.archivedAt !== null && "opacity-65",
              )}
            >
              {editingId === thread.id ? (
                <>
                  <Input
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void saveEdit(thread);
                      if (e.key === "Escape") setEditingId(null);
                    }}
                    aria-label="Edit post title"
                    className="h-8 flex-1"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    title="Save post"
                    aria-label="Save post"
                    disabled={pendingId === thread.id || !draftTitle.trim()}
                    onClick={() => void saveEdit(thread)}
                  >
                    <Save className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    title="Cancel"
                    aria-label="Cancel"
                    disabled={pendingId === thread.id}
                    onClick={() => setEditingId(null)}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-3 rounded px-1 py-1 text-left"
                    onClick={() => onSelectThread(thread)}
                  >
                    <MessageSquare className="h-4 w-4 shrink-0 text-primary" />
                    <span className="flex-1 truncate font-medium">{thread.title}</span>
                    {thread.archivedAt !== null ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        Archived
                      </span>
                    ) : null}
                    <time className="hidden shrink-0 text-xs text-muted-foreground sm:block">
                      {formatShortDate(thread.updatedAt)}
                    </time>
                  </button>
                  <CopyPostIDButton
                    thread={thread}
                    className="h-9 w-9 opacity-100 transition-opacity focus:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-hover:opacity-100"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 opacity-100 transition-opacity focus:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-hover:opacity-100"
                    title="Edit post"
                    aria-label="Edit post"
                    disabled={pendingId === thread.id}
                    onClick={() => {
                      setEditingId(thread.id);
                      setDraftTitle(thread.title);
                      setError(null);
                    }}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  {thread.archivedAt !== null ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 text-muted-foreground opacity-100 transition-opacity hover:text-primary focus:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-hover:opacity-100"
                      title="Reopen post"
                      aria-label="Reopen post"
                      disabled={pendingId === thread.id}
                      onClick={() => void reopenPost(thread)}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 text-muted-foreground opacity-100 transition-opacity hover:text-destructive focus:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-hover:opacity-100"
                      title="Archive post"
                      aria-label="Archive post"
                      disabled={pendingId === thread.id}
                      onClick={() => void archivePost(thread)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </>
              )}
            </div>
          ))}

          {filteredThreads.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
              <MessageSquare className="mb-2 h-10 w-10" />
              <span className="text-sm">
                {filterQuery.trim() ? "No posts match" : "No posts yet"}
              </span>
            </div>
          ) : null}
        </div>
      </ScrollArea>

      <ThreadForumComposer
        channelId={channelId}
        mentionAgents={mentionAgents}
        fetchSkills={fetchSkills}
        error={error}
        onCreateThread={onCreateThread}
        onCreated={onSelectThread}
        onError={setError}
      />
    </section>
  );
}
