import { useState } from "react";
import type { ScheduledTask } from "../schema.ts";
import { ScheduleCreateForm } from "./ScheduleCreateForm.tsx";
import { ScheduleEditDialog } from "./ScheduleEditDialog.tsx";
import { ScheduleTaskList } from "./ScheduleTaskList.tsx";
import { TaskHistoryPanel } from "./TaskHistoryPanel.tsx";
import { useScheduledTasksController } from "./useScheduledTasksController.ts";

export interface ScheduledTasksViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function ScheduledTasksView({ token, projectId }: ScheduledTasksViewProps) {
  const ctrl = useScheduledTasksController(token, projectId);
  const [editingTask, setEditingTask] = useState<ScheduledTask | null>(null);

  if (!projectId) {
    return (
      <div data-testid="scheduled-tasks-view" className="p-6 text-sm text-muted-foreground">
        Select a project to view scheduled tasks.
      </div>
    );
  }

  const selectedHistoryTask = ctrl.tasks.find((t) => t.id === ctrl.history.selectedTaskId) ?? null;

  return (
    <div
      data-testid="scheduled-tasks-view"
      className="mx-auto flex h-full w-full max-w-5xl flex-col gap-4 overflow-y-auto p-4 md:p-6"
    >
      <div>
        <h2 className="font-display text-xl font-bold tracking-tight text-foreground">
          Scheduled Tasks
        </h2>
        <div data-testid="schedules-summary" className="text-xs text-muted-foreground">
          {ctrl.tasks.length} task(s) · {ctrl.tasks.filter((t) => t.enabled).length} enabled
        </div>
      </div>

      {ctrl.errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {ctrl.errorMessage}
        </div>
      ) : null}

      <ScheduleCreateForm
        name={ctrl.name}
        kind={ctrl.kind}
        enabled={ctrl.enabled}
        schedule={ctrl.schedule}
        timezone={ctrl.timezone}
        conversationType={ctrl.conversationType}
        channelId={ctrl.channelId}
        threadId={ctrl.threadId}
        agentId={ctrl.agentId}
        workspaceId={ctrl.workspaceId}
        prompt={ctrl.prompt}
        command={ctrl.command}
        postTitle={ctrl.postTitle}
        freshContext={ctrl.freshContext}
        notify={ctrl.notify}
        timeoutSeconds={ctrl.timeoutSeconds}
        targets={ctrl.targets}
        availableChannels={ctrl.availableChannels}
        availableThreads={ctrl.availableThreads}
        onNameChange={ctrl.setName}
        onKindChange={ctrl.setKind}
        onEnabledChange={ctrl.setEnabled}
        onScheduleChange={ctrl.setSchedule}
        onTimezoneChange={ctrl.setTimezone}
        onConversationTypeChange={ctrl.setConversationType}
        onChannelIdChange={ctrl.setChannelId}
        onThreadIdChange={ctrl.setThreadId}
        onAgentIdChange={ctrl.setAgentId}
        onWorkspaceIdChange={ctrl.setWorkspaceId}
        onPromptChange={ctrl.setPrompt}
        onCommandChange={ctrl.setCommand}
        onPostTitleChange={ctrl.setPostTitle}
        onFreshContextChange={ctrl.setFreshContext}
        onNotifyChange={ctrl.setNotify}
        onTimeoutSecondsChange={ctrl.setTimeoutSeconds}
        onSubmit={ctrl.handleCreate}
      />

      {ctrl.loading && ctrl.tasks.length === 0 ? (
        <div className="text-sm text-muted-foreground">Loading scheduled tasks…</div>
      ) : ctrl.tasks.length === 0 ? (
        <div className="rounded-xl border-2 border-dashed border-border bg-card/50 p-6 text-center text-sm text-muted-foreground">
          No scheduled tasks yet. Create your first schedule above.
        </div>
      ) : (
        <ScheduleTaskList
          tasks={ctrl.tasks}
          onRunNow={ctrl.handleRunNow}
          onSelectHistory={(task) => ctrl.history.openHistory(task.id)}
          onEdit={setEditingTask}
          onToggleEnabled={ctrl.handleToggleEnabled}
          onDelete={ctrl.handleDelete}
        />
      )}

      {selectedHistoryTask ? (
        <TaskHistoryPanel
          taskId={selectedHistoryTask.id}
          taskName={selectedHistoryTask.name}
          task={selectedHistoryTask}
          projectId={projectId}
          availableThreads={ctrl.availableThreads}
          runs={ctrl.history.runs}
          loading={ctrl.history.runsLoading}
          error={ctrl.history.runsError}
          onRefresh={() => void ctrl.history.fetchRunsNow(selectedHistoryTask.id)}
          onClose={ctrl.history.resetHistory}
        />
      ) : null}

      <ScheduleEditDialog
        task={editingTask}
        targets={ctrl.targets}
        availableThreads={ctrl.availableThreads}
        onClose={() => setEditingTask(null)}
        onSave={ctrl.handleUpdateTask}
      />
    </div>
  );
}
