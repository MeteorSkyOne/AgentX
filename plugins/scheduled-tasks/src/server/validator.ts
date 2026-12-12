import type { ChatServiceContract, Project } from "@agentx/plugin-sdk";
import {
  DEFAULT_TASK_TIMEOUT_SECONDS,
  MAX_TASK_TIMEOUT_SECONDS,
  type ScheduledTaskConversationType,
  type ScheduledTaskKind,
} from "../schema.ts";
import { nextCronRunMs, normalizeTimezone, renderPostTitle } from "./cron.ts";
import { ScheduledTaskError } from "./errors.ts";
import type { NewScheduledTaskRecord } from "./store.ts";

export interface RawTaskDraft {
  name: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  schedule: string;
  timezone: string;
  conversationType: ScheduledTaskConversationType | null;
  conversationId: string | null;
  agentId: string | null;
  workspaceId: string | null;
  prompt: string;
  command: string;
  postTitle: string;
  freshContext: boolean;
  notify: boolean;
  timeoutSeconds: number;
  createdBy: string;
}

export function isAgentEnabled(flags?: Record<string, unknown>): boolean {
  return flags?.enabled !== false;
}

export function normalizeAndValidateTask(params: {
  chat: ChatServiceContract;
  project: Project;
  draft: RawTaskDraft;
  shellEnabled: boolean;
  nowMs?: number;
}): NewScheduledTaskRecord {
  const { chat, project, draft, shellEnabled } = params;
  const nowMs = params.nowMs ?? Date.now();

  const name = draft.name.trim();
  if (!name) {
    throw new ScheduledTaskError(400, "validation_error", "Task name is required");
  }
  const schedule = draft.schedule.trim();
  if (!schedule) {
    throw new ScheduledTaskError(400, "validation_error", "Cron schedule is required");
  }
  const timezone = normalizeTimezone(draft.timezone);
  const nextAt = nextCronRunMs(schedule, timezone, nowMs);
  const nextRunAt = draft.enabled ? nextAt : null;

  const timeoutSeconds =
    draft.timeoutSeconds > 0 ? Math.floor(draft.timeoutSeconds) : DEFAULT_TASK_TIMEOUT_SECONDS;
  if (timeoutSeconds < 1 || timeoutSeconds > MAX_TASK_TIMEOUT_SECONDS) {
    throw new ScheduledTaskError(
      400,
      "validation_error",
      `timeoutSeconds must be between 1 and ${MAX_TASK_TIMEOUT_SECONDS}`,
    );
  }

  const workspaceId = (draft.workspaceId ?? "").trim() || project.workspaceId;
  const workspace = chat.getWorkspace(workspaceId);
  if (!workspace) {
    throw new ScheduledTaskError(400, "invalid_workspace", "Target workspace not found");
  }
  if (workspace.orgId !== project.orgId) {
    throw new ScheduledTaskError(
      403,
      "forbidden",
      "Target workspace does not belong to the project organization",
    );
  }

  if (draft.kind === "shell_command") {
    if (!shellEnabled) {
      throw new ScheduledTaskError(
        403,
        "shell_tasks_disabled",
        "Scheduled shell command tasks are disabled",
      );
    }
    const command = draft.command.trim();
    if (!command) {
      throw new ScheduledTaskError(400, "validation_error", "Shell command is required");
    }
    return {
      orgId: project.orgId,
      projectId: project.id,
      name,
      kind: "shell_command",
      enabled: draft.enabled,
      schedule,
      timezone,
      conversationType: null,
      conversationId: null,
      agentId: null,
      workspaceId,
      prompt: "",
      command,
      postTitle: "",
      freshContext: false,
      notify: true,
      timeoutSeconds,
      createdBy: draft.createdBy,
      nextRunAt,
    };
  }

  const prompt = draft.prompt.trim();
  if (!prompt) {
    throw new ScheduledTaskError(400, "validation_error", "Prompt is required");
  }

  if (draft.kind === "forum_post") {
    const channelId = (draft.conversationId ?? "").trim();
    if (!channelId) {
      throw new ScheduledTaskError(400, "validation_error", "Target forum channel is required");
    }
    const channel = chat.getChannel(channelId);
    if (!channel || channel.orgId !== project.orgId || channel.projectId !== project.id) {
      throw new ScheduledTaskError(
        400,
        "invalid_conversation",
        "Target forum channel must belong to the task project",
      );
    }
    if (channel.type !== "forum") {
      throw new ScheduledTaskError(
        400,
        "invalid_conversation",
        "Forum post tasks require a forum channel",
      );
    }
    const postTitle = draft.postTitle.trim();
    // Validate template rendering upfront
    renderPostTitle(postTitle, name, timezone, nowMs);
    const agentId = validateTargetAgent(chat, "channel", channel.id, draft.agentId);

    return {
      orgId: project.orgId,
      projectId: project.id,
      name,
      kind: "forum_post",
      enabled: draft.enabled,
      schedule,
      timezone,
      conversationType: "channel",
      conversationId: channel.id,
      agentId,
      workspaceId,
      prompt,
      command: "",
      postTitle,
      freshContext: draft.freshContext,
      notify: draft.notify,
      timeoutSeconds,
      createdBy: draft.createdBy,
      nextRunAt,
    };
  }

  // agent_prompt
  const conversationType = draft.conversationType ?? "channel";
  const conversationId = (draft.conversationId ?? "").trim();
  if (!conversationId) {
    throw new ScheduledTaskError(400, "validation_error", "Target conversation is required");
  }
  validateConversationInProject(chat, project, conversationType, conversationId);
  const agentId = validateTargetAgent(chat, conversationType, conversationId, draft.agentId);

  return {
    orgId: project.orgId,
    projectId: project.id,
    name,
    kind: "agent_prompt",
    enabled: draft.enabled,
    schedule,
    timezone,
    conversationType,
    conversationId,
    agentId,
    workspaceId,
    prompt,
    command: "",
    postTitle: "",
    freshContext: draft.freshContext,
    notify: draft.notify,
    timeoutSeconds,
    createdBy: draft.createdBy,
    nextRunAt,
  };
}

