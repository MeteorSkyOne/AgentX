import type { PluginEngine } from "@agentx/core";
import type { ConversationType, Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { OrchestratorActionError } from "./orchestrator-actions.ts";
import {
  discoverAgentSkills,
  discoverRuntimeCommands,
  dispatchSingleTargetBuiltin,
  emitCommandSystemMessage,
  emptyCommandHandle,
} from "./orchestrator-commands-agent.ts";
import {
  buildSkillPrompt,
  canonicalSkillName,
  formatCancelCommandBody,
  formatNewContextBody,
  formatStopCommandBody,
  isBuiltinSlashCommand,
  parseSlashCommand,
  resolveMultiCommandTargets,
  resolveSingleCommandTarget,
} from "./orchestrator-commands-parse.ts";
import {
  type ActiveRun,
  type DispatchedMessageHandle,
  interruptActiveRun,
  isAgentEnabled,
  type PendingQuestion,
  runKey,
  type SendMessageInput,
} from "./orchestrator-helpers.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import { launchDiscussTeam, type TeamCoordinator } from "./orchestrator-team-coordinator.ts";
import { parseDiscussCommand } from "./orchestrator-team-protocol.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export { discoverAgentSkills } from "./orchestrator-commands-agent.ts";

export interface SlashCommandDispatchDeps {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  commands: CommandRegistry;
  activeRuns: Map<string, ActiveRun>;
  pendingQuestions: Map<string, PendingQuestion>;
  teamCoordinator: TeamCoordinator;
  inFlightPromises: Set<Promise<void>>;
  shutdownSignal: AbortSignal;
  isShuttingDown: () => boolean;
  isDbClosed: () => boolean;
  isTeamSlotBusy: (key: string) => boolean;
  onBeforeTeamStart: (key: string, msgId: string) => void;
  onReleaseSlot: (key: string) => void;
  cancelBackground: (type: ConversationType, id: string, agentId?: string) => void;
  clearQueuedForKey: (key: string, status: "canceled") => number;
  executeRun: (
    key: string,
    msg: Message,
    member: ResolvedConversationMember,
    opts?: TurnExecutionOptions,
    sig?: AbortSignal,
  ) => Promise<{
    status: "completed" | "canceled" | "failed";
    messageId?: string;
    body: string;
    error?: string;
  }>;
  launchSingleTargetRun: (
    body: string,
    target: ResolvedConversationMember,
    options: TurnExecutionOptions,
  ) => Promise<DispatchedMessageHandle>;
  input: SendMessageInput;
  body: string;
}

function deletePendingQuestionsForRun(
  pendingQuestions: Map<string, PendingQuestion>,
  runId: string,
): void {
  for (const [qId, pending] of Array.from(pendingQuestions.entries())) {
    if (pending.runId === runId) {
      pendingQuestions.delete(qId);
    }
  }
}

export async function dispatchIncomingSlashCommand(
  deps: SlashCommandDispatchDeps,
): Promise<DispatchedMessageHandle | null> {
  const { engine, chat, runtimes, commands, activeRuns, pendingQuestions, input, body } = deps;
  const parsed = parseSlashCommand(body);
  if (!parsed) return null;

  if (input.hasAttachments) {
    throw new OrchestratorActionError(400, "slash commands cannot include attachments");
  }

  if (parsed.name === "discuss") {
    const discuss = parseDiscussCommand(body);
    const msg = await launchDiscussTeam({
      engine,
      chat,
      teamCoordinator: deps.teamCoordinator,
      inFlightPromises: deps.inFlightPromises,
      shutdownSignal: deps.shutdownSignal,
      isShuttingDown: deps.isShuttingDown,
      isSlotBusy: deps.isTeamSlotBusy,
      onBeforeStart: deps.onBeforeTeamStart,
      onReleaseSlot: deps.onReleaseSlot,
      executeRun: deps.executeRun,
      input,
      targetHandles: discuss.targetHandles,
      prompt: discuss.prompt,
      startsOnNewLine: discuss.startsOnNewLine,
    });
    return emptyCommandHandle(msg);
  }

  const members = chat
    .resolveConversationMembers(input.conversationType, input.conversationId)
    .filter((m) => isAgentEnabled(m.agent));

  if (parsed.name === "new" || parsed.name === "clear") {
    const targets = resolveMultiCommandTargets(members, parsed.targets);
    const allAgents = parsed.targets.length === 0;
    const agentIds = targets.map((t) => t.agent.id);
    const agentHandles = targets.map((t) => t.agent.handle);
    const scope = allAgents ? "all" : "selected";
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      formatNewContextBody(agentHandles, allAgents),
      {
        command: true,
        commandName: "new",
        command_name: "new",
        separator: true,
        agentIds,
        agentHandles,
        scope,
      },
    );
    const boundary = Date.now();
    for (const target of targets) {
      chat.resetAgentSessionContext(
        target.agent.id,
        input.conversationType,
        input.conversationId,
        boundary,
      );
    }
    return emptyCommandHandle(msg);
  }

  if (parsed.name === "stop") {
    const targets = resolveMultiCommandTargets(members, parsed.targets);
    const allAgents = parsed.targets.length === 0;
    const agentIds: string[] = [];
    const agentHandles: string[] = [];
    const stoppedHandles: string[] = [];
    let stopped = 0;
    let clearedQueued = 0;
    if (allAgents) {
      deps.teamCoordinator.abortConversation(input.conversationType, input.conversationId);
    }
    for (const target of targets) {
      agentIds.push(target.agent.id);
      agentHandles.push(target.agent.handle);
      const key = runKey(input.conversationType, input.conversationId, target.agent.id);
      deps.cancelBackground(input.conversationType, input.conversationId, target.agent.id);
      const run = activeRuns.get(key);
      if (run) {
        stopped += 1;
        stoppedHandles.push(target.agent.handle);
        deletePendingQuestionsForRun(pendingQuestions, run.runId);
        void interruptActiveRun(run, "Stopped by user");
        if (run.session && typeof run.session.interrupt !== "function") {
          void run.session.close().catch(() => {});
        }
      }
      clearedQueued += deps.clearQueuedForKey(key, "canceled");
    }
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      formatStopCommandBody(agentHandles, stoppedHandles, stopped, allAgents),
      {
        command: true,
        commandName: "stop",
        command_name: "stop",
        agentIds,
        agentHandles,
        stoppedRuns: stopped,
        clearedQueuedPrompts: clearedQueued,
        scope: allAgents ? "all" : "selected",
      },
    );
    return emptyCommandHandle(msg);
  }

  if (parsed.name === "cancel") {
    const targets = resolveMultiCommandTargets(members, parsed.targets);
    const allAgents = parsed.targets.length === 0;
    const agentIds: string[] = [];
    const agentHandles: string[] = [];
    const canceledHandles: string[] = [];
    const unsupportedHandles: string[] = [];
    let requested = 0;
    let unsupported = 0;
    for (const target of targets) {
      agentIds.push(target.agent.id);
      agentHandles.push(target.agent.handle);
      const key = runKey(input.conversationType, input.conversationId, target.agent.id);
      const run = activeRuns.get(key);
      if (!run) continue;
      if (run.session && typeof run.session.interrupt !== "function") {
        unsupported += 1;
        unsupportedHandles.push(target.agent.handle);
        continue;
      }
      if (run.softCancelRequested) {
        requested += 1;
        canceledHandles.push(target.agent.handle);
        continue;
      }
      if (!run.session) {
        run.softCancelRequested = true;
        deletePendingQuestionsForRun(pendingQuestions, run.runId);
        requested += 1;
        canceledHandles.push(target.agent.handle);
        continue;
      }
      run.softCancelRequested = true;
      deletePendingQuestionsForRun(pendingQuestions, run.runId);
      requested += 1;
      canceledHandles.push(target.agent.handle);
      void Promise.resolve()
        .then(() => run.session?.interrupt?.())
        .catch(() => {});
    }
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      formatCancelCommandBody({
        handles: agentHandles,
        canceledHandles,
        unsupportedHandles,
        requested,
        unsupported,
        allAgents,
      }),
      {
        command: true,
        commandName: "cancel",
        command_name: "cancel",
        agentIds,
        agentHandles,
        canceledRuns: requested,
        unsupportedRuns: unsupported,
        canceledHandles,
        unsupportedHandles,
        scope: allAgents ? "all" : "selected",
      },
    );
    return emptyCommandHandle(msg);
  }

  if (isBuiltinSlashCommand(parsed.name)) {
    const target = resolveSingleCommandTarget(members, parsed.targets);
    return dispatchSingleTargetBuiltin({
      engine,
      chat,
      runtimes,
      activeRuns,
      isDbClosed: deps.isDbClosed,
      launchSingleTargetRun: deps.launchSingleTargetRun,
      input,
      body,
      target,
      name: parsed.name,
      args: parsed.args,
    });
  }

  const pluginCmd = commands.get(parsed.name);
  if (pluginCmd) {
    if (pluginCmd.supportsTargets === false && parsed.targets.length > 0) {
      throw new OrchestratorActionError(400, `/${pluginCmd.name} does not support @agent targets`);
    }
    const result = await pluginCmd.execute({
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderId: input.senderId,
      rawArgs: parsed.args,
      targetHandles: parsed.targets,
    });
    const msg = await emitCommandSystemMessage(
      engine,
      chat,
      input,
      result.body,
      {
        ...(result.metadata ?? {}),
        command: true,
        commandName: parsed.name,
        command_name: parsed.name,
      },
      pluginCmd.pluginId,
      "event",
    );
    return emptyCommandHandle(msg);
  }

  const target = resolveSingleCommandTarget(members, parsed.targets);
  const baseCommandOpts: TurnExecutionOptions = {
    isCommand: true,
    ...(input.freshContext ? { freshContext: true } : {}),
    ...(input.replyMetadata ? { replyMetadata: { ...input.replyMetadata } } : {}),
  };
  const discovered = await discoverAgentSkills({
    chat,
    runtimes,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    member: target,
    signal: input.signal,
  });
  const wanted = canonicalSkillName(parsed.name);
  const matched = discovered.find((sk) => canonicalSkillName(sk.name) === wanted);
  if (matched && !matched.conflictsWithBuiltin) {
    return deps.launchSingleTargetRun(body.trim(), target, {
      ...baseCommandOpts,
      promptOverride: buildSkillPrompt(matched, parsed.args),
    });
  }

  const runtimeCmds = await discoverRuntimeCommands({
    chat,
    runtimes,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    member: target,
    signal: input.signal,
  });
  const wantedRuntimeCmd = parsed.name.trim().toLowerCase();
  const matchedRuntimeCmd = runtimeCmds.find(
    (cmd) => cmd.name.trim().replace(/^\/+/, "").toLowerCase() === wantedRuntimeCmd,
  );
  if (!matchedRuntimeCmd) {
    throw new OrchestratorActionError(400, "unknown command");
  }
  const verbatimBody = body.trim();
  return deps.launchSingleTargetRun(verbatimBody, target, {
    ...baseCommandOpts,
    promptOverride: verbatimBody,
  });
}
