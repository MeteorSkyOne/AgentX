import type { PluginEngine } from "@agentx/core";
import {
  type Agent,
  type AgentGoal,
  type AgentPlan,
  type AgentSessionHandle,
  type ConversationType,
  IdPrefix,
  type InputRequestOption,
  type Message,
  newId,
  type ProcessItem,
  type TeamMetadata,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { runAgentTurn, type TurnExecutionOptions } from "./orchestrator-runner.ts";
import type { CommandRegistry, RuntimeRegistry } from "./registries.ts";

export interface SendMessageInput {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  body: string;
  replyToId?: string | null;
  metadata?: Record<string, unknown>;
  replyMetadata?: Record<string, unknown>;
  targetAgentIds?: readonly string[];
  freshContext?: boolean;
  skipCommands?: boolean;
  allowSteer?: boolean;
  signal?: AbortSignal;
  onMessageCreated?: (message: Message) => void;
}

export interface DispatchedAgentRunResult {
  agentId: string;
  status: "completed" | "canceled" | "failed";
  replyMessageId?: string;
  error?: string;
}

export interface DispatchedMessageHandle {
  message: Message;
  targetAgentIds: string[];
  completion: Promise<DispatchedAgentRunResult[]>;
  cancel(reason?: string): Promise<void>;
}

export interface PendingInputRequestView {
  questionId: string;
  runId: string;
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  question: string;
  options: InputRequestOption[];
  team?: TeamMetadata;
  createdAt: number;
}

export interface PendingQuestion extends PendingInputRequestView {
  runtimeQuestionId: string;
  orgId: string;
  session: AgentSessionHandle;
  submitting: boolean;
}

export interface ActiveRunView {
  runId: string;
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  text: string;
  thinking: string;
  process: ProcessItem[];
  goal?: AgentGoal;
  plan?: AgentPlan;
  team?: TeamMetadata;
}

export interface ActiveRun extends ActiveRunView {
  orgId: string;
  messageId: string;
  abortController: AbortController;
  runEndedAbort: AbortController;
  phase: "preparing" | "executing" | "finishing";
  recycledForSteerRecovery?: boolean;
  terminalEmitted: boolean;
  terminalStatus?: "completed" | "canceled" | "failed";
  terminalError?: string;
  completedMessageId?: string;
  completedBody?: string;
  interruptPromise?: Promise<void>;
  session?: AgentSessionHandle;
}

export interface ResolvedWorkspaces {
  workspacePath: string;
  instructionWorkspacePath?: string;
}

const MENTION_RE = /(?:^|\s)@([a-z0-9][a-z0-9_-]*)/gi;

export function selectTargetMembers(
  members: ResolvedConversationMember[],
  body: string,
): ResolvedConversationMember[] {
  if (members.length === 0) return [];
  const mentioned = new Set<string>();
  for (const match of body.matchAll(MENTION_RE)) {
    const handle = match[1]?.toLowerCase();
    if (handle) mentioned.add(handle);
  }
  if (mentioned.size === 0) return members;
  const matched = members.filter((m) => mentioned.has(m.agent.handle.toLowerCase()));
  return matched.length > 0 ? matched : members;
}

export function runKey(type: ConversationType, id: string, agentId: string): string {
  return `${type}:${id}:${agentId}`;
}

export function choosePersistedSessionId(previous: string | undefined, observed: string): string {
  if (!observed) return previous ?? "";
  const isSynthetic = /^[a-z0-9_-]+:(channel|thread):/i.test(observed);
  if (isSynthetic && previous && !/^[a-z0-9_-]+:(channel|thread):/i.test(previous)) {
    return previous;
  }
  return observed;
}

/**
 * Resolves execution workspace in strict priority order:
 * 1. conversation_members.run_workspace_id
 * 2. project.workspace_id
 * 3. agent.default_workspace_id
 * Never falls back to agent.config_workspace_id or process.cwd().
 */
export function resolveRunWorkspaces(
  chat: ChatService,
  conversationType: ConversationType,
  conversationId: string,
  member: ResolvedConversationMember,
): ResolvedWorkspaces {
  const { agent, runWorkspaceId } = member;
  const project = chat.resolveConversationProject(conversationType, conversationId);
  const candidateIds = [runWorkspaceId, project?.workspaceId ?? null, agent.defaultWorkspaceId];

  let resolvedPath: string | null = null;
  for (const wsId of candidateIds) {
    if (!wsId) continue;
    const ws = chat.getWorkspace(wsId);
    const trimmed = ws?.path.trim();
    if (trimmed) {
      resolvedPath = trimmed;
      break;
    }
  }

  if (!resolvedPath) {
    throw new Error(
      `No valid run workspace resolved for agent "${agent.handle}" in ${conversationType}:${conversationId}`,
    );
  }

  const configWs = chat.getWorkspace(agent.configWorkspaceId);
  const instructionWorkspacePath = configWs?.path.trim() || undefined;

  return { workspacePath: resolvedPath, instructionWorkspacePath };
}

export function isAgentEnabled(agent: Agent): boolean {
  return agent.flags.enabled;
}

export function createActiveRun(
  message: Message,
  member: ResolvedConversationMember,
  team?: TeamMetadata,
): ActiveRun {
  return {
    runId: newId(IdPrefix.run),
    agentId: member.agent.id,
    orgId: message.orgId,
    messageId: message.id,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
    text: "",
    thinking: "",
    process: [],
    team,
    abortController: new AbortController(),
    runEndedAbort: new AbortController(),
    phase: "preparing",
    terminalEmitted: false,
  };
}

export function interruptActiveRun(run: ActiveRun, reason: string): Promise<void> | undefined {
  if (!run.abortController.signal.aborted) {
    run.abortController.abort(new Error(reason));
  }
  if (run.terminalEmitted || !run.session?.interrupt) return undefined;
  if (!run.interruptPromise) {
    run.interruptPromise = Promise.resolve()
      .then(() => run.session?.interrupt?.())
      .catch(() => {});
  }
  return run.interruptPromise;
}

export async function cancelRunTargets(
  targets: ActiveRun[],
  reason: string,
  timeoutMs: number,
): Promise<number> {
  const interrupts: Promise<void>[] = [];
  for (const run of targets) {
    const p = interruptActiveRun(run, reason);
    if (p) interrupts.push(p);
  }
  if (interrupts.length > 0) {
    await Promise.race([Promise.allSettled(interrupts), Bun.sleep(Math.max(10, timeoutMs))]);
  }
  return targets.length;
}

export function buildActiveRunViews(
  activeRuns: Map<string, ActiveRun>,
  conversationType: ConversationType,
  conversationId: string,
): ActiveRunView[] {
  const result: ActiveRunView[] = [];
  for (const run of activeRuns.values()) {
    if (run.conversationType === conversationType && run.conversationId === conversationId) {
      result.push({
        runId: run.runId,
        agentId: run.agentId,
        conversationType: run.conversationType,
        conversationId: run.conversationId,
        text: run.text,
        thinking: run.thinking,
        process: [...run.process],
        goal: run.goal,
        plan: run.plan,
        team: run.team,
      });
    }
  }
  return result;
}

export function buildPendingInputRequestViews(
  pendingQuestions: Map<string, PendingQuestion>,
  conversationType: ConversationType,
  conversationId: string,
): PendingInputRequestView[] {
  const result: PendingInputRequestView[] = [];
  for (const q of pendingQuestions.values()) {
    if (q.conversationType === conversationType && q.conversationId === conversationId) {
      result.push({
        questionId: q.questionId,
        runId: q.runId,
        agentId: q.agentId,
        conversationType: q.conversationType,
        conversationId: q.conversationId,
        question: q.question,
        options: q.options,
        team: q.team,
        createdAt: q.createdAt,
      });
    }
  }
  return result;
}

export async function dispatchSlashCommand(deps: {
  engine: PluginEngine;
  chat: ChatService;
  commands: CommandRegistry;
  input: SendMessageInput;
  trimmed: string;
}): Promise<Message | null> {
  const { engine, chat, commands, input, trimmed } = deps;
  const parts = trimmed.slice(1).split(/\s+/);
  const name = parts[0]?.toLowerCase();
  if (!name) return null;

  const cmd = commands.get(name);
  if (!cmd) return null;

  const targetHandles: string[] = [];
  const argParts: string[] = [];
  for (const part of parts.slice(1)) {
    if (part.startsWith("@") && part.length > 1) {
      targetHandles.push(part.slice(1).toLowerCase());
    } else {
      argParts.push(part);
    }
  }

  const result = await cmd.execute({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderId: input.senderId,
    rawArgs: argParts.join(" "),
    targetHandles,
  });

  const reply = chat.createMessage({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: "system",
    senderId: cmd.pluginId,
    kind: "event",
    body: result.body,
    metadata: { command: name, ...(result.metadata ?? {}) },
  });
  await engine.events.emit("message.created", {
    orgId: reply.orgId,
    conversationType: reply.conversationType,
    conversationId: reply.conversationId,
    message: reply,
  });
  return reply;
}

export async function submitInputRequestAnswer(
  engine: PluginEngine,
  pendingQuestions: Map<string, PendingQuestion>,
  conversationType: ConversationType,
  conversationId: string,
  questionId: string,
  answer: string,
): Promise<void> {
  const pending = pendingQuestions.get(questionId);
  if (
    !pending ||
    pending.conversationType !== conversationType ||
    pending.conversationId !== conversationId
  ) {
    throw new Error(`No pending input request "${questionId}"`);
  }
  if (pending.submitting) {
    throw new Error(`Input request "${questionId}" is already being submitted`);
  }

  pending.submitting = true;
  try {
    await pending.session.respondToInputRequest(pending.runtimeQuestionId, answer);
    pendingQuestions.delete(questionId);
  } catch (err) {
    pending.submitting = false;
    throw err;
  }
  const { orgId, runId, agentId, team } = pending;
  await engine.events.emit("run.input_resolved", {
    orgId,
    conversationType,
    conversationId,
    runId,
    agentId,
    questionId,
    ...(team ? { team } : {}),
  });
}

export async function runTrackedAgentExecution(params: {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  activeRuns: Map<string, ActiveRun>;
  pendingQuestions: Map<string, PendingQuestion>;
  isDbClosed: () => boolean;
  onSteerReady: (key: string, runId: string) => void;
  key: string;
  message: Message;
  member: ResolvedConversationMember;
  options?: TurnExecutionOptions;
  externalAbortSignal?: AbortSignal;
}): Promise<{
  status: "completed" | "canceled" | "failed";
  messageId?: string;
  body: string;
  error?: string;
}> {
  const { activeRuns, pendingQuestions, key, message, member, options, externalAbortSignal } =
    params;
  const activeRun = createActiveRun(message, member, options?.team);
  const { runId } = activeRun;
  activeRuns.set(key, activeRun);
  const onExternalAbort = () => {
    const reason =
      externalAbortSignal?.reason instanceof Error
        ? externalAbortSignal.reason.message
        : typeof externalAbortSignal?.reason === "string" && externalAbortSignal.reason
          ? externalAbortSignal.reason
          : "Run canceled";
    void interruptActiveRun(activeRun, reason);
  };
  if (externalAbortSignal) {
    if (externalAbortSignal.aborted) onExternalAbort();
    else externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    await runAgentTurn(
      {
        engine: params.engine,
        chat: params.chat,
        runtimes: params.runtimes,
        pendingQuestions,
        isDbClosed: params.isDbClosed,
        onSteerReady: params.onSteerReady,
      },
      key,
      message,
      member,
      activeRun,
      options,
    );
    const status = activeRun.recycledForSteerRecovery
      ? "canceled"
      : (activeRun.terminalStatus ?? "failed");
    return {
      status,
      messageId: activeRun.completedMessageId,
      body: activeRun.completedBody ?? "",
      error: activeRun.terminalError,
    };
  } finally {
    externalAbortSignal?.removeEventListener("abort", onExternalAbort);
    if (!activeRun.runEndedAbort.signal.aborted) {
      activeRun.runEndedAbort.abort(new Error("Active run ended"));
    }
    activeRuns.delete(key);
    for (const [qId, pending] of Array.from(pendingQuestions.entries())) {
      if (pending.runId === runId) {
        pendingQuestions.delete(qId);
      }
    }
  }
}
