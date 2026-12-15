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
import {
  DEFAULT_TASK_TIMEOUT_SECONDS,
  type ProjectScheduleTargets,
  type ScheduledTask,
  type ScheduledTaskConversationType,
  type UpdateScheduledTaskInput,
} from "../schema.ts";
import { CRON_PRESETS } from "./ScheduleCreateForm.tsx";
import type { ScheduleThreadOption } from "./useScheduledTasksController.ts";
import { parseTimeoutSeconds } from "./useScheduledTasksMutations.ts";

export interface ScheduleEditDialogProps {
  task: ScheduledTask | null;
  targets: ProjectScheduleTargets | null;
  availableThreads?: ScheduleThreadOption[];
  onClose: () => void;
  onSave: (taskId: string, patch: UpdateScheduledTaskInput) => void;
}

export function ScheduleEditDialog({
  task,
  targets,
  availableThreads = [],
  onClose,
  onSave,
}: ScheduleEditDialogProps) {
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [schedule, setSchedule] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [conversationType, setConversationType] =
    useState<ScheduledTaskConversationType>("channel");
  const [channelId, setChannelId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [postTitle, setPostTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [freshContext, setFreshContext] = useState(false);
  const [notify, setNotify] = useState(true);
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(DEFAULT_TASK_TIMEOUT_SECONDS));

  useEffect(() => {
    if (!task) return;
    setName(task.name);
    setEnabled(task.enabled);
    setSchedule(task.schedule);
    setTimezone(task.timezone);
    const convType: ScheduledTaskConversationType =
      task.conversationType === "thread" ? "thread" : "channel";
    setConversationType(convType);
    setChannelId(convType === "channel" ? (task.conversationId ?? "") : "");
    setThreadId(convType === "thread" ? (task.conversationId ?? "") : "");
    setAgentId(task.agentId ?? "");
    setWorkspaceId(task.workspaceId ?? "");
    setPostTitle(task.postTitle);
    setPrompt(task.prompt);
    setCommand(task.command);
    setFreshContext(task.freshContext);
    setNotify(task.notify);
    setTimeoutSeconds(String(task.timeoutSeconds ?? DEFAULT_TASK_TIMEOUT_SECONDS));
  }, [task]);

  if (!task) return null;

  const channels = (targets?.channels ?? []).filter((ch) =>
    task.kind === "forum_post" ? ch.type === "forum" : ch.type === "text",
  );
  const effectiveConvType: ScheduledTaskConversationType | null =
    task.kind === "shell_command"
      ? null
      : task.kind === "agent_prompt" && conversationType === "thread"
        ? "thread"
        : "channel";
  const resolvedChannelId = channelId || channels[0]?.id || "";
  const resolvedThreadId = threadId || availableThreads[0]?.id || "";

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
              enabled,
              schedule: schedule.trim(),
              timezone: timezone.trim() || "UTC",
              conversationType: effectiveConvType,
              conversationId:
                effectiveConvType === null
                  ? null
                  : effectiveConvType === "thread"
                    ? resolvedThreadId.trim() || null
                    : resolvedChannelId || null,
              agentId: task.kind === "shell_command" ? null : agentId || null,
              workspaceId: workspaceId || null,
              prompt: task.kind === "shell_command" ? "" : prompt,
              command: task.kind === "shell_command" ? command : "",
              postTitle: task.kind === "forum_post" ? postTitle : "",
              freshContext,
              notify,
              timeoutSeconds: parseTimeoutSeconds(timeoutSeconds),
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

          {task.kind === "agent_prompt" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-conv-type">Edit target type</Label>
              <Select
                id="sched-edit-conv-type"
                aria-label="Edit target type"
                value={conversationType}
                onChange={(e) =>
                  setConversationType(e.target.value as ScheduledTaskConversationType)
                }
              >
                <option value="channel">Channel</option>
                <option value="thread">Forum post</option>
              </Select>
            </div>
          ) : null}

          {effectiveConvType === "channel" && channels.length > 0 ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-channel">Edit target channel</Label>
              <Select
                id="sched-edit-channel"
                aria-label="Edit target channel"
                value={resolvedChannelId}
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

          {effectiveConvType === "thread" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="sched-edit-thread">Edit target post</Label>
              {availableThreads.length > 0 ? (
                <Select
                  id="sched-edit-thread"
                  aria-label="Edit target post"
                  value={resolvedThreadId}
                  onChange={(e) => setThreadId(e.target.value)}
                >
                  {availableThreads.map((thr) => (
                    <option key={thr.id} value={thr.id}>
                      #{thr.channelName} / {thr.title}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  id="sched-edit-thread"
                  aria-label="Edit target post"
                  value={threadId}
                  onChange={(e) => setThreadId(e.target.value)}
                  placeholder="Thread ID…"
                />
              )}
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
                id="sched-edit-enabled"
                aria-label="Edit enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
              />
              <Label htmlFor="sched-edit-enabled" className="text-xs">
                Enabled
              </Label>
            </div>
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
            <div className="flex items-center gap-2">
              <Label htmlFor="sched-edit-timeout" className="text-xs">
                Timeout (s)
              </Label>
              <Input
                id="sched-edit-timeout"
                aria-label="Edit timeout seconds"
                type="number"
                min={1}
                max={86400}
                value={timeoutSeconds}
                onChange={(e) => setTimeoutSeconds(e.target.value)}
                className="h-8 w-24 font-mono text-xs"
              />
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
