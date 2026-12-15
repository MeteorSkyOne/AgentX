import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  Switch,
  Textarea,
} from "@agentx/web-core/ui";
import { useEffect, useState } from "react";
import type { ProjectScheduleTargets, ScheduledTask, UpdateScheduledTaskInput } from "../schema.ts";
import { CRON_PRESETS } from "./ScheduleCreateForm.tsx";

export interface ScheduleEditDialogProps {
  task: ScheduledTask | null;
  targets: ProjectScheduleTargets | null;
  onClose: () => void;
  onSave: (taskId: string, patch: UpdateScheduledTaskInput) => void;
}

export function ScheduleEditDialog({ task, targets, onClose, onSave }: ScheduleEditDialogProps) {
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [channelId, setChannelId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [postTitle, setPostTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [freshContext, setFreshContext] = useState(false);
  const [notify, setNotify] = useState(true);

  useEffect(() => {
    if (!task) return;
    setName(task.name);
    setSchedule(task.schedule);
    setTimezone(task.timezone);
    setChannelId(task.conversationId ?? "");
    setAgentId(task.agentId ?? "");
    setWorkspaceId(task.workspaceId ?? "");
    setPostTitle(task.postTitle);
    setPrompt(task.prompt);
    setCommand(task.command);
    setFreshContext(task.freshContext);
    setNotify(task.notify);
  }, [task]);

  if (!task) return null;

  const channels = (targets?.channels ?? []).filter((ch) =>
    task.kind === "forum_post" ? ch.type === "forum" : ch.type === "text",
  );

  return (
    <Dialog
      open={Boolean(task)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent data-testid="schedule-edit-dialog" className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Edit Scheduled Task</DialogTitle>
          <DialogDescription>
            Update schedule expression, timezone, target, or execution options.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || !schedule.trim()) return;
            onSave(task.id, {
              name: name.trim(),
              schedule: schedule.trim(),
              timezone: timezone.trim() || "UTC",
              conversationType: task.kind === "shell_command" ? null : "channel",
              conversationId: task.kind === "shell_command" ? null : channelId || null,
              agentId: task.kind === "shell_command" ? null : agentId || null,
              workspaceId: workspaceId || null,
              prompt: task.kind === "shell_command" ? "" : prompt,
              command: task.kind === "shell_command" ? command : "",
              postTitle: task.kind === "forum_post" ? postTitle : "",
              freshContext,
              notify,
            });
            onClose();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="sched-edit-name">Edit task name</Label>
            <Input
              id="sched-edit-name"
              aria-label="Edit task name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-cron">Edit cron schedule</Label>
              <Input
                id="sched-edit-cron"
                aria-label="Edit cron schedule"
                value={schedule}
                onChange={(e) => setSchedule(e.target.value)}
                className="font-mono text-xs"
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-tz">Edit timezone</Label>
              <Input
                id="sched-edit-tz"
                aria-label="Edit timezone"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {CRON_PRESETS.map((preset) => (
              <Button
                key={preset.expr}
                type="button"
                variant={schedule === preset.expr ? "secondary" : "outline"}
                size="sm"
                onClick={() => setSchedule(preset.expr)}
                className="h-7 px-2 text-xs"
              >
                {preset.label}
              </Button>
            ))}
          </div>

          {task.kind !== "shell_command" && channels.length > 0 ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-channel">Edit target channel</Label>
              <Select
                id="sched-edit-channel"
                aria-label="Edit target channel"
                value={channelId}
                onChange={(e) => setChannelId(e.target.value)}
              >
                {channels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    #{ch.name}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}

          {task.kind !== "shell_command" && (targets?.agents.length ?? 0) > 0 ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-agent">Edit target agent</Label>
              <Select
                id="sched-edit-agent"
                aria-label="Edit target agent"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
              >
                <option value="">Default channel agent</option>
                {targets?.agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    @{ag.handle} ({ag.name})
                  </option>
                ))}
              </Select>
            </div>
          ) : null}

          {(targets?.workspaces.length ?? 0) > 0 ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-ws">Edit workspace</Label>
              <Select
                id="sched-edit-ws"
                aria-label="Edit workspace"
                value={workspaceId}
                onChange={(e) => setWorkspaceId(e.target.value)}
              >
                <option value="">Project default workspace</option>
                {targets?.workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}

          {task.kind === "forum_post" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-post-title">Edit post title template</Label>
              <Input
                id="sched-edit-post-title"
                aria-label="Edit post title template"
                value={postTitle}
                onChange={(e) => setPostTitle(e.target.value)}
              />
            </div>
          ) : null}

          {task.kind === "shell_command" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-cmd">Edit shell command</Label>
              <Textarea
                id="sched-edit-cmd"
                aria-label="Edit shell command"
                rows={3}
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-prompt">Edit task prompt</Label>
              <Textarea
                id="sched-edit-prompt"
                aria-label="Edit task prompt"
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <Switch
                id="sched-edit-fresh"
                checked={freshContext}
                onCheckedChange={setFreshContext}
              />
              <Label htmlFor="sched-edit-fresh" className="text-xs">
                Fresh context
              </Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch id="sched-edit-notify" checked={notify} onCheckedChange={setNotify} />
              <Label htmlFor="sched-edit-notify" className="text-xs">
                Notify on completion
              </Label>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || !schedule.trim()}>
              Save schedule
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
