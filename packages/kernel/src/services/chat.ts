import type {
  Agent,
  AgentMcpConfig,
  Attachment,
  Channel,
  ContextUsage,
  ConversationContext,
  ConversationType,
  Message,
  Project,
  ProjectSearchHit,
  Thread,
  UserPreferences,
  Workspace,
} from "@agentx/protocol";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, channels, conversationMembers, messages, projects } from "../db/schema.ts";
import type { AttachmentStorageService } from "./attachment-storage.ts";
import * as ca from "./chat-admin.ts";
import * as cc from "./chat-channels.ts";
import * as ce from "./chat-extras.ts";
import * as cr from "./chat-records.ts";
import * as csearch from "./chat-search.ts";
import * as cs from "./chat-sessions.ts";

export type UpdateAgentInput = ca.UpdateAgentInput;

export class ChatService {
  constructor(
    private readonly kdb: KernelDatabase,
    private readonly attachmentStorage?: AttachmentStorageService,
  ) {}

  createWorkspace(input: Parameters<typeof cc.createWorkspaceRecord>[1]): Workspace {
    return cc.createWorkspaceRecord(this.kdb, input);
  }

  getWorkspace(id: string): Workspace | null {
    return cc.getWorkspaceRecord(this.kdb, id);
  }

  listWorkspaces(orgId: string): Workspace[] {
    return cc.listWorkspaceRecords(this.kdb, orgId);
  }

  getProject(projectId: string): Project | null {
    return this.kdb.db.select().from(projects).where(eq(projects.id, projectId)).get() ?? null;
  }

  createProject(input: Parameters<typeof cc.createProjectRecord>[1]): Project {
    return cc.createProjectRecord(this.kdb, input);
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
    return r ? cc.mapChannelRow(r) : null;
  }

  createChannel(input: Parameters<typeof cc.createChannelRecord>[1]): Channel {
    return cc.createChannelRecord(this.kdb, input);
  }

  listChannels(projectId: string): Channel[] {
    return cc.listChannelRecords(this.kdb, projectId);
  }

  listChannelsByOrg(orgId: string): Channel[] {
    return cc.listChannelsByOrgRecords(this.kdb, orgId);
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
    return cc.updateChannelSettingsRecord(this.kdb, channelId, patch);
  }

  resolveConversationChannel(
    conversationType: ConversationType,
    conversationId: string,
  ): Channel | null {
    return cc.resolveConversationChannelRecord(this.kdb, conversationType, conversationId);
  }

  createThread(input: Parameters<typeof cc.createThreadRecord>[1]): Thread {
    return cc.createThreadRecord(this.kdb, input);
  }

  listThreads(channelId: string): Thread[] {
    return cc.listThreadRecords(this.kdb, channelId);
  }

