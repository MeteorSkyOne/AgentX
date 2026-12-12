import type { Disposer } from "@agentx/core";
import type {
  AgentRuntimeProvider,
  Channel,
  ConversationType,
  McpToolDescriptor,
  Organization,
  PluginConfigScope,
  PluginConfigScopeType,
  Project,
  SlashCommandDescriptor,
  Thread,
  Workspace,
} from "@agentx/protocol";
import type { PluginRouterRegistry } from "./http.ts";
import type { PluginDatabaseContract } from "./plugin-db.ts";

export interface RuntimeRegistryContract {
  register(provider: AgentRuntimeProvider): Disposer;
  get(kind: string): AgentRuntimeProvider | undefined;
  list(): Array<{ kind: string; displayName: string }>;
}

export interface SlashCommandContextContract {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  senderId: string;
  rawArgs: string;
  targetHandles: string[];
}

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

export interface McpToolRegistration extends McpToolDescriptor {
  execute(args: Record<string, unknown>): Promise<unknown>;
}

export interface McpRegistryContract {
  register(tool: McpToolRegistration): Disposer;
  get(name: string): McpToolRegistration | undefined;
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
  listOrganizationsForUser(userId: string): Organization[];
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
}

declare module "@agentx/core" {
  interface ServiceMap {
    auth: AuthServiceContract;
    chat: ChatServiceContract;
    db: PluginDatabaseContract;
    runtimes: RuntimeRegistryContract;
    commands: CommandRegistryContract;
    mcp: McpRegistryContract;
    storage: PluginStorageContract;
    httpRouterRegistry: PluginRouterRegistry;
  }
}
