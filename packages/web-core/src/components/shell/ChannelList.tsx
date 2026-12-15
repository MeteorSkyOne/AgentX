import type { Channel } from "@agentx/protocol";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Hash,
  Pencil,
  Plus,
  Rows3,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { UiSlotEntry } from "../../stores/slotTypes.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { Input } from "../../ui/input.tsx";
import { resolveSlotIcon } from "./slotIcons.tsx";

export interface ChannelListProps {
  channels: Channel[];
  selectedChannelId?: string | null;
  activeViewId?: string;
  topSlotViews?: UiSlotEntry[];
  badges?: Record<string, number | string>;
  unreadByChannel?: Record<string, number>;
  onSelect: (channel: Channel) => void;
  onSelectSlotView?: (viewId: string) => void;
  onCreate: () => void;
  onUpdate: (
    channelId: string,
    patch: { name: string; settings?: { teamMaxBatches?: number; teamMaxRuns?: number } },
  ) => Promise<void>;
  onArchive: (channel: Channel) => Promise<void>;
}

export function ChannelList({
  channels,
  selectedChannelId,
  activeViewId = "chat",
  topSlotViews = [],
  badges = {},
  unreadByChannel = {},
  onSelect,
  onSelectSlotView,
  onCreate,
  onUpdate,
  onArchive,
}: ChannelListProps) {
  const [open, setOpen] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftBatches, setDraftBatches] = useState("6");
  const [draftRuns, setDraftRuns] = useState("12");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Channel | null>(null);
  const [error, setError] = useState<string | null>(null);

  const visibleChannels = channels.filter((ch) => !ch.archivedAt);

  function beginEdit(channel: Channel) {
    setEditingId(channel.id);
    setDraftName(channel.name);
    setDraftBatches(String(channel.settings?.teamMaxBatches ?? 6));
    setDraftRuns(String(channel.settings?.teamMaxRuns ?? 12));
    setError(null);
  }

  async function save(channel: Channel) {
    const name = draftName.trim();
    if (!name) return;
    const teamMaxBatches = Number.parseInt(draftBatches, 10);
    const teamMaxRuns = Number.parseInt(draftRuns, 10);
    if (!Number.isFinite(teamMaxBatches) || !Number.isFinite(teamMaxRuns)) {
      setError("Team budget must use whole numbers");
      return;
    }
    setPendingId(channel.id);
    setError(null);
    try {
      await onUpdate(channel.id, {
        name,
        settings: { teamMaxBatches, teamMaxRuns },
      });
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update channel failed");
    } finally {
      setPendingId(null);
    }
  }

  async function confirmArchive() {
    if (!archiveTarget) return;
    setPendingId(archiveTarget.id);
    setError(null);
    try {
      await onArchive(archiveTarget);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Archive channel failed");
    } finally {
      setArchiveTarget(null);
      setPendingId(null);
    }
  }

  return (
    <>
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className="min-w-0 max-w-full overflow-hidden"
      >
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex min-w-0 max-w-full w-full items-center gap-1 px-1 py-1 text-xs font-semibold uppercase text-muted-foreground hover:text-foreground"
          >
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <span>Channels</span>
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent className="min-w-0 max-w-full space-y-0.5 overflow-hidden">
          {topSlotViews.map((view) => {
            const Icon = resolveSlotIcon(view.icon);
            const active = activeViewId === view.id;
            const badgeValue = view.badgeKey ? badges[view.badgeKey] : undefined;
            return (
              <button
                key={`${view.pluginId}:${view.id}`}
                type="button"
                className={cn(
                  "flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-left text-sm transition-colors md:min-h-8",
                  active
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                title={view.label}
                aria-label={view.label}
                onClick={() => onSelectSlotView?.(view.id)}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="block min-w-0 flex-1 truncate">{view.label}</span>
                {badgeValue !== undefined ? (
                  <Badge variant="default" className="h-5 min-w-5 justify-center px-1 text-[10px]">
                    {badgeValue}
                  </Badge>
                ) : null}
              </button>
            );
          })}

          {visibleChannels.map((channel) => {
            const unread = unreadByChannel[channel.id] ?? 0;
            const isSelected = activeViewId === "chat" && channel.id === selectedChannelId;

            if (editingId === channel.id) {
              return (
                <div key={channel.id} className="min-w-0 flex-1 space-y-2 px-1 py-1">
                  <Input
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void save(channel);
                      if (e.key === "Escape") setEditingId(null);
                    }}
                    aria-label="Channel name"
                    className="h-9 flex-1 px-2 text-sm md:h-7"
                    autoFocus
                  />
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] items-end gap-1">
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor={`ch-${channel.id}-batches`}
                        className="block truncate text-[10px] font-medium text-muted-foreground"
                      >
                        Rounds
                      </label>
                      <Input
                        id={`ch-${channel.id}-batches`}
                        type="number"
                        min={1}
                        max={20}
                        value={draftBatches}
                        onChange={(e) => setDraftBatches(e.target.value)}
                        aria-label="Team discussion rounds"
                        className="h-8 px-2 text-xs"
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor={`ch-${channel.id}-runs`}
                        className="block truncate text-[10px] font-medium text-muted-foreground"
                      >
                        Agent runs
                      </label>
                      <Input
                        id={`ch-${channel.id}-runs`}
                        type="number"
                        min={1}
                        max={50}
                        value={draftRuns}
                        onChange={(e) => setDraftRuns(e.target.value)}
                        aria-label="Team agent run budget"
                        className="h-8 px-2 text-xs"
                      />
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title="Save channel"
                      aria-label="Save channel"
                      disabled={pendingId === channel.id || !draftName.trim()}
                      onClick={() => void save(channel)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title="Cancel"
                      aria-label="Cancel"
                      disabled={pendingId === channel.id}
                      onClick={() => setEditingId(null)}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={channel.id}
                className={cn(
                  "group flex min-h-10 min-w-0 max-w-full w-full items-center gap-1 overflow-hidden rounded-md px-1 py-0.5 text-sm transition-colors md:min-h-8",
                  isSelected
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  aria-label={
                    channel.type === "forum" ? `Forum: ${channel.name}` : `# ${channel.name}`
                  }
                  className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1 text-left"
                  onClick={() => onSelect(channel)}
                >
                  {channel.type === "forum" ? (
                    <Rows3 className="h-4 w-4 shrink-0" />
                  ) : (
                    <Hash className="h-4 w-4 shrink-0" />
                  )}
                  <span className="block min-w-0 max-w-[calc(100svw-8.5rem)] truncate md:max-w-full">
                    {channel.name}
                  </span>
                  {unread > 0 ? (
                    <Badge
                      variant="default"
                      className="ml-auto h-5 min-w-5 justify-center px-1 text-[10px]"
                    >
                      {unread}
                    </Badge>
                  ) : null}
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 opacity-100 transition-opacity focus:opacity-100 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100"
                  title="Edit channel"
                  aria-label="Edit channel"
                  disabled={pendingId === channel.id}
                  onClick={() => beginEdit(channel)}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 text-muted-foreground opacity-100 transition-opacity hover:text-destructive focus:opacity-100 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100"
                  title="Archive channel"
                  aria-label="Archive channel"
                  disabled={pendingId === channel.id}
                  onClick={() => {
                    setError(null);
                    setArchiveTarget(channel);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            );
          })}

          {error ? <p className="px-2 py-1 text-xs text-destructive">{error}</p> : null}
          {visibleChannels.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">No channels</p>
          ) : null}
          <button
            type="button"
            className="flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground md:min-h-0"
            title="Create channel"
            aria-label="Create channel"
            onClick={onCreate}
          >
            <Plus className="h-4 w-4 shrink-0" />
            <span className="min-w-0 truncate">Create channel</span>
          </button>
        </CollapsibleContent>
      </Collapsible>

      <Dialog
        open={Boolean(archiveTarget)}
        onOpenChange={(isOpen) => {
          if (!isOpen && !pendingId) setArchiveTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Archive channel</DialogTitle>
            <DialogDescription>
              Archive #{archiveTarget?.name}? Messages and threads will be hidden from the channel
              list.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(pendingId)}
              onClick={() => setArchiveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!archiveTarget || Boolean(pendingId)}
              onClick={() => void confirmArchive()}
            >
              Archive
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
