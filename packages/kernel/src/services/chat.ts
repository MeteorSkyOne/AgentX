import type {
  Agent,
  AgentFlags,
  AgentMcpConfig,
  Attachment,
  Channel,
  ChannelType,
  ContextUsage,
  ConversationContext,
  ConversationType,
  Message,
  Project,
  ProjectSearchHit,
  SenderType,
  SystemPromptMode,
  Thread,
  UserPreferences,
  Workspace,
} from "@agentx/protocol";
import { asc, eq } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, channels, messages, projects } from "../db/schema.ts";
import * as ca from "./chat-admin.ts";
import {
  createChannelRecord,
  createProjectRecord,
  createThreadRecord,
  createWorkspaceRecord,
  getThreadRecord,
  getWorkspaceRecord,
  listChannelRecords,
  listThreadRecords,
  listWorkspaceRecords,
  mapChannelRow,
  resolveConversationChannelRecord,
  updateChannelSettingsRecord,
} from "./chat-channels.ts";
import {
  createAttachmentRecords,
  getAttachmentRecord,
  getConversationContextRecord,
  getUserPreferencesRecord,
  listMessageAttachmentRecords,
  type StoredAttachmentRecord,
  updateAgentMcpConfigRecord,
  upsertUserPreferencesRecord,
} from "./chat-extras.ts";
import {
  createAgentRecord,
  createMessageRecord,
  getMessageRecord,
  type ListMessagesOptions,
  listDirectConversationMembers,
  listMessageRecords,
  mapAgentRow,
  type ResolvedConversationMember,
  setConversationMemberRecords,
  updateMessageRecord,
} from "./chat-records.ts";
import { exportThreadMarkdownRecord, searchProjectRecords } from "./chat-search.ts";
import * as cs from "./chat-sessions.ts";

export type UpdateAgentInput = ca.UpdateAgentInput;

export class ChatService {
  private readonly kdb: KernelDatabase;

  constructor(kdb: KernelDatabase) {
    this.kdb = kdb;
  }

  createWorkspace(input: {
    orgId: string;
    name: string;
    path: string;
    type?: string;
    createdBy: string;
  }): Workspace {
    return createWorkspaceRecord(this.kdb, input);
  }

  getWorkspace(id: string): Workspace | null {
    return getWorkspaceRecord(this.kdb, id);
  }

  listWorkspaces(orgId: string): Workspace[] {
    return listWorkspaceRecords(this.kdb, orgId);
  }

  getProject(projectId: string): Project | null {
    return this.kdb.db.select().from(projects).where(eq(projects.id, projectId)).get() ?? null;
  }

  createProject(input: {
    orgId: string;
    name: string;
    workspaceId: string;
    createdBy: string;
  }): Project {
    return createProjectRecord(this.kdb, input);
  }

  listProjects(orgId: string): Project[] {
    return this.kdb.db
      .select()
      .from(projects)
      .where(eq(projects.orgId, orgId))
      .orderBy(asc(projects.createdAt))
      .all();
  }

  updateProject(projectId: string, patch: { name?: string; workspaceId?: string }): Project {
    return ca.updateProjectRecord(this.kdb, projectId, patch);
  }

  deleteProject(projectId: string): void {
    ca.deleteProjectRecord(this.kdb, projectId);
  }

  getChannel(channelId: string): Channel | null {
    const r = this.kdb.db.select().from(channels).where(eq(channels.id, channelId)).get();
    return r ? mapChannelRow(r) : null;
  }

  createChannel(input: {
    orgId: string;
    projectId: string;
    type: ChannelType;
    name: string;
    teamMaxBatches?: number;
    teamMaxRuns?: number;
  }): Channel {
    return createChannelRecord(this.kdb, input);
  }

  listChannels(projectId: string): Channel[] {
    return listChannelRecords(this.kdb, projectId);
  }

  updateChannel(
    channelId: string,
    patch: { name?: string; settings?: { teamMaxBatches?: number; teamMaxRuns?: number } },
  ): Channel {
    return ca.updateChannelRecord(this.kdb, channelId, patch);
  }

  archiveChannel(channelId: string): void {
    ca.archiveChannelRecord(this.kdb, channelId);
  }

