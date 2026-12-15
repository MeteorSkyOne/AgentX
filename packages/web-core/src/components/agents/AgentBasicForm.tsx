import type { Workspace } from "@agentx/protocol";
import { cn } from "../../ui/cn.ts";
import { Input } from "../../ui/input.tsx";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";
import { Switch } from "../../ui/switch.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { AgentAvatar, AVATAR_COLORS } from "../AgentAvatar.tsx";
import {
  AGENT_RUNTIME_OPTIONS,
  agentEffortOptions,
  agentKindFromProviderPersistent,
  agentKindSupportsFastMode,
  agentPersistentFromKind,
  agentProviderFromKind,
  agentProviderHasPersistentToggle,
  formatWorkspaceLabel,
} from "./agentUtils.ts";

export interface AgentBasicFormProps {
  agentId?: string;
  name: string;
  handle?: string;
  showHandle?: boolean;
  handleEditable?: boolean;
  description: string;
  kind: string;
  model: string;
  effort: string;
  defaultWorkspaceId: string;
  workspaces: Workspace[];
  runtimes?: Array<{ kind: string; displayName: string }>;
  enabled: boolean;
  fastMode: boolean;
  yoloMode: boolean;
  avatarEmoji: string;
  avatarColor: string;
  onNameChange: (v: string) => void;
  onHandleChange?: (v: string) => void;
  onDescriptionChange: (v: string) => void;
  onKindChange: (v: string) => void;
  onModelChange: (v: string) => void;
  onEffortChange: (v: string) => void;
  onDefaultWorkspaceIdChange: (v: string) => void;
  onEnabledChange: (v: boolean) => void;
  onFastModeChange: (v: boolean) => void;
  onYoloModeChange: (v: boolean) => void;
  onAvatarEmojiChange: (v: string) => void;
  onAvatarColorChange: (v: string) => void;
}

