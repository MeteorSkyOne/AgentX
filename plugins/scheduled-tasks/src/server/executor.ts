import type {
  ChatServiceContract,
  OrchestratorSendMessageInputContract,
  OrchestratorServiceContract,
  ResolvedConversationMemberContract,
} from "@agentx/plugin-sdk";
import type { ScheduledTask, ScheduledTaskRun } from "../schema.ts";
import { renderPostTitle } from "./cron.ts";
import { isAgentEnabled } from "./validator.ts";

export interface AgentTaskExecutionResult {
  status: "completed" | "failed";
  messageId: string | null;
  threadId: string | null;
  error: string;
}

const MENTION_RE = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_-]+)/g;

function findMentionedMembers(
  members: ResolvedConversationMemberContract[],
  body: string,
): ResolvedConversationMemberContract[] {
  const mentioned = new Set<string>();
  for (const match of body.matchAll(MENTION_RE)) {
    const handle = match[1]?.toLowerCase();
    if (handle) mentioned.add(handle);
  }
  if (mentioned.size === 0) return [];
  return members.filter((m) => mentioned.has(m.agent.handle.toLowerCase()));
}

function resolveScheduledTargets(
  members: ResolvedConversationMemberContract[],
  explicitAgentId: string | null,
  prompt: string,
  missingExplicitMessage: string,
): { targets: ResolvedConversationMemberContract[]; explicitScope: boolean } {
  if (explicitAgentId) {
    const picked = members.find((m) => m.agent.id === explicitAgentId);
    if (!picked) {
      throw new Error(missingExplicitMessage);
    }
    return { targets: [picked], explicitScope: true };
  }
  const mentioned = findMentionedMembers(members, prompt);
  if (mentioned.length > 0) {
    return { targets: mentioned, explicitScope: true };
  }
  return { targets: members, explicitScope: false };
}

