import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  Switch,
} from "@agentx/web-core/ui";
import { Clock, Plus } from "lucide-react";
import type { ProjectScheduleTargets, ScheduledTaskKind } from "../schema.ts";

export const CRON_PRESETS = [
  { label: "Every 15m", expr: "*/15 * * * *" },
  { label: "Every hour", expr: "0 * * * *" },
  { label: "Daily 9am", expr: "0 9 * * *" },
  { label: "Weekdays 9am", expr: "0 9 * * 1-5" },
] as const;

export const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Shanghai",
  "Asia/Tokyo",
] as const;

export interface ScheduleCreateFormProps {
  name: string;
  kind: ScheduledTaskKind;
  schedule: string;
  timezone: string;
  channelId: string;
  agentId: string;
  workspaceId: string;
  prompt: string;
  command: string;
  postTitle: string;
  freshContext: boolean;
  notify: boolean;
  targets: ProjectScheduleTargets | null;
  availableChannels: Array<{ id: string; name: string; type: "text" | "forum" }>;
  onNameChange: (val: string) => void;
  onKindChange: (val: ScheduledTaskKind) => void;
  onScheduleChange: (val: string) => void;
  onTimezoneChange: (val: string) => void;
  onChannelIdChange: (val: string) => void;
  onAgentIdChange: (val: string) => void;
  onWorkspaceIdChange: (val: string) => void;
  onPromptChange: (val: string) => void;
  onCommandChange: (val: string) => void;
  onPostTitleChange: (val: string) => void;
  onFreshContextChange: (val: boolean) => void;
  onNotifyChange: (val: boolean) => void;
  onSubmit: () => void;
}

export function ScheduleCreateForm({
  name,
  kind,
  schedule,
  timezone,
  channelId,
  agentId,
  workspaceId,
  prompt,
  command,
  postTitle,
  freshContext,
  notify,
  targets,
  availableChannels,
  onNameChange,
  onKindChange,
  onScheduleChange,
  onTimezoneChange,
  onChannelIdChange,
  onAgentIdChange,
  onWorkspaceIdChange,
  onPromptChange,
  onCommandChange,
  onPostTitleChange,
  onFreshContextChange,
  onNotifyChange,
  onSubmit,
}: ScheduleCreateFormProps) {
  return (
    <Card className="p-4">
      <CardHeader className="pb-1">
        <CardTitle className="flex items-center gap-2 text-base">
          <Clock className="size-4 text-primary" />
          New Schedule
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <Input
              aria-label="Task name"
              placeholder="Task name…"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
            />
            <Select
              aria-label="Task kind"
              value={kind}
              onChange={(e) => onKindChange(e.target.value as ScheduledTaskKind)}
            >
              <option value="agent_prompt">Agent Prompt</option>
              <option value="forum_post">Forum Post</option>
              {targets?.canManageShellTasks && targets.shellEnabled ? (
                <option value="shell_command">Shell Command</option>
              ) : null}
            </Select>
            <Input
              aria-label="Cron schedule"
              placeholder="0 9 * * *"
              value={schedule}
              onChange={(e) => onScheduleChange(e.target.value)}
              className="font-mono text-xs"
            />
            <Input
              aria-label="Timezone"
              list="scheduled-tasks-tz-list"
              placeholder="UTC"
              value={timezone}
              onChange={(e) => onTimezoneChange(e.target.value)}
            />
          </div>

          <datalist id="scheduled-tasks-tz-list">
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Presets:</span>
            {CRON_PRESETS.map((preset) => (
              <Button
                key={preset.expr}
                type="button"
                variant={schedule === preset.expr ? "secondary" : "outline"}
                size="sm"
                onClick={() => onScheduleChange(preset.expr)}
                className="h-7 px-2.5 text-xs"
              >
                {preset.label}
              </Button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {kind !== "shell_command" ? (
              <Select
                aria-label="Target channel"
                value={channelId}
                onChange={(e) => onChannelIdChange(e.target.value)}
              >
                {availableChannels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    #{ch.name}
                  </option>
                ))}
              </Select>
            ) : null}
            {kind !== "shell_command" && (targets?.agents.length ?? 0) > 0 ? (
              <Select
                aria-label="Target agent"
                value={agentId}
                onChange={(e) => onAgentIdChange(e.target.value)}
              >
                <option value="">Default channel agent</option>
                {targets?.agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    @{ag.handle} ({ag.name})
                  </option>
                ))}
              </Select>
            ) : null}
            {(targets?.workspaces.length ?? 0) > 0 ? (
              <Select
                aria-label="Workspace"
                value={workspaceId}
                onChange={(e) => onWorkspaceIdChange(e.target.value)}
              >
                <option value="">Project default workspace</option>
                {targets?.workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </Select>
            ) : null}
          </div>

          {kind === "forum_post" ? (
            <Input
              aria-label="Post title template"
              placeholder="${task} · ${datetime}"
              value={postTitle}
              onChange={(e) => onPostTitleChange(e.target.value)}
            />
          ) : null}

          {kind === "shell_command" ? (
            <Input
              aria-label="Shell command"
              placeholder="echo hello"
              value={command}
              onChange={(e) => onCommandChange(e.target.value)}
              className="font-mono text-xs"
            />
          ) : (
            <Input
              aria-label="Task prompt"
              placeholder="Prompt for agent…"
              value={prompt}
              onChange={(e) => onPromptChange(e.target.value)}
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <Switch
                  id="sched-create-fresh"
                  aria-label="Fresh context"
                  checked={freshContext}
                  onCheckedChange={onFreshContextChange}
                />
                <Label htmlFor="sched-create-fresh" className="text-xs">
                  Fresh context
                </Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  id="sched-create-notify"
                  aria-label="Notify on completion"
                  checked={notify}
                  onCheckedChange={onNotifyChange}
                />
                <Label htmlFor="sched-create-notify" className="text-xs">
                  Notify on completion
                </Label>
              </div>
            </div>

            <Button type="submit" size="sm">
              <Plus className="size-4" />
              Add schedule
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
