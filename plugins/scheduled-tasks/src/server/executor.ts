import type {
  ChatServiceContract,
  OrchestratorServiceContract,
  ResolvedConversationMemberContract,
} from "@agentx/plugin-sdk";
import type { ScheduledTask, ScheduledTaskRun } from "../schema.ts";
import { renderPostTitle } from "./cron.ts";
import { isAgentEnabled } from "./validator.ts";

export interface AgentTaskExecutionResult {
  messageId: string;
  threadId: string | null;
}

export async function executeAgentOrForumTask(params: {
  chat: ChatServiceContract;
  orchestrator?: OrchestratorServiceContract;
  task: ScheduledTask;
  run: ScheduledTaskRun;
  signal: AbortSignal;
  nowMs: number;
}): Promise<AgentTaskExecutionResult> {
  const { chat, orchestrator, task, run, signal, nowMs } = params;
  if (signal.aborted) {
    throw new Error("scheduled task canceled");
  }
  if (!orchestrator) {
    throw new Error("Orchestrator service is not available");
  }
  const project = chat.getProject(task.projectId);
  if (!project || project.orgId !== task.orgId) {
    throw new Error("Target project no longer exists");
  }

  let conversationType: "channel" | "thread";
  let conversationId: string;
  let threadId: string | null = null;
  let targetMembers: ResolvedConversationMemberContract[] = [];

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
    const channelMembers = (chat.resolveConversationMembers?.("channel", channel.id) ?? []).filter(
      (m) => isAgentEnabled(m.agent.flags),
    );
    if (channelMembers.length === 0) {
      throw new Error("Target forum channel has no enabled agents");
    }
    if (task.agentId) {
      const picked = channelMembers.find((m) => m.agent.id === task.agentId);
      if (!picked) {
        throw new Error("Target agent is no longer bound or enabled on the forum channel");
      }
      targetMembers = [picked];
    } else {
      targetMembers = channelMembers;
    }

    if (!chat.createThread) {
      throw new Error("Host chat service does not support creating forum threads");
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
    if (task.agentId && targetMembers[0] && chat.setConversationMembers) {
      chat.setConversationMembers("thread", thread.id, [
        {
          agentId: targetMembers[0].agent.id,
          runWorkspaceId: targetMembers[0].runWorkspaceId,
        },
      ]);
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
    if (task.agentId) {
      const picked = members.find((m) => m.agent.id === task.agentId);
      if (!picked) {
        throw new Error("Target agent is no longer bound or enabled on the target conversation");
      }
      targetMembers = [picked];
    } else {
      targetMembers = members;
    }
  }

  if (task.freshContext && chat.upsertAgentSession) {
    for (const m of targetMembers) {
      chat.upsertAgentSession({
        agentId: m.agent.id,
        conversationType,
        conversationId,
        providerSessionId: "",
        status: "idle",
      });
    }
  }

  let body = task.prompt;
  if (task.kind === "agent_prompt" && task.agentId && targetMembers[0]) {
    const handle = targetMembers[0].agent.handle;
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasHandle = new RegExp(`(?:^|\\s)@${escaped}(?:\\s|$)`, "i").test(body);
    if (!hasHandle) {
      body = `@${handle} ${body}`;
    }
  }

  const message = await orchestrator.sendMessage({
    orgId: task.orgId,
    conversationType,
    conversationId,
    senderId: task.createdBy,
    body,
  });

  if (chat.updateMessage) {
    const metadata: Record<string, unknown> = {
      scheduled: true,
      scheduledTaskId: task.id,
      scheduledTaskName: task.name,
      scheduledRunId: run.id,
      scheduledTrigger: run.trigger,
    };
    if (task.freshContext) {
      metadata.scheduledFreshContext = true;
    }
    if (!task.notify) {
      metadata.suppressNotifications = true;
    }
    chat.updateMessage(message.id, { metadata });
  }

  return { messageId: message.id, threadId };
}