export async function executeAgentOrForumTask(params: {
  chat: ChatServiceContract;
  orchestrator?: OrchestratorServiceContract;
  task: ScheduledTask;
  run: ScheduledTaskRun;
  signal: AbortSignal;
  nowMs: number;
  onRecordArtifacts?: (patch: { messageId?: string; threadId?: string }) => void;
}): Promise<AgentTaskExecutionResult> {
  const { chat, orchestrator, task, run, signal, nowMs, onRecordArtifacts } = params;
  if (signal.aborted) {
    return { status: "failed", messageId: null, threadId: null, error: "scheduled task canceled" };
  }
  if (!orchestrator) {
    return {
      status: "failed",
      messageId: null,
      threadId: null,
      error: "Orchestrator service is not available",
    };
  }
  const project = chat.getProject(task.projectId);
  if (!project || project.orgId !== task.orgId) {
    return {
      status: "failed",
      messageId: null,
      threadId: null,
      error: "Target project no longer exists",
    };
  }

  let conversationType: "channel" | "thread";
  let conversationId: string;
  let threadId: string | null = null;
  let targetMembers: ResolvedConversationMemberContract[] = [];

  try {
    if (task.kind === "forum_post") {
      if (!task.conversationId) {
        throw new Error("Target forum channel is missing");
      }
      const channel = chat.getChannel(task.conversationId);
      if (
        !channel ||
        channel.orgId !== task.orgId ||
        channel.projectId !== task.projectId ||
        channel.type !== "forum"
      ) {
        throw new Error("Target forum channel is unavailable");
      }
      if (channel.archivedAt !== null) {
        throw new Error("Target forum channel is archived");
      }
      const channelMembers = (
        chat.resolveConversationMembers?.("channel", channel.id) ?? []
      ).filter((m) => isAgentEnabled(m.agent.flags));
      if (channelMembers.length === 0) {
        throw new Error("Target forum channel has no enabled agents");
      }
      const resolved = resolveScheduledTargets(
        channelMembers,
        task.agentId,
        task.prompt,
        "Target agent is no longer bound or enabled on the forum channel",
      );
      targetMembers = resolved.targets;

      if (!chat.createThread) {
        throw new Error("Host chat service does not support creating forum threads");
      }
      if (signal.aborted) {
        throw new Error("scheduled task canceled");
      }
      const title = renderPostTitle(task.postTitle, task.name, task.timezone, nowMs);
      const thread = chat.createThread({
        orgId: task.orgId,
        projectId: task.projectId,
        channelId: channel.id,
        title,
        createdBy: task.createdBy,
      });
      threadId = thread.id;
      onRecordArtifacts?.({ threadId });
      if (resolved.explicitScope && chat.setConversationMembers) {
        chat.setConversationMembers(
          "thread",
          thread.id,
          targetMembers.map((m) => ({
            agentId: m.agent.id,
            runWorkspaceId: m.runWorkspaceId,
          })),
        );
      }
      conversationType = "thread";
      conversationId = thread.id;
    } else {
      if (!task.conversationType || !task.conversationId) {
        throw new Error("Target conversation is missing");
      }
      conversationType = task.conversationType;
      conversationId = task.conversationId;
      const resolvedOrgId = chat.resolveConversationOrgId(conversationType, conversationId);
      const resolvedProj = chat.resolveConversationProject(conversationType, conversationId);
      if (resolvedOrgId !== task.orgId || resolvedProj?.id !== task.projectId) {
        throw new Error("Target conversation is unavailable or outside the task project");
      }
      const members = (
        chat.resolveConversationMembers?.(conversationType, conversationId) ?? []
      ).filter((m) => isAgentEnabled(m.agent.flags));
      if (members.length === 0) {
        throw new Error("Target conversation has no enabled agents");
      }
      const resolved = resolveScheduledTargets(
        members,
        task.agentId,
        task.prompt,
        "Target agent is no longer bound or enabled on the target conversation",
      );
      targetMembers = resolved.targets;
    }

    const metadata: Record<string, unknown> = {
      scheduled: true,
      scheduledBy: task.createdBy,
      scheduledTaskId: task.id,
      scheduledTaskName: task.name,
      scheduledRunId: run.id,
      scheduledTrigger: run.trigger,
      ...(task.freshContext ? { scheduledFreshContext: true } : {}),
      ...(!task.notify ? { suppressNotifications: true } : {}),
    };
    const replyMetadata: Record<string, unknown> | undefined = !task.notify
      ? { suppressNotifications: true }
      : undefined;

    const dispatchInput: OrchestratorSendMessageInputContract = {
      orgId: task.orgId,
      conversationType,
      conversationId,
      senderType: "system",
      senderId: "scheduled",
      body: task.prompt,
      metadata,
      replyMetadata,
      targetAgentIds: targetMembers.map((m) => m.agent.id),
      freshContext: task.freshContext,
      skipCommands: true,
      allowSteer: false,
      signal,
      onMessageCreated: (msg) => {
        onRecordArtifacts?.({ messageId: msg.id });
      },
    };

    if (!orchestrator.dispatchMessage) {
      const msg = await orchestrator.sendMessage(dispatchInput);
      return { status: "completed", messageId: msg.id, threadId, error: "" };
    }

    const handle = await orchestrator.dispatchMessage(dispatchInput);
    const messageId = handle.message.id;
    const onAbort = () => {
      void handle.cancel("scheduled task canceled");
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    let results: Awaited<typeof handle.completion>;
    try {
      results = await handle.completion;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }

    if (signal.aborted) {
      return { status: "failed", messageId, threadId, error: "scheduled task canceled" };
    }
    if (results.length === 0) {
      return { status: "failed", messageId, threadId, error: "no target agents executed" };
    }
    const failed = results.filter((r) => r.status !== "completed");
    if (failed.length > 0) {
      const reasons = failed.map((r) =>
        r.error ? `${r.agentId}: ${r.error}` : `${r.agentId}: agent run ${r.status}`,
      );
      return {
        status: "failed",
        messageId,
        threadId,
        error: reasons.join("; "),
      };
    }

    return { status: "completed", messageId, threadId, error: "" };
  } catch (err) {
    return {
      status: "failed",
      messageId: null,
      threadId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