function validateConversationInProject(
  chat: ChatServiceContract,
  project: Project,
  conversationType: ScheduledTaskConversationType,
  conversationId: string,
): void {
  if (conversationType === "channel") {
    const ch = chat.getChannel(conversationId);
    if (!ch || ch.orgId !== project.orgId || ch.projectId !== project.id) {
      throw new ScheduledTaskError(
        400,
        "invalid_conversation",
        "Target channel must belong to the task project",
      );
    }
    if (ch.type === "forum") {
      throw new ScheduledTaskError(
        400,
        "invalid_conversation",
        "Forum channels require the forum_post task kind",
      );
    }
    return;
  }
  const thread = chat.getThread(conversationId);
  if (!thread || thread.orgId !== project.orgId || thread.projectId !== project.id) {
    throw new ScheduledTaskError(
      400,
      "invalid_conversation",
      "Target thread must belong to the task project",
    );
  }
}

function validateTargetAgent(
  chat: ChatServiceContract,
  conversationType: ScheduledTaskConversationType,
  conversationId: string,
  rawAgentId: string | null,
): string | null {
  const agentId = (rawAgentId ?? "").trim();
  if (!agentId) return null;
  const members = chat.resolveConversationMembers?.(conversationType, conversationId);
  if (!members) return agentId;
  const matched = members.find((m) => m.agent.id === agentId && isAgentEnabled(m.agent.flags));
  if (!matched) {
    throw new ScheduledTaskError(
      400,
      "invalid_agent",
      "Target agent is not bound or enabled on the target conversation",
    );
  }
  return agentId;
}
