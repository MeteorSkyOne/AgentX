import type { Channel } from "@agentx/protocol";
import { Hash } from "lucide-react";
import { Badge } from "../../ui/badge.tsx";
import { cn } from "../../ui/cn.ts";

export interface AgentChannelsTabProps {
  channels: Channel[];
  isLoading: boolean;
  activeChannelId: string | null;
  onSelectChannel: (channel: Channel) => void;
}

export function AgentChannelsTab({
  channels,
  isLoading,
  activeChannelId,
  onSelectChannel,
}: AgentChannelsTabProps) {
  if (isLoading) {
    return <p className="text-xs text-muted-foreground">Loading channels...</p>;
  }
  if (channels.length === 0) {
    return <p className="text-xs text-muted-foreground">No bound channels</p>;
  }
  return (
    <div className="space-y-2">
      {channels.map((ch) => (
        <button
          key={ch.id}
          type="button"
          onClick={() => onSelectChannel(ch)}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-xl border-2 border-border bg-card px-3 py-2 text-left transition-colors hover:bg-accent/50",
            ch.id === activeChannelId && "border-primary bg-accent/30",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Hash className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-semibold">#{ch.name}</span>
          </div>
          <Badge variant="outline" className="shrink-0 text-[10px] uppercase">
            {ch.type}
          </Badge>
        </button>
      ))}
    </div>
  );
}