  getThread(threadId: string): Thread | null {
    return cc.getThreadRecord(this.kdb, threadId);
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

  createAgent(input: Parameters<typeof cr.createAgentRecord>[1]): Agent {
    return cr.createAgentRecord(this.kdb, input);
  }

  listAgents(orgId: string): Agent[] {
    return this.kdb.db
      .select()
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .orderBy(asc(agents.createdAt))
      .all()
      .map(cr.mapAgentRow);
  }

  getAgent(agentId: string): Agent | null {
    const row = this.kdb.db
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
      .get();
    return row ? cr.mapAgentRow(row) : null;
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
    cr.setConversationMemberRecords(this.kdb, conversationType, conversationId, members);
  }

  resolveConversationMembers(
    conversationType: ConversationType,
    conversationId: string,
  ): cr.ResolvedConversationMember[] {
    const thread = conversationType === "thread" ? this.getThread(conversationId) : null;
    if (!thread)
      return cr.listDirectConversationMembers(this.kdb, conversationType, conversationId);

    // A post narrows the current channel roster. Even if every selected agent has
    // since left, this post must not silently begin broadcasting to the whole channel.
    const scope = this.kdb.db
      .select({ id: conversationMembers.agentId, workspace: conversationMembers.runWorkspaceId })
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationType, "thread"),
          eq(conversationMembers.conversationId, conversationId),
        ),
      )
      .all();
    const overrides = new Map(scope.map((row) => [row.id, row.workspace]));
    return cr
      .listDirectConversationMembers(this.kdb, "channel", thread.channelId)
      .filter(({ agent }) => !overrides.size || overrides.has(agent.id))
      .map((m) => ({
        ...m,
        runWorkspaceId: overrides.get(m.agent.id) ?? m.runWorkspaceId,
        workspaceInherited: overrides.get(m.agent.id) == null,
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

  createMessage(input: Parameters<typeof cr.createMessageRecord>[1]): Message {
    return cr.createMessageRecord(this.kdb, input);
  }

  getMessage(id: string): Message | null {
    return cr.getMessageRecord(this.kdb, id);
  }

  listMessages(
    conversationType: ConversationType,
    conversationId: string,
    limitOrOptions: number | cr.ListMessagesOptions = 100,
  ): Message[] {
    return cr.listMessageRecords(this.kdb, conversationType, conversationId, limitOrOptions);
  }

  updateMessage(id: string, patch: { body?: string; metadata?: Record<string, unknown> }): Message {
    return cr.updateMessageRecord(this.kdb, id, patch);
  }

  deleteMessage(id: string): void {
    const files = this.attachmentStorage ? this.listMessageAttachments(id) : [];
    this.kdb.db.delete(messages).where(eq(messages.id, id)).run();
    // Wait for the cascading database delete before unlinking files, including queue removals.
    for (const file of files) this.attachmentStorage?.deleteFile(file.storagePath);
  }

  hasRepliesToMessage(messageId: string): boolean {
    const row = this.kdb.sqlite
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM messages WHERE reply_to_id = ? LIMIT 1",
      )
      .get(messageId);
    return Boolean(row);
  }

  addMessageAttachments(items: ce.StoredAttachmentRecord[]): Attachment[] {
    return ce.createAttachmentRecords(this.kdb, items);
  }

  listMessageAttachments(messageId: string): ce.StoredAttachmentRecord[] {
    return ce.listMessageAttachmentRecords(this.kdb, messageId);
  }

  getAttachment(id: string): ce.StoredAttachmentRecord | null {
    return ce.getAttachmentRecord(this.kdb, id);
  }

  updateAgentMcpConfig(agentId: string, mcpConfig: AgentMcpConfig): Agent {
    return ce.updateAgentMcpConfigRecord(this.kdb, agentId, mcpConfig);
  }

  getAgentSession(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
  ): cs.AgentSessionRecord | null {
    return cs.getAgentSessionRecord(this.kdb, agentId, conversationType, conversationId);
  }

  upsertAgentSession(input: Parameters<typeof cs.upsertAgentSessionRecord>[1]): void {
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
    return ce.getUserPreferencesRecord(this.kdb, userId);
  }

  updateUserPreferences(userId: string, prefs: Partial<UserPreferences>): UserPreferences {
    return ce.upsertUserPreferencesRecord(this.kdb, userId, prefs);
  }

  getConversationContext(
    conversationType: ConversationType,
    conversationId: string,
  ): ConversationContext {
    return ce.getConversationContextRecord(this.kdb, conversationType, conversationId);
  }

  searchProject(projectId: string, query: string, limit = 30): ProjectSearchHit[] {
    return csearch.searchProjectRecords(this.kdb, projectId, query, limit);
  }

  exportThreadMarkdown(
    threadId: string,
    options?: { includeProcess?: boolean },
  ): { filename: string; markdown: string } | null {
    return csearch.exportThreadMarkdownRecord(this.kdb, threadId, options);
  }

  exportThreadJson(threadId: string): { filename: string; data: csearch.ThreadExportJson } | null {
    return csearch.exportThreadJsonRecord(this.kdb, threadId);
  }
}
