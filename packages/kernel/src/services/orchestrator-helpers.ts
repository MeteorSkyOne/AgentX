import type { PluginEngine } from "@agentx/core";
import {
  type Agent,
  type AgentGoal,
  type AgentPlan,
  type AgentSessionHandle,
  type ContextUsage,
  type ConversationType,
  IdPrefix,
  type InputRequestOption,
  type Message,
  newId,
  type ProcessItem,
  type TeamMetadata,
} from "@agentx/protocol";
import type { AttachmentStorageService } from "./attachment-storage.ts";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { runAgentTurn, type TurnExecutionOptions } from "./orchestrator-runner.ts";
import type { RuntimeRegistry } from "./registries.ts";

export interface SendMessageInput {
  /** Trusted dispatchers can attribute automated prompts to a system sender. */
  senderType?: "user" | "system";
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
  hasAttachments?: boolean;
  signal?: AbortSignal;
  beforeMessageEmit?: (message: Message) => Promise<void> | void;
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
  startedAt: number;
  elapsedMs?: number;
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
  lastProgressText?: string;
  interruptedReply?: Promise<boolean>;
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
  softCancelRequested?: boolean;
  latestContextUsage?: ContextUsage;
  latestContextUsageAt?: number;
  session?: AgentSessionHandle;
}

export interface ResolvedWorkspaces {
  workspacePath: string;
  instructionWorkspacePath?: string;
}

const MENTION_RE = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_-]+)/g;

export function extractMentionedHandles(body: string): string[] {
  const mentioned: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(MENTION_RE)) {
    const handle = match[1]?.toLowerCase();
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    mentioned.push(handle);
  }
  return mentioned;
}

export function selectMentionedMembers(
  members: ResolvedConversationMember[],
  body: string,
): ResolvedConversationMember[] {
  if (members.length === 0) return [];
  const mentioned = new Set(extractMentionedHandles(body));
  if (mentioned.size === 0) return [];
  return members.filter((m) => mentioned.has(m.agent.handle.toLowerCase()));
}

export function selectTargetMembers(
  members: ResolvedConversationMember[],
  body: string,
): ResolvedConversationMember[] {
  if (members.length === 0) return [];
  const matched = selectMentionedMembers(members, body);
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
    startedAt: Date.now(),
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

// Correlate active-run reads (including navigation/reconnect) with runtime
// process events without logging message content or tool arguments.
function traceRun(run: ActiveRun, event: string) {
  console.error(
    JSON.stringify({
      source: "runtime-run",
      at: new Date().toISOString(),
      hostPid: process.pid,
      sessionKey: runKey(run.conversationType, run.conversationId, run.agentId),
      runId: run.runId,
      event,
      phase: run.phase,
      status: run.terminalStatus,
      elapsedMs: Date.now() - run.startedAt,
    }),
  );
}

export function interruptActiveRun(run: ActiveRun, reason: string): Promise<void> | undefined {
  if (!run.abortController.signal.aborted) {
    traceRun(run, "interrupt");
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

export function runTiming(run: ActiveRun, now = Date.now()) {
  return { startedAt: run.startedAt, elapsedMs: Math.max(0, now - run.startedAt) };
}

export function buildActiveRunViews(
  activeRuns: Map<string, ActiveRun>,
  conversationType: ConversationType,
  conversationId: string,
): ActiveRunView[] {
  const result: ActiveRunView[] = [];
  for (const run of activeRuns.values()) {
    if (run.terminalEmitted || run.completedMessageId) continue;
    if (run.conversationType === conversationType && run.conversationId === conversationId) {
      traceRun(run, "active-runs read");
      result.push({
        runId: run.runId,
        ...runTiming(run),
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

export async function runTrackedAgentExecution(params: {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  attachmentStorage?: AttachmentStorageService;
  activeRuns: Map<string, ActiveRun>;
  pendingQuestions: Map<string, PendingQuestion>;
  isDbClosed: () => boolean;
  isShuttingDown: () => boolean;
  onSteerReady: (key: string, runId: string) => void;
  isQueued: (id: string) => boolean;
  onDispatchMention?: (
    reply: Message,
    member: ResolvedConversationMember,
    replyMetadata: Record<string, unknown>,
  ) => void;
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
  traceRun(activeRun, "start");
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
        attachmentStorage: params.attachmentStorage,
        pendingQuestions,
        isDbClosed: params.isDbClosed,
        isShuttingDown: params.isShuttingDown,
        onSteerReady: params.onSteerReady,
        onDispatchMention: params.onDispatchMention,
        isQueued: params.isQueued,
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
    traceRun(activeRun, "end");
    activeRuns.delete(key);
    for (const [qId, pending] of Array.from(pendingQuestions.entries())) {
      if (pending.runId === runId) {
        pendingQuestions.delete(qId);
      }
    }
  }
}
