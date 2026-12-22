import type { Agent, AgentEnvPatch, SystemPromptMode } from "@agentx/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { agentKindColor, getAgentAvatar, setAgentAvatar } from "../AgentAvatar.tsx";
import { agentProviderFromKind, isProviderLimitAgent } from "./agentUtils.ts";

export interface AgentDraftState {
  name: string;
  handle: string;
  description: string;
  kind: string;
  model: string;
  effort: string;
  systemPrompt: string;
  systemPromptMode: SystemPromptMode;
  defaultWorkspaceId: string;
  enabled: boolean;
  fastMode: boolean;
  yoloMode: boolean;
  avatarEmoji: string;
  avatarColor: string;
}

const initialDraft = (): AgentDraftState => ({
  name: "",
  handle: "",
  description: "",
  kind: "claude",
  model: "",
  effort: "",
  systemPrompt: "",
  systemPromptMode: "append",
  defaultWorkspaceId: "",
  enabled: true,
  fastMode: false,
  yoloMode: false,
  avatarEmoji: "",
  avatarColor: "",
});

export function useAgentDetails(agents: Agent[], selectedAgentId?: string | null) {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [activeAgentId, setActiveAgentId] = useState(selectedAgentId ?? agents[0]?.id ?? "");
  const [draft, setDraft] = useState<AgentDraftState>(initialDraft);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const forceNextLimitsFetch = useRef(false);

  useEffect(() => {
    if (selectedAgentId) setActiveAgentId(selectedAgentId);
  }, [selectedAgentId]);

  const selected = agents.find((a) => a.id === activeAgentId) ?? agents[0];
  const resolvedId = selected?.id ?? "";

  useEffect(() => {
    if (!selected) return;
    const av = getAgentAvatar(selected.id);
    setActiveAgentId(selected.id);
    setDraft({
      name: selected.name,
      handle: selected.handle,
      description: selected.description,
      kind: agentProviderFromKind(selected.kind),
      model: selected.model,
      effort: selected.effort,
      systemPrompt: selected.systemPrompt,
      systemPromptMode: selected.systemPromptMode,
      defaultWorkspaceId: selected.defaultWorkspaceId ?? "",
      enabled: selected.flags.enabled,
      fastMode: selected.flags.fastMode,
      yoloMode: selected.flags.yoloMode,
      avatarEmoji: av?.emoji ?? "",
      avatarColor: av?.color ?? "",
    });
    setConfirmDelete(false);
    setError(null);
    setStatus(null);
  }, [selected]);

  const supportsLimits = isProviderLimitAgent(selected?.kind);
  const limitsQuery = useQuery({
    queryKey: ["agent-limits", userId, resolvedId],
    enabled: Boolean(token && userId && resolvedId && supportsLimits),
    queryFn: () => {
      const force = forceNextLimitsFetch.current;
      forceNextLimitsFetch.current = false;
      return api.agentLimits(resolvedId, force ? { force: true } : undefined);
    },
    refetchInterval: supportsLimits ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
  const refreshLimits = () => {
    forceNextLimitsFetch.current = true;
    return limitsQuery.refetch();
  };
  const channelsQuery = useQuery({
    queryKey: ["agent-channels", userId, resolvedId],
    enabled: Boolean(token && userId && resolvedId),
    queryFn: () => api.agentChannels(resolvedId),
  });

  function invalidateAgents() {
    void queryClient.invalidateQueries({ queryKey: ["agents", userId, orgId] });
    void queryClient.invalidateQueries({ queryKey: ["channel-members"] });
    void queryClient.invalidateQueries({ queryKey: ["thread-members"] });
  }

  async function saveBasicSettings() {
    if (!selected) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const nextHandle = draft.handle.trim();
      await api.updateAgent(selected.id, {
        name: draft.name.trim() || selected.name,
        ...(nextHandle && nextHandle !== selected.handle ? { handle: nextHandle } : {}),
        description: draft.description,
        kind: draft.kind,
        model: draft.model.trim(),
        effort: draft.effort.trim(),
        systemPrompt: draft.systemPrompt,
        systemPromptMode: draft.systemPromptMode,
        defaultWorkspaceId: draft.defaultWorkspaceId || null,
        flags: { enabled: draft.enabled, fastMode: draft.fastMode, yoloMode: draft.yoloMode },
      });
      setAgentAvatar(
        selected.id,
        draft.avatarEmoji.trim()
          ? {
              emoji: draft.avatarEmoji.trim(),
              color: draft.avatarColor || agentKindColor(draft.kind),
            }
          : null,
      );
      invalidateAgents();
      void queryClient.invalidateQueries({ queryKey: ["agent-limits", userId, selected.id] });
      setStatus("Saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save agent");
    } finally {
      setSaving(false);
    }
  }

  async function saveEnvPatch(envPatch: AgentEnvPatch) {
    if (!selected) return;
    await api.updateAgent(selected.id, { envPatch });
    invalidateAgents();
  }

  async function deleteSelected() {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await api.deleteAgent(selected.id);
      setAgentAvatar(selected.id, null);
      invalidateAgents();
      setConfirmDelete(false);
      setActiveAgentId("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete agent");
    } finally {
      setSaving(false);
    }
  }

  const patchDraft = <K extends keyof AgentDraftState>(key: K, value: AgentDraftState[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  return {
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
  };
}
