import type { Disposer } from "@agentx/core";
import type {
  Agent,
  AgentMcpConfig,
  AgentRuntimeProvider,
  Attachment,
  Channel,
  ConversationType,
  McpToolDescriptor,
  Message,
  Organization,
  PluginConfigScope,
  PluginConfigScopeType,
  Project,
  SlashCommandDescriptor,
  Thread,
  User,
  Workspace,
} from "@agentx/protocol";
import type { PluginRouterRegistry } from "./http.ts";
import type { PluginDatabaseContract } from "./plugin-db.ts";

export interface RuntimeRegistryContract {
  register(provider: AgentRuntimeProvider): Disposer;
  get(kind: string): AgentRuntimeProvider | undefined;
  list(): Array<{ kind: string; displayName: string }>;
  resetIdle?(kind: string): Promise<void>;
}

export interface SlashCommandContextContract {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  rawArgs: string;
  targetHandles: string[];
}

/**
 * Plugin slash-command registration contract.
 * `supportsTargets` is inherited from `SlashCommandDescriptor` (defaults to `true` in schema).
 */
export interface SlashCommandRegistration extends SlashCommandDescriptor {
  execute(
    ctx: SlashCommandContextContract,
  ): Promise<{ body: string; metadata?: Record<string, unknown> }>;
}

export interface CommandRegistryContract {
  register(command: SlashCommandRegistration): Disposer;
  get(name: string): SlashCommandRegistration | undefined;
  list(): SlashCommandDescriptor[];
}

export interface McpToolExecutionContext {
  orgId?: string;
  projectId?: string;
  agentId?: string;
  userId?: string;
  userRole?: Organization["role"];
  workspaceId?: string;
  workspacePath?: string;
  signal?: AbortSignal;
}

export interface McpToolRegistration extends McpToolDescriptor {
  execute(args: Record<string, unknown>, context?: McpToolExecutionContext): Promise<unknown>;
}

export interface McpRegistryContract {
  register(tool: McpToolRegistration): Disposer;
  get(name: string): McpToolRegistration | undefined;
  list?(): McpToolDescriptor[];
  listForAgent?(agent?: Pick<Agent, "mcpConfig">): McpToolDescriptor[];
}

export interface PluginStorageContract {
  setKv(
    pluginId: string,
    scopeKey: string,
    key: string,
    value: unknown,
    options?: { ttlMs?: number },
  ): void;
  getKv<T = unknown>(pluginId: string, scopeKey: string, key: string): T | undefined;
  incrementKv?(
    pluginId: string,
    scopeKey: string,
    key: string,
    delta?: number,
    options?: { ttlMs?: number },
  ): number;
  deleteKv(pluginId: string, scopeKey: string, key: string): void;
  listKv<T = unknown>(
    pluginId: string,
    scopeKey: string,
    prefix?: string,
  ): Array<{ key: string; value: T }>;
  setConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    config: Record<string, unknown>,
  ): void;
  getMergedConfig(pluginId: string, scope?: PluginConfigScope): Record<string, unknown>;
}

export interface AuthServiceContract {
  isOrgMember(userId: string, orgId: string): boolean;
  /** Returns `true` if `userId` has `"owner"` or `"admin"` role in `orgId`. */
  isOrgAdmin?(userId: string, orgId: string): boolean;
  isInstanceAdmin?(userId: string): boolean;
  listOrganizationsForUser(userId: string): Organization[];
  getUser?(userId: string): User | null;
}

export interface SystemRuntimeServiceContract {
  readonly version: string;
  readonly buildVersion: string;
  readonly dataDir: string;
  readonly attachmentsDir: string;
  readonly runtimeCommands: Record<string, string>;
  readonly maxConcurrentRuns: number;
  readonly startupBind?: {
    listenIp: string;
    listenPort: number;
    tlsEnabled: boolean;
    tlsListenPort?: number;
    addrOverride?: string;
  };
  requestRestart(): Promise<boolean>;
}

export interface StoredAttachmentContract extends Attachment {
  orgId: string;
  storagePath: string;
}

export interface ResolvedConversationMemberContract {
  agent: Agent;
  runWorkspaceId: string | null;
}

export interface ChatServiceContract {
  getWorkspace(id: string): Workspace | null;
  listWorkspaces(orgId: string): Workspace[];
  getProject(projectId: string): Project | null;
  listProjects(orgId: string): Project[];
  getChannel(channelId: string): Channel | null;
  listChannels(projectId: string): Channel[];
  getThread(threadId: string): Thread | null;
  listThreads(channelId: string): Thread[];
  resolveConversationOrgId(
    conversationType: ConversationType,
    conversationId: string,
  ): string | null;
  resolveConversationProject(
    conversationType: ConversationType,
    conversationId: string,
  ): Project | null;
  createThread?(input: {
    orgId: string;
    projectId: string;
    channelId: string;
    title: string;
    createdBy: string;
  }): Thread;
  getAgent?(agentId: string): Agent | null;
  listAgents?(orgId: string): Agent[];
  resolveConversationMembers?(
    conversationType: ConversationType,
    conversationId: string,
  ): ResolvedConversationMemberContract[];
  setConversationMembers?(
    conversationType: ConversationType,
    conversationId: string,
    members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
  ): void;
  upsertAgentSession?(input: {
    agentId: string;
    conversationType: ConversationType;
    conversationId: string;
    providerSessionId: string;
    status: string;
  }): void;
  getMessage?(id: string): Message | null;
  listMessages?(
    conversationType: ConversationType,
    conversationId: string,
    limitOrOptions?: number | { limit?: number; beforeId?: string },
  ): Message[];
  getAttachment?(id: string): StoredAttachmentContract | null;
  updateAgentMcpConfig?(agentId: string, mcpConfig: AgentMcpConfig): Agent;
  updateMessage?(id: string, patch: { body?: string; metadata?: Record<string, unknown> }): Message;
}

export interface OrchestratorSendMessageInputContract {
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
  signal?: AbortSignal;
  onMessageCreated?: (message: Message) => void;
}

export interface DispatchedAgentRunResultContract {
  agentId: string;
  status: "completed" | "canceled" | "failed";
  replyMessageId?: string;
  error?: string;
}

export interface DispatchedMessageHandleContract {
  message: Message;
  targetAgentIds: string[];
  completion: Promise<DispatchedAgentRunResultContract[]>;
  cancel(reason?: string): Promise<void>;
}

export interface OrchestratorServiceContract {
  sendMessage(input: OrchestratorSendMessageInputContract): Promise<Message>;
  dispatchMessage?(
    input: OrchestratorSendMessageInputContract,
  ): Promise<DispatchedMessageHandleContract>;
  getActiveRunCount?(): number;
  waitForIdle(timeoutMs?: number): Promise<boolean>;
}

declare module "@agentx/core" {
  interface ServiceMap {
    auth: AuthServiceContract;
    chat: ChatServiceContract;
    db: PluginDatabaseContract;
    orchestrator: OrchestratorServiceContract;
    runtimes: RuntimeRegistryContract;
    commands: CommandRegistryContract;
    mcp: McpRegistryContract;
    storage: PluginStorageContract;
    httpRouterRegistry: PluginRouterRegistry;
    systemRuntime: SystemRuntimeServiceContract;
  }
}
