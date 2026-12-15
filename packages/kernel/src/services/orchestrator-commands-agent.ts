import type { PluginEngine } from "@agentx/core";
import type {
  AgentRuntimeProvider,
  ConversationType,
  Message,
  RuntimeCommandDescriptor,
  Workspace,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { OrchestratorActionError } from "./orchestrator-actions.ts";
import {
  buildCommandRunPrompt,
  canonicalSkillName,
  formatSkillsListBody,
  isBuiltinSlashCommand,
  type SkillWithDetails,
  supportsCompactCommand,
} from "./orchestrator-commands-parse.ts";
import {
  fetchAgentLimitsForStatus,
  formatStatusCommandBody,
  probeStatusContextUsage,
  resolveStatusContextUsage,
} from "./orchestrator-commands-status.ts";
import type {
  ActiveRun,
  DispatchedMessageHandle,
  SendMessageInput,
} from "./orchestrator-helpers.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import type { RuntimeRegistry } from "./registries.ts";

type SkillDiscoveryProvider = AgentRuntimeProvider & {
  listSkills?: (ctx: {
    agent: ResolvedConversationMember["agent"];
    workspace: Workspace;
    configWorkspace?: Workspace;
    signal?: AbortSignal;
  }) => Promise<SkillWithDetails[]>;
};

export type DiscoveredAgentSkill = SkillWithDetails & { conflictsWithBuiltin: boolean };

export function resolveAgentCommandWorkspace(params: {
  chat: ChatService;
  conversationType: ConversationType;
  conversationId: string;
  member: ResolvedConversationMember;
}): Workspace | null {
  const { chat, conversationType, conversationId, member } = params;
  const project = chat.resolveConversationProject(conversationType, conversationId);
  const wsId =
    member.runWorkspaceId ??
    project?.workspaceId ??
    member.agent.defaultWorkspaceId ??
    member.agent.configWorkspaceId;
  return chat.getWorkspace(wsId);
}

export async function discoverAgentSkills(params: {
  chat: ChatService;
  runtimes: RuntimeRegistry;
  conversationType: ConversationType;
  conversationId: string;
  member: ResolvedConversationMember;
  signal?: AbortSignal;
}): Promise<DiscoveredAgentSkill[]> {
  const { chat, runtimes, conversationType, conversationId, member, signal } = params;
  const provider = runtimes.get(member.agent.kind) as SkillDiscoveryProvider | undefined;
  if (!provider?.listSkills) return [];

  const workspace = resolveAgentCommandWorkspace({
    chat,
    conversationType,
    conversationId,
    member,
  });
  if (!workspace) return [];
  const configWorkspace = chat.getWorkspace(member.agent.configWorkspaceId) ?? undefined;

  const raw = await provider
    .listSkills({ agent: member.agent, workspace, configWorkspace, signal })
    .catch(() => [] as SkillWithDetails[]);

  const byCanonical = new Map<string, DiscoveredAgentSkill>();
  for (const sk of raw) {
    const key = canonicalSkillName(sk.name);
    if (!key || byCanonical.has(key)) continue;
    byCanonical.set(key, {
      ...sk,
      agentId: sk.agentId ?? member.agent.id,
      agentHandle: sk.agentHandle ?? member.agent.handle,
      agentName: sk.agentName ?? member.agent.name,
      conflictsWithBuiltin: Boolean(sk.conflictsWithBuiltin) || isBuiltinSlashCommand(sk.name),
    });
  }
  return Array.from(byCanonical.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function discoverRuntimeCommands(params: {
  chat: ChatService;
  runtimes: RuntimeRegistry;
  conversationType: ConversationType;
  conversationId: string;
  member: ResolvedConversationMember;
  signal?: AbortSignal;
}): Promise<RuntimeCommandDescriptor[]> {
  const { chat, runtimes, conversationType, conversationId, member, signal } = params;
  const provider = runtimes.get(member.agent.kind);
  if (!provider?.listCommands) return [];

  const workspace = resolveAgentCommandWorkspace({
    chat,
    conversationType,
    conversationId,
    member,
  });
  if (!workspace) return [];

  return provider.listCommands({ agent: member.agent, workspace, signal }).catch(() => []);
}

export function emptyCommandHandle(message: Message): DispatchedMessageHandle {
  return {
    message,
    targetAgentIds: [],
    completion: Promise.resolve([]),
    cancel: async () => {},
  };
}

export async function emitCommandSystemMessage(
  engine: PluginEngine,
  chat: ChatService,
  input: SendMessageInput,
  body: string,
  metadata: Record<string, unknown>,
  senderId = "system",
  kind = "text",
): Promise<Message> {
  const reply = chat.createMessage({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: "system",
    senderId,
    kind,
    body,
    metadata,
  });
  await engine.events.emit("message.created", {
    orgId: reply.orgId,
    conversationType: reply.conversationType,
    conversationId: reply.conversationId,
    message: reply,
  });
  return reply;
}

export async function dispatchSingleTargetBuiltin(params: {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  activeRuns: Map<string, ActiveRun>;
  isDbClosed: () => boolean;
  launchSingleTargetRun: (
    body: string,
    target: ResolvedConversationMember,
    options: TurnExecutionOptions,
  ) => Promise<DispatchedMessageHandle>;
  input: SendMessageInput;
  body: string;
  target: ResolvedConversationMember;
  name: string;
  args: string;
}): Promise<DispatchedMessageHandle> {
  const { engine, chat, runtimes, activeRuns, input, body, target, name, args } = params;
  const trimmedBody = body.trim();
  const baseRunOpts: TurnExecutionOptions = {
    isCommand: true,
    ...(input.freshContext ? { freshContext: true } : {}),
    ...(input.replyMetadata ? { replyMetadata: { ...input.replyMetadata } } : {}),
  };

  if (name === "skills") {
    const discovered = await discoverAgentSkills({
      chat,
      runtimes,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      member: target,
      signal: input.signal,
    });
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      formatSkillsListBody(target.agent.handle, discovered),
      {
        command: true,
        commandName: "skills",
        command_name: "skills",
        agentId: target.agent.id,
        agentHandle: target.agent.handle,
      },
    );
    return emptyCommandHandle(msg);
  }

  if (name === "compact") {
    if (!supportsCompactCommand(target.agent.kind)) {
      const msg = await emitCommandSystemMessage(
        engine,
        chat,
        input,
        `/compact is not supported for @${target.agent.handle}. Use /new to start a fresh context.`,
        {
          command: true,
          commandName: "compact",
          command_name: "compact",
          agentId: target.agent.id,
          agentHandle: target.agent.handle,
        },
      );
      return emptyCommandHandle(msg);
    }
    const prompt = args.trim() ? `/compact ${args.trim()}` : "/compact";
    return params.launchSingleTargetRun(trimmedBody, target, {
      ...baseRunOpts,
      promptOverride: prompt,
      onCompleted: () => {
        chat.setAgentSessionContextStartedAt(
          target.agent.id,
          input.conversationType,
          input.conversationId,
          Date.now(),
        );
      },
    });
  }

  if (name === "goal") {
    if (target.agent.kind === "fake" || target.agent.kind === "pi") {
      const msg = await emitCommandSystemMessage(
        engine,
        chat,
        input,
        `/goal is not supported for @${target.agent.handle}.`,
        {
          command: true,
          commandName: "goal",
          command_name: "goal",
          agentId: target.agent.id,
          agentHandle: target.agent.handle,
        },
      );
      return emptyCommandHandle(msg);
    }
    const goalText = args.trim();
    if (!goalText) {
      throw new OrchestratorActionError(400, "/goal requires a goal description");
    }
    return params.launchSingleTargetRun(trimmedBody, target, {
      ...baseRunOpts,
      promptOverride: `/goal ${goalText}`,
    });
  }

  if (name === "model" || name === "effort") {
    const value = args.trim();
    if (!value) {
      throw new OrchestratorActionError(
        400,
        name === "model" ? "/model requires a model name" : "/effort requires a level",
      );
    }
    const updated = chat.updateAgent(
      target.agent.id,
      name === "model" ? { model: value } : { effort: value },
    );
    const updatedVal = name === "model" ? updated.model : updated.effort;
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      `Updated @${updated.handle} ${name} to ${updatedVal}.`,
      {
        command: true,
        commandName: name,
        command_name: name,
        agentId: updated.id,
        agentHandle: updated.handle,
      },
    );
    return emptyCommandHandle(msg);
  }

  if (name === "status") {
    if (args.trim()) {
      throw new OrchestratorActionError(400, "/status does not accept arguments");
    }
    const limits = await fetchAgentLimitsForStatus({
      chat,
      runtimes,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      target,
      signal: input.signal,
    });
    try {
      const probed = await probeStatusContextUsage({
        chat,
        runtimes,
        conversationType: input.conversationType,
        conversationId: input.conversationId,
        target,
        signal: input.signal,
      });
      if (probed && !params.isDbClosed()) {
        chat.setAgentSessionContextUsage(
          target.agent.id,
          input.conversationType,
          input.conversationId,
          probed,
        );
      }
    } catch {
      // Keep /status useful when live context probe fails; fall back to active/stored usage.
    }
    const usage = resolveStatusContextUsage({
      activeRuns,
      chat,
      agentId: target.agent.id,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
    });
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      formatStatusCommandBody(target.agent, usage, limits, Date.now()),
      {
        command: true,
        commandName: "status",
        command_name: "status",
        agentId: target.agent.id,
        agentHandle: target.agent.handle,
      },
    );
    return emptyCommandHandle(msg);
  }

  const { prompt, permissionMode } = buildCommandRunPrompt(name, args, target.agent);
  return params.launchSingleTargetRun(trimmedBody, target, {
    ...baseRunOpts,
    promptOverride: prompt,
    ...(permissionMode ? { permissionMode } : {}),
  });
}