export function AgentBasicForm(props: AgentBasicFormProps) {
  const provider = agentProviderFromKind(props.kind);
  const persistent = agentPersistentFromKind(props.kind);
  const runtimeChoices =
    props.runtimes && props.runtimes.length > 0
      ? props.runtimes.map((rt) => ({ value: rt.kind, label: rt.displayName || rt.kind }))
      : AGENT_RUNTIME_OPTIONS;
  const effortChoices = agentEffortOptions(props.kind);

  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <Label htmlFor="agent-basic-name" className="text-xs">
          Name
        </Label>
        <Input
          id="agent-basic-name"
          aria-label="Agent name"
          value={props.name}
          onChange={(e) => props.onNameChange(e.target.value)}
          placeholder="e.g. Claude Architect"
        />
      </div>

      {props.showHandle && props.onHandleChange ? (
        <div className="grid gap-1.5">
          <Label htmlFor="agent-basic-handle" className="text-xs">
            Handle
          </Label>
          <Input
            id="agent-basic-handle"
            aria-label="Agent handle"
            value={props.handle ?? ""}
            disabled={!props.handleEditable}
            onChange={(e) => props.onHandleChange?.(e.target.value)}
            placeholder="e.g. architect"
          />
        </div>
      ) : null}

      <div className="grid gap-1.5">
        <Label htmlFor="agent-basic-desc" className="text-xs">
          Description
        </Label>
        <Textarea
          id="agent-basic-desc"
          aria-label="Agent description"
          rows={2}
          value={props.description}
          onChange={(e) => props.onDescriptionChange(e.target.value)}
          placeholder="Optional role summary"
        />
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <div className="grid gap-1.5">
          <Label htmlFor="agent-basic-kind" className="text-xs">
            Runtime
          </Label>
          <Select
            id="agent-basic-kind"
            aria-label="Agent runtime"
            value={provider}
            onChange={(e) =>
              props.onKindChange(agentKindFromProviderPersistent(e.target.value, persistent))
            }
          >
            {runtimeChoices.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="agent-basic-model" className="text-xs">
            Model
          </Label>
          <Input
            id="agent-basic-model"
            aria-label="Agent model"
            value={props.model}
            onChange={(e) => props.onModelChange(e.target.value)}
            placeholder="Default model"
          />
        </div>
      </div>

      {agentProviderHasPersistentToggle(provider) ? (
        <label
          htmlFor="agent-basic-persistent"
          className="flex items-center justify-between rounded-xl border-2 border-border bg-muted/30 px-3 py-2 text-xs font-semibold"
        >
          <span>Persistent process</span>
          <Switch
            id="agent-basic-persistent"
            checked={persistent}
            aria-label="Agent persistent process"
            onCheckedChange={(checked) =>
              props.onKindChange(agentKindFromProviderPersistent(provider, checked))
            }
          />
        </label>
      ) : null}

      <div className="grid grid-cols-2 gap-2.5">
        <div className="grid gap-1.5">
          <Label htmlFor="agent-basic-effort" className="text-xs">
            Effort
          </Label>
          <Input
            id="agent-basic-effort"
            aria-label="Agent effort"
            list="agent-effort-suggestions"
            value={props.effort}
            onChange={(e) => props.onEffortChange(e.target.value)}
            placeholder="default"
            autoComplete="off"
          />
          <datalist id="agent-effort-suggestions">
            {effortChoices.map((opt) => (
              <option key={opt} value={opt} />
            ))}
          </datalist>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="agent-basic-workspace" className="text-xs">
            Default workspace
          </Label>
          <Select
            id="agent-basic-workspace"
            aria-label="Default workspace"
            value={props.defaultWorkspaceId}
            onChange={(e) => props.onDefaultWorkspaceIdChange(e.target.value)}
          >
            <option value="">Inherit project workspace</option>
            {props.workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {formatWorkspaceLabel(ws)}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="grid gap-2">
        <label
          htmlFor="agent-basic-enabled"
          className="flex items-center justify-between rounded-xl border-2 border-border bg-muted/30 px-3 py-2 text-xs font-semibold"
        >
          <span>Enabled</span>
          <Switch
            id="agent-basic-enabled"
            checked={props.enabled}
            aria-label="Agent enabled"
            onCheckedChange={props.onEnabledChange}
          />
        </label>
        {agentKindSupportsFastMode(props.kind) ? (
          <label
            htmlFor="agent-basic-fast"
            className="flex items-center justify-between rounded-xl border-2 border-border bg-muted/30 px-3 py-2 text-xs font-semibold"
          >
            <span>Fast mode</span>
            <Switch
              id="agent-basic-fast"
              checked={props.fastMode}
              aria-label="Agent fast mode"
              onCheckedChange={props.onFastModeChange}
            />
          </label>
        ) : null}
        <label
          htmlFor="agent-basic-yolo"
          className="flex items-center justify-between rounded-xl border-2 border-border bg-muted/30 px-3 py-2 text-xs font-semibold"
        >
          <span>YOLO mode</span>
          <Switch
            id="agent-basic-yolo"
            checked={props.yoloMode}
            aria-label="Agent YOLO mode"
            onCheckedChange={props.onYoloModeChange}
          />
        </label>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor="agent-basic-avatar" className="text-xs">
          Avatar
        </Label>
        <div className="flex items-center gap-2.5">
          <AgentAvatar agentID={props.agentId ?? "preview"} kind={props.kind} size="md" />
          <Input
            id="agent-basic-avatar"
            aria-label="Agent avatar"
            value={props.avatarEmoji}
            onChange={(e) => props.onAvatarEmojiChange(e.target.value)}
            placeholder="Emoji (e.g. 🤖)"
            className="flex-1"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {AVATAR_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Avatar color ${c}`}
              onClick={() => props.onAvatarColorChange(c)}
              className={cn(
                "h-6 w-6 rounded-full border-2 transition-all",
                c,
                props.avatarColor === c
                  ? "scale-110 border-foreground ring-2 ring-ring/40"
                  : "border-transparent opacity-70 hover:opacity-100",
              )}
            />
          ))}
          {props.avatarEmoji ? (
            <button
              type="button"
              onClick={() => {
                props.onAvatarEmojiChange("");
                props.onAvatarColorChange("");
              }}
              className="h-6 rounded-full border border-border px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              Reset
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