  updateChannelSettings(
    channelId: string,
    patch: { teamMaxBatches?: number; teamMaxRuns?: number },
  ): Channel {
    return updateChannelSettingsRecord(this.kdb, channelId, patch);
  }

  resolveConversationChannel(
    conversationType: ConversationType,
    conversationId: string,
  ): Channel | null {
    return resolveConversationChannelRecord(this.kdb, conversationType, conversationId);
  }

  createThread(input: {
    orgId: string;
    projectId: string;
    channelId: string;
    title: string;
    createdBy: string;
  }): Thread {
    return createThreadRecord(this.kdb, input);
  }

  listThreads(channelId: string): Thread[] {
    return listThreadRecords(this.kdb, channelId);
  }

  getThread(threadId: string): Thread | null {
    return getThreadRecord(this.kdb, threadId);
  }

  updateThread(threadId: string, patch: { title?: string; archived?: boolean }): Thread {
    return ca.updateThreadRecord(this.kdb, threadId, patch);
  }

  archiveThread(threadId: string): void {
    ca.archiveThreadRecord(this.kdb, threadId);
  }

  deleteThread(threadId: string): void {
    ca.deleteThreadRecord(this.kdb, threadId);
  }

  createAgent(input: {
    orgId: string;
    kind: string;
    name: string;
    handle: string;
    description?: string;
    systemPrompt?: string;
    systemPromptMode?: SystemPromptMode;
    model?: string;
    effort?: string;
    configWorkspaceId: string;
    defaultWorkspaceId?: string | null;
    flags?: Partial<AgentFlags>;
    mcpConfig?: Partial<AgentMcpConfig>;
    env?: Record<string, string>;
  }): Agent {
    return createAgentRecord(this.kdb, input);
  }

  listAgents(orgId: string): Agent[] {
    return this.kdb.db
      .select()
      .from(agents)
      .where(eq(agents.orgId, orgId))
      .orderBy(asc(agents.createdAt))
      .all()
      .map(mapAgentRow);
  }

  getAgent(agentId: string): Agent | null {
    const row = this.kdb.db.select().from(agents).where(eq(agents.id, agentId)).get();
    return row ? mapAgentRow(row) : null;
  }

  updateAgent(agentId: string, patch: UpdateAgentInput): Agent {
    return ca.updateAgentRecord(this.kdb, agentId, patch);
  }

  deleteAgent(agentId: string): void {
    ca.deleteAgentRecord(this.kdb, agentId);
  }

  listAgentChannels(agentId: string): Channel[] {
    return ca.listAgentChannelRecords(this.kdb, agentId);
  }

  setConversationMembers(
    conversationType: ConversationType,
    conversationId: string,
    members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
  ): void {
    setConversationMemberRecords(this.kdb, conversationType, conversationId, members);
  }

  resolveConversationMembers(
    conversationType: ConversationType,
    conversationId: string,
  ): ResolvedConversationMember[] {
    const direct = listDirectConversationMembers(this.kdb, conversationType, conversationId);
    if (conversationType !== "thread") return direct;
    const thread = this.getThread(conversationId);
    if (!thread) return direct;
    const channelMembers = listDirectConversationMembers(this.kdb, "channel", thread.channelId);
    if (direct.length === 0) return channelMembers;

    const channelWsByAgent = new Map(
      channelMembers.map((m) => [m.agent.id, m.runWorkspaceId] as const),
    );
    return direct.map((m) => ({
      ...m,
      runWorkspaceId: m.runWorkspaceId ?? channelWsByAgent.get(m.agent.id) ?? null,
    }));
  }

  resolveConversationAgents(conversationType: ConversationType, conversationId: string): Agent[] {
    return this.resolveConversationMembers(conversationType, conversationId).map((m) => m.agent);
  }

  resolveConversationProject(
    conversationType: ConversationType,
    conversationId: string,
  ): Project | null {
    if (conversationType === "channel") {
      const ch = this.getChannel(conversationId);
      return ch ? this.getProject(ch.projectId) : null;
    }
    const thr = this.getThread(conversationId);
    return thr ? this.getProject(thr.projectId) : null;
  }

