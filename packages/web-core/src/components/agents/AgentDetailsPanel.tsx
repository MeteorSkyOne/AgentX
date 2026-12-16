import type { Agent, AgentEnvPatch, Workspace } from "@agentx/protocol";
import { useQuery } from "@tanstack/react-query";
import { Bot, FolderOpen, Hash, Key, Plus, Save, Settings, Trash2 } from "lucide-react";
import { useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs.tsx";
import { AgentAvatar } from "../AgentAvatar.tsx";
import { AgentBasicForm } from "./AgentBasicForm.tsx";
import { AgentChannelsTab } from "./AgentChannelsTab.tsx";
import { AgentEnvEditor } from "./AgentEnvEditor.tsx";
import { AgentPromptSection } from "./AgentPromptSection.tsx";
import { AgentProviderLimitsView } from "./AgentProviderLimits.tsx";
import { agentKindBadgeTone, agentKindLabel, defaultAgentInstructionPath } from "./agentUtils.ts";
import { useAgentDetails } from "./useAgentDetails.ts";

export interface AgentDetailsPanelProps {
  agents: Agent[];
  workspaces: Workspace[];
  runtimes?: Array<{ kind: string; displayName: string }>;
  selectedAgentId?: string | null;
  onSelectAgentId?: (agentId: string) => void;
  onOpenCreateAgent?: () => void;
  onClose?: () => void;
}

export function AgentDetailsPanel({
  agents,
  workspaces,
  runtimes,
  selectedAgentId,
  onSelectAgentId,
  onOpenCreateAgent,
  onClose,
}: AgentDetailsPanelProps) {
  const token = useAuthStore((s) => s.token);
  const channelId = useNavStore((s) => s.channelId);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const WorkspaceBrowser = useSlotStore((s) => s.workspaceBrowser);
  const [activeTab, setActiveTab] = useState("settings");
  const {
    selected,
    draft,
    patchDraft,
    status,
    error,
    saving,
    confirmDelete,
    setConfirmDelete,
    setActiveAgentId,
    supportsLimits,
    limitsQuery,
    refreshLimits,
    channelsQuery,
    saveBasicSettings,
    saveEnvPatch,
    deleteSelected,
  } = useAgentDetails(agents, selectedAgentId);

  if (!selected) {
    return (
      <div className="flex flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground">
        <Bot className="h-8 w-8" />
        <p>No agents configured in this organization yet.</p>
        {onOpenCreateAgent ? (
          <Button type="button" size="sm" onClick={onOpenCreateAgent}>
            <Plus className="h-4 w-4" />
            Create new agent
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div data-testid="agent-details-panel" className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border p-3">
        <div className="flex items-center gap-3">
          <AgentAvatar agentID={selected.id} kind={selected.kind} size="lg" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate font-display text-sm font-bold">{selected.name}</h3>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <Badge
                variant="outline"
                className={cn("text-[10px]", agentKindBadgeTone(selected.kind))}
              >
                {agentKindLabel(selected.kind)}
              </Badge>
              <span className="truncate text-xs text-muted-foreground">@{selected.handle}</span>
            </div>
          </div>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px]">
          <span className="text-muted-foreground">Model</span>
          <strong className="truncate">{selected.model || "default"}</strong>
          <span className="text-muted-foreground">Effort</span>
          <strong className="truncate">{selected.effort || "default"}</strong>
        </div>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList className="mx-3 mt-3 grid w-auto grid-cols-4">
          <TabsTrigger value="settings" className="gap-1 text-xs">
            <Settings className="h-3.5 w-3.5" />
            Settings
          </TabsTrigger>
          <TabsTrigger value="channels" className="gap-1 text-xs">
            <Hash className="h-3.5 w-3.5" />
            Channels
          </TabsTrigger>
          <TabsTrigger value="files" className="gap-1 text-xs">
            <FolderOpen className="h-3.5 w-3.5" />
            Files
          </TabsTrigger>
          <TabsTrigger value="env" className="gap-1 text-xs">
            <Key className="h-3.5 w-3.5" />
            Env
          </TabsTrigger>
        </TabsList>

        <TabsContent value="settings" className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="space-y-4">
            <div className="grid gap-1.5">
              <Label htmlFor="agent-details-select" className="text-xs">
                Agent
              </Label>
              <Select
                id="agent-details-select"
                aria-label="Select agent"
                value={selected.id}
                onChange={(e) => {
                  setActiveAgentId(e.target.value);
                  onSelectAgentId?.(e.target.value);
                }}
              >
                {agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.name} (@{ag.handle})
                  </option>
                ))}
              </Select>
            </div>

            {supportsLimits ? (
              <AgentProviderLimitsView
                limits={limitsQuery.data}
                error={limitsQuery.error}
                isLoading={limitsQuery.isLoading}
                isFetching={limitsQuery.isFetching}
                onRefresh={refreshLimits}
              />
            ) : null}

            <AgentBasicForm
              agentId={selected.id}
              workspaces={workspaces}
              runtimes={runtimes}
              showHandle
              handleEditable
              {...draft}
              onNameChange={(v) => patchDraft("name", v)}
              onHandleChange={(v) => patchDraft("handle", v)}
              onDescriptionChange={(v) => patchDraft("description", v)}
              onKindChange={(v) => patchDraft("kind", v)}
              onModelChange={(v) => patchDraft("model", v)}
              onEffortChange={(v) => patchDraft("effort", v)}
              onDefaultWorkspaceIdChange={(v) => patchDraft("defaultWorkspaceId", v)}
              onEnabledChange={(v) => patchDraft("enabled", v)}
              onFastModeChange={(v) => patchDraft("fastMode", v)}
              onYoloModeChange={(v) => patchDraft("yoloMode", v)}
              onAvatarEmojiChange={(v) => patchDraft("avatarEmoji", v)}
              onAvatarColorChange={(v) => patchDraft("avatarColor", v)}
            />

            <AgentPromptSection
              systemPrompt={draft.systemPrompt}
              systemPromptMode={draft.systemPromptMode}
              onSystemPromptChange={(v) => patchDraft("systemPrompt", v)}
              onSystemPromptModeChange={(v) => patchDraft("systemPromptMode", v)}
            />

            {error ? (
              <p role="alert" className="text-xs font-medium text-destructive">
                {error}
              </p>
            ) : null}
            {status ? <p className="text-xs font-medium text-primary">{status}</p> : null}

            <div className="grid gap-2">
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={saving}
                onClick={() => void saveBasicSettings()}
              >
                <Save className="h-3.5 w-3.5" />
                Save
              </Button>
              {onOpenCreateAgent ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full"
                  onClick={onOpenCreateAgent}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Create new agent
                </Button>
              ) : null}
              {confirmDelete ? (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="flex-1"
                    disabled={saving}
                    onClick={() => void deleteSelected()}
                  >
                    Confirm delete
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="flex-1"
                    onClick={() => setConfirmDelete(false)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="w-full"
                  disabled={saving}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete agent
                </Button>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="channels" className="min-h-0 flex-1 overflow-y-auto p-3">
          <AgentChannelsTab
            channels={channelsQuery.data ?? []}
            isLoading={channelsQuery.isLoading}
            activeChannelId={channelId}
            onSelectChannel={(ch) => {
              selectChannel(ch.projectId, ch.id);
              onClose?.();
            }}
          />
        </TabsContent>

        <TabsContent value="files" className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
          {(() => {
            const configWs = workspaces.find((w) => w.id === selected.configWorkspaceId);
            if (WorkspaceBrowser) {
              return (
                <div
                  data-slot="agent-files"
                  data-testid="agent-config-files-browser"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border"
                >
                  <WorkspaceBrowser
                    key={`${selected.id}:${selected.configWorkspaceId}`}
                    token={token}
                    workspaceId={selected.configWorkspaceId}
                    workspacePath={configWs?.path}
                    initialPath={defaultAgentInstructionPath(selected.kind)}
                  />
                </div>
              );
            }
            return (
              <div
                data-testid="agent-config-files-fallback"
                className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
              >
                <p className="font-semibold text-foreground">Agent config workspace</p>
                <p className="mt-1 font-mono break-all">
                  {configWs?.path ?? selected.configWorkspaceId}
                </p>
                <p className="mt-2">
                  Enable the Workspace Files plugin to browse and edit agent config files.
                </p>
              </div>
            );
          })()}
        </TabsContent>

        <TabsContent value="env" className="min-h-0 flex-1 overflow-y-auto p-3">
          <AgentEnvTab key={selected.id} agent={selected} onSave={saveEnvPatch} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function AgentEnvTab({
  agent,
  onSave,
}: {
  agent: Agent;
  onSave: (patch: AgentEnvPatch) => Promise<void>;
}) {
  const { token, user, orgRole, orgId } = useAuthStore();
  const canRead = Boolean(
    token && user && orgId === agent.orgId && (orgRole === "owner" || orgRole === "admin"),
  );
  const env = useQuery({
    queryKey: ["agent-env", user?.id, orgId, agent.id],
    queryFn: ({ signal }) => createApiClient(() => token).agentEnv(agent.id, signal),
    enabled: canRead,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  if (!canRead) return <AgentEnvEditor env={agent.env} onSave={onSave} />;
  if (env.isError) {
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>Unable to load environment variables.</p>
        <Button type="button" size="sm" onClick={() => void env.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (env.isPending) return <p role="status">Loading environment variables…</p>;
  return (
    <AgentEnvEditor
      env={env.data}
      onSave={async (patch) => {
        await onSave(patch);
        await env.refetch();
      }}
    />
  );
}
