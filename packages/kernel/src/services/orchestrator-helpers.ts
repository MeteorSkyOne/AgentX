import type {
  Agent,
  AgentGoal,
  AgentPlan,
  AgentSessionHandle,
  ConversationType,
  InputRequestOption,
  Message,
  ProcessItem,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";

export interface SendMessageInput {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  body: string;
  replyToId?: string | null;
}

export interface PendingInputRequestView {
  questionId: string;
  runId: string;
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  question: string;
  options: InputRequestOption[];
  createdAt: number;
}

export interface PendingQuestion extends PendingInputRequestView {
  runtimeQuestionId: string;
  orgId: string;
  session: AgentSessionHandle;
  submitting: boolean;
}

export interface QueuedPrompt {
  queueId: string;
  message: Message;
  member: ResolvedConversationMember;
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
}

export interface ActiveRun extends ActiveRunView {
  orgId: string;
  abortController: AbortController;
  terminalEmitted: boolean;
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
