import type { Agent, SystemPromptMode, Workspace } from "@agentx/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { Button } from "../../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { AVATAR_COLORS, agentKindColor, getAgentAvatar, setAgentAvatar } from "../AgentAvatar.tsx";
import { AgentBasicForm } from "./AgentBasicForm.tsx";
import { AgentPromptSection } from "./AgentPromptSection.tsx";
import { agentProviderFromKind } from "./agentUtils.ts";

export interface AgentManagerModalProps {
  open: boolean;
  mode: "create" | "edit";
  agent?: Agent;
  workspaces: Workspace[];
  runtimes?: Array<{ kind: string; displayName: string }>;
  onOpenChange: (open: boolean) => void;
  onSaved?: (agent: Agent) => void;
  onDeleted?: (agentId: string) => void;
}

const emptyDraft = (defaultKind: string, defaultWsId: string) => ({
  name: "",
  handle: "",
  description: "",
  kind: defaultKind,
  model: "",
  effort: "",
  systemPrompt: "",
  systemPromptMode: "append" as SystemPromptMode,
  defaultWorkspaceId: defaultWsId,
  enabled: true,
  fastMode: false,
  yoloMode: false,
  avatarEmoji: "",
  avatarColor: AVATAR_COLORS[0] as string,
});

export function AgentManagerModal({
  open,
  mode,
  agent,
  workspaces,
  runtimes,
  onOpenChange,
  onSaved,
  onDeleted,
}: AgentManagerModalProps) {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [draft, setDraft] = useState(() => emptyDraft("claude", ""));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latestRef = useRef({ agent, workspaces, runtimes });
  latestRef.current = { agent, workspaces, runtimes };
  const agentId = agent?.id ?? null;

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmDelete(false);
    const { agent: currentAgent, workspaces: wsList, runtimes: rtList } = latestRef.current;
    if (mode === "edit" && agentId && currentAgent) {
      const av = getAgentAvatar(agentId);
      setDraft({
        name: currentAgent.name,
        handle: currentAgent.handle,
        description: currentAgent.description,
        kind: agentProviderFromKind(currentAgent.kind),
        model: currentAgent.model,
        effort: currentAgent.effort,
        systemPrompt: currentAgent.systemPrompt,
        systemPromptMode: currentAgent.systemPromptMode,
        defaultWorkspaceId: currentAgent.defaultWorkspaceId ?? "",
        enabled: currentAgent.flags.enabled,
        fastMode: currentAgent.flags.fastMode,
        yoloMode: currentAgent.flags.yoloMode,
        avatarEmoji: av?.emoji ?? "",
        avatarColor: av?.color ?? AVATAR_COLORS[0],
      });
    } else {
      setDraft(emptyDraft(rtList?.[0]?.kind ?? "claude", wsList[0]?.id ?? ""));
    }
  }, [open, mode, agentId]);

  function invalidateAgentQueries() {
    void queryClient.invalidateQueries({ queryKey: ["agents", userId, orgId] });
    void queryClient.invalidateQueries({ queryKey: ["channel-members"] });
    void queryClient.invalidateQueries({ queryKey: ["thread-members"] });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = draft.name.trim();
    const trimmedHandle = draft.handle.trim().toLowerCase();
    if (!trimmedName) return setError("Agent name is required");
    if (mode === "create" && !trimmedHandle) return setError("Agent handle is required");

    setPending(true);
    setError(null);
    try {
      let saved: Agent;
      const flags = { enabled: draft.enabled, fastMode: draft.fastMode, yoloMode: draft.yoloMode };
      if (mode === "create") {
        if (!orgId) throw new Error("No organization selected");
        let configWsId = workspaces[0]?.id;
        if (!configWsId) {
          configWsId = (await api.createWorkspace(orgId, { name: "Default", path: "/tmp" })).id;
        }
        const created = await api.createAgent(orgId, {
          kind: draft.kind,
          name: trimmedName,
          handle: trimmedHandle,
          configWorkspaceId: configWsId,
          defaultWorkspaceId: draft.defaultWorkspaceId || null,
          description: draft.description,
          systemPrompt: draft.systemPrompt,
        });
        const needsPatch =
          draft.model.trim() !== "" ||
          draft.effort.trim() !== "" ||
          draft.systemPromptMode !== "append" ||
          !draft.enabled ||
          draft.fastMode ||
          draft.yoloMode;
        saved = needsPatch
          ? await api.updateAgent(created.id, {
              model: draft.model.trim(),
              effort: draft.effort.trim(),
              systemPromptMode: draft.systemPromptMode,
              flags,
            })
          : created;
      } else {
        if (!agent) throw new Error("No agent selected");
        saved = await api.updateAgent(agent.id, {
          name: trimmedName,
          kind: draft.kind,
          description: draft.description,
          systemPrompt: draft.systemPrompt,
          systemPromptMode: draft.systemPromptMode,
          model: draft.model.trim(),
          effort: draft.effort.trim(),
          defaultWorkspaceId: draft.defaultWorkspaceId || null,
          flags,
        });
      }

      const trimmedEmoji = draft.avatarEmoji.trim();
      setAgentAvatar(
        saved.id,
        trimmedEmoji
          ? { emoji: trimmedEmoji, color: draft.avatarColor || agentKindColor(draft.kind) }
          : null,
      );
      invalidateAgentQueries();
      onSaved?.(saved);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save agent");
    } finally {
      setPending(false);
    }
  }

  async function handleDelete() {
    if (!agent) return;
    setPending(true);
    setError(null);
    try {
      await api.deleteAgent(agent.id);
      setAgentAvatar(agent.id, null);
      invalidateAgentQueries();
      onDeleted?.(agent.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete agent");
    } finally {
      setPending(false);
    }
  }

  const patchDraft = <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "Create agent" : "Edit agent"}</DialogTitle>
          <DialogDescription>
            {mode === "create"
              ? "Configure a new runtime agent and customize its prompt and avatar."
              : "Update agent runtime configuration, prompt behavior, or avatar."}
          </DialogDescription>
        </DialogHeader>

        <form
          id="agent-manager-form"
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="grid min-h-0 gap-4 overflow-y-auto pr-1"
        >
          <AgentBasicForm
            agentId={agent?.id}
            showHandle={mode === "create"}
            handleEditable={mode === "create"}
            workspaces={workspaces}
            runtimes={runtimes}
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
            <p role="alert" className="text-sm font-medium text-destructive">
              {error}
            </p>
          ) : null}
        </form>

        <DialogFooter className="gap-2 pt-2">
          {mode === "edit" && agent ? (
            confirmDelete ? (
              <div className="mr-auto flex items-center gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={pending}
                  onClick={() => void handleDelete()}
                >
                  Confirm delete
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                className="mr-auto text-destructive hover:text-destructive"
                disabled={pending}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="h-4 w-4" />
                Delete agent
              </Button>
            )
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" form="agent-manager-form" disabled={pending}>
            {mode === "create" ? "Create agent" : "Save agent"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
