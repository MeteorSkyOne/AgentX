import type { Agent, Channel, ConversationContext, Thread, Workspace } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Select } from "../../ui/select.tsx";
import { AgentAvatar } from "../AgentAvatar.tsx";
import { agentKindBadgeTone, agentKindLabel, formatWorkspaceLabel } from "./agentUtils.ts";
import { MembersContextCard } from "./MembersContextCard.tsx";

export interface MembersPanelProps {
  agents: Agent[];
  workspaces: Workspace[];
  activeChannel?: Channel;
  activeThread?: Thread;
  onClose?: () => void;
}

export function MembersPanel({
  agents,
  workspaces,
  activeChannel,
  activeThread,
}: MembersPanelProps) {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const threadMode = Boolean(activeThread);
  const convType = threadMode ? "thread" : "channel";
  const convId = activeThread?.id ?? activeChannel?.id ?? null;

  const membersQuery = useQuery({
    queryKey: [threadMode ? "thread-members" : "channel-members", userId, convId],
    enabled: Boolean(token && userId && convId),
    queryFn: () => {
      if (!convId) return Promise.resolve([]);
      return threadMode ? api.threadMembers(convId) : api.channelMembers(convId);
    },
  });

  const parentId = activeThread?.channelId;
  const parentMembers = useQuery({
    queryKey: ["channel-members", userId, parentId],
    enabled: Boolean(token && userId && parentId),
    queryFn: () => (parentId ? api.channelMembers(parentId) : Promise.resolve([])),
  });
  const eligible = useMemo(() => {
    if (!threadMode) return agents;
    const ids = new Set(parentMembers.data?.map((m) => m.agent.id));
    return agents.filter((agent) => ids.has(agent.id));
  }, [agents, parentMembers.data, threadMode]);

  const contextQuery = useQuery<ConversationContext>({
    queryKey: ["conversation-context", userId, convType, convId],
    enabled: Boolean(token && userId && convId),
    queryFn: () => {
      if (!convId) {
        return Promise.resolve({
          conversationType: convType,
          conversationId: "",
          sessions: [],
        } satisfies ConversationContext);
      }
      return api.conversationContext(convType, convId);
    },
  });

  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [runWorkspaces, setRunWorkspaces] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const nextChecked: Record<string, boolean> = {};
    const nextWs: Record<string, string> = {};
    for (const item of membersQuery.data ?? []) {
      if (!item?.agent?.id) continue;
      nextChecked[item.agent.id] = true;
      nextWs[item.agent.id] =
        "workspaceInherited" in item && item.workspaceInherited ? "" : (item.runWorkspaceId ?? "");
    }
    setChecked(nextChecked);
    setRunWorkspaces(nextWs);
    setDirty(false);
    setError(null);
  }, [membersQuery.data]);

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!convId) return;
      const payload = eligible
        .filter((ag) => checked[ag.id])
        .map((ag) => ({
          agentId: ag.id,
          runWorkspaceId: runWorkspaces[ag.id]?.trim() || null,
        }));
      if (threadMode) {
        await api.setThreadMembers(convId, payload);
      } else {
        await api.setChannelMembers(convId, payload);
      }
    },
    onSuccess: () => {
      setDirty(false);
      setError(null);
      void queryClient.invalidateQueries({
        queryKey: ["channel-members", userId, activeChannel?.id],
      });
      void queryClient.invalidateQueries({
        queryKey: activeThread
          ? ["thread-members", userId, activeThread.id]
          : ["thread-members", userId],
      });
      void queryClient.invalidateQueries({ queryKey: ["conversation-skills"] });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to save members");
    },
  });

  const clearContextMut = useMutation({
    mutationFn: async () => {
      if (!convId) return;
      await api.sendMessage(convType, convId, "/clear");
    },
    onMutate: () => {
      setError(null);
    },
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({
        queryKey: ["conversation-context", userId, convType, convId],
      });
      void queryClient.invalidateQueries({ queryKey: ["messages", userId, convType, convId] });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to reset context");
    },
  });

  if (!convId) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Select a channel or post to manage members and context.
      </div>
    );
  }

  const bound = eligible.filter((ag) => checked[ag.id]);
  const available = eligible.filter((ag) => !checked[ag.id]);
  const saveDisabled = saveMut.isPending || (threadMode && bound.length === 0);

  return (
    <div data-testid="members-panel" className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        <p className="truncate px-1 text-xs font-bold tracking-wider text-muted-foreground uppercase">
          {threadMode ? activeThread?.title : `#${activeChannel?.name}`}
        </p>

        <MembersContextCard
          sessions={contextQuery.data?.sessions ?? []}
          clearing={clearContextMut.isPending}
          onClearContext={() => clearContextMut.mutate()}
        />

        {bound.length > 0 ? (
          <section className="space-y-1.5">
            <p className="px-1 text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
              {threadMode ? "In this post" : "Bound"} — {bound.length}
            </p>
            {bound.map((ag) => (
              <div
                key={ag.id}
                className="space-y-2 rounded-xl border-2 border-border bg-card p-2.5"
              >
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label={`Include ${ag.name}`}
                    checked
                    onChange={() => {
                      setChecked((prev) => ({ ...prev, [ag.id]: false }));
                      setDirty(true);
                    }}
                    className="h-4 w-4 accent-primary"
                  />
                  <AgentAvatar agentID={ag.id} kind={ag.kind} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold">{ag.name}</p>
                    <p className="truncate text-[11px] text-muted-foreground">@{ag.handle}</p>
                  </div>
                  <Badge
                    variant="outline"
                    className={cn("shrink-0 text-[10px]", agentKindBadgeTone(ag.kind))}
                  >
                    {agentKindLabel(ag.kind)}
                  </Badge>
                </div>

                <Select
                  aria-label={`${ag.name} run workspace`}
                  value={runWorkspaces[ag.id] ?? ""}
                  onChange={(e) => {
                    setRunWorkspaces((prev) => ({ ...prev, [ag.id]: e.target.value }));
                    setDirty(true);
                  }}
                  selectClassName="h-8 text-xs"
                >
                  <option value="">
                    {threadMode ? "Inherit channel workspace" : "Inherit project / agent workspace"}
                  </option>
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {formatWorkspaceLabel(ws)}
                    </option>
                  ))}
                </Select>
              </div>
            ))}
          </section>
        ) : null}

        {available.length > 0 ? (
          <section className="space-y-1.5">
            <p className="px-1 text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
              {threadMode ? "Not in this post" : "Available"} — {available.length}
            </p>
            {available.map((ag) => (
              <label
                key={ag.id}
                className="flex cursor-pointer items-center gap-2 rounded-xl border border-border px-2.5 py-2 opacity-75 transition-opacity hover:bg-accent/40 hover:opacity-100"
              >
                <input
                  type="checkbox"
                  aria-label={`Include ${ag.name}`}
                  checked={false}
                  onChange={() => {
                    setChecked((prev) => ({ ...prev, [ag.id]: true }));
                    setDirty(true);
                  }}
                  className="h-4 w-4 accent-primary"
                />
                <AgentAvatar agentID={ag.id} kind={ag.kind} size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold">{ag.name}</p>
                  <p className="truncate text-[11px] text-muted-foreground">@{ag.handle}</p>
                </div>
              </label>
            ))}
          </section>
        ) : null}
      </div>

      {dirty || error ? (
        <div className="shrink-0 space-y-2 border-t border-border p-3">
          {error ? (
            <p role="alert" className="text-xs font-medium text-destructive">
              {error}
            </p>
          ) : null}
          {threadMode && bound.length === 0 ? (
            <p className="text-xs text-muted-foreground">A post needs at least one member.</p>
          ) : null}
          {dirty ? (
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={saveDisabled}
              onClick={() => saveMut.mutate()}
            >
              <Save className="h-3.5 w-3.5" />
              Save members
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
