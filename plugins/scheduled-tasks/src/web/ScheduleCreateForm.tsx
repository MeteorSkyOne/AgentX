import type { ProjectScheduleTargets, ScheduledTaskKind } from "../schema.ts";

export interface ScheduleCreateFormProps {
  name: string;
  kind: ScheduledTaskKind;
  schedule: string;
  timezone: string;
  channelId: string;
  prompt: string;
  command: string;
  postTitle: string;
  targets: ProjectScheduleTargets | null;
  availableChannels: Array<{ id: string; name: string; type: "text" | "forum" }>;
  onNameChange: (val: string) => void;
  onKindChange: (val: ScheduledTaskKind) => void;
  onScheduleChange: (val: string) => void;
  onTimezoneChange: (val: string) => void;
  onChannelIdChange: (val: string) => void;
  onPromptChange: (val: string) => void;
  onCommandChange: (val: string) => void;
  onPostTitleChange: (val: string) => void;
  onSubmit: () => void;
}

export function ScheduleCreateForm({
  name,
  kind,
  schedule,
  timezone,
  channelId,
  prompt,
  command,
  postTitle,
  targets,
  availableChannels,
  onNameChange,
  onKindChange,
  onScheduleChange,
  onTimezoneChange,
  onChannelIdChange,
  onPromptChange,
  onCommandChange,
  onPostTitleChange,
  onSubmit,
}: ScheduleCreateFormProps) {
  return (
    <form
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
        gap: 8,
        padding: 10,
        border: "1px solid #e5e7eb",
        borderRadius: 6,
      }}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <input
        aria-label="Task name"
        placeholder="Task name…"
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
      />
      <select
        aria-label="Task kind"
        value={kind}
        onChange={(e) => onKindChange(e.target.value as ScheduledTaskKind)}
      >
        <option value="agent_prompt">Agent Prompt</option>
        <option value="forum_post">Forum Post</option>
        {targets?.canManageShellTasks && targets.shellEnabled ? (
          <option value="shell_command">Shell Command</option>
        ) : null}
      </select>
      <input
        aria-label="Cron schedule"
        placeholder="0 9 * * *"
        value={schedule}
        onChange={(e) => onScheduleChange(e.target.value)}
      />
      <input
        aria-label="Timezone"
        placeholder="UTC"
        value={timezone}
        onChange={(e) => onTimezoneChange(e.target.value)}
      />
      {kind !== "shell_command" ? (
        <select
          aria-label="Target channel"
          value={channelId}
          onChange={(e) => onChannelIdChange(e.target.value)}
        >
          {availableChannels.map((ch) => (
            <option key={ch.id} value={ch.id}>
              #{ch.name}
            </option>
          ))}
        </select>
      ) : null}
      {kind === "forum_post" ? (
        <input
          aria-label="Post title template"
          placeholder="${task} · ${datetime}"
          value={postTitle}
          onChange={(e) => onPostTitleChange(e.target.value)}
        />
      ) : null}
      {kind === "shell_command" ? (
        <input
          aria-label="Shell command"
          placeholder="echo hello"
          value={command}
          onChange={(e) => onCommandChange(e.target.value)}
          style={{ gridColumn: "1 / -1" }}
        />
      ) : (
        <input
          aria-label="Task prompt"
          placeholder="Prompt for agent…"
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          style={{ gridColumn: "1 / -1" }}
        />
      )}
      <button type="submit">Add schedule</button>
    </form>
  );
}