  resolveConversationOrgId(
    conversationType: ConversationType,
    conversationId: string,
  ): string | null {
    if (conversationType === "channel") {
      return this.getChannel(conversationId)?.orgId ?? null;
    }
    return this.getThread(conversationId)?.orgId ?? null;
  }

  createMessage(input: {
    orgId: string;
    conversationType: ConversationType;
    conversationId: string;
    senderType: SenderType;
    senderId: string;
    kind?: string;
    body: string;
    content?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    replyToId?: string | null;
  }): Message {
    return createMessageRecord(this.kdb, input);
  }

  getMessage(id: string): Message | null {
    return getMessageRecord(this.kdb, id);
  }

  listMessages(
    conversationType: ConversationType,
    conversationId: string,
    limitOrOptions: number | ListMessagesOptions = 100,
  ): Message[] {
    return listMessageRecords(this.kdb, conversationType, conversationId, limitOrOptions);
  }

  updateMessage(id: string, patch: { body?: string; metadata?: Record<string, unknown> }): Message {
    return updateMessageRecord(this.kdb, id, patch);
  }

  deleteMessage(id: string): void {
    this.kdb.db.delete(messages).where(eq(messages.id, id)).run();
  }

  hasRepliesToMessage(messageId: string): boolean {
    const row = this.kdb.sqlite
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM messages WHERE reply_to_id = ? LIMIT 1",
      )
      .get(messageId);
    return Boolean(row);
  }

  addMessageAttachments(items: StoredAttachmentRecord[]): Attachment[] {
    return createAttachmentRecords(this.kdb, items);
  }

  listMessageAttachments(messageId: string): StoredAttachmentRecord[] {
    return listMessageAttachmentRecords(this.kdb, messageId);
  }

  getAttachment(id: string): StoredAttachmentRecord | null {
    return getAttachmentRecord(this.kdb, id);
  }

  updateAgentMcpConfig(agentId: string, mcpConfig: AgentMcpConfig): Agent {
    return updateAgentMcpConfigRecord(this.kdb, agentId, mcpConfig);
  }

  getAgentSession(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
  ): cs.AgentSessionRecord | null {
    return cs.getAgentSessionRecord(this.kdb, agentId, conversationType, conversationId);
  }

  upsertAgentSession(input: {
    agentId: string;
    conversationType: ConversationType;
    conversationId: string;
    providerSessionId: string;
    status: string;
  }): void {
    cs.upsertAgentSessionRecord(this.kdb, input);
  }

  resetAgentSessionContext(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
    startedAt = Date.now(),
  ): void {
    cs.resetAgentSessionContextRecord(
      this.kdb,
      agentId,
      conversationType,
      conversationId,
      startedAt,
    );
  }

  setAgentSessionContextStartedAt(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
    startedAt = Date.now(),
  ): void {
    cs.setAgentSessionContextStartedAtRecord(
      this.kdb,
      agentId,
      conversationType,
      conversationId,
      startedAt,
    );
  }

  setAgentSessionContextUsage(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
    usage: ContextUsage | null,
  ): void {
    cs.setAgentSessionContextUsageRecord(
      this.kdb,
      agentId,
      conversationType,
      conversationId,
      usage,
    );
  }

  getUserPreferences(userId: string): UserPreferences {
    return getUserPreferencesRecord(this.kdb, userId);
  }

  updateUserPreferences(userId: string, prefs: Partial<UserPreferences>): UserPreferences {
    return upsertUserPreferencesRecord(this.kdb, userId, prefs);
  }

  getConversationContext(
    conversationType: ConversationType,
    conversationId: string,
  ): ConversationContext {
    return getConversationContextRecord(this.kdb, conversationType, conversationId);
  }

  searchProject(projectId: string, query: string, limit = 30): ProjectSearchHit[] {
    return searchProjectRecords(this.kdb, projectId, query, limit);
  }

  exportThreadMarkdown(
    threadId: string,
    options?: { includeProcess?: boolean },
  ): { filename: string; markdown: string } | null {
    return exportThreadMarkdownRecord(this.kdb, threadId, options);
  }
}
