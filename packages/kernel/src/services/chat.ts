import {
  type Agent,
  type Channel,
  ChannelSettingsSchema,
  type ChannelType,
  type ConversationType,
  IdPrefix,
  type Message,
  newId,
  type Project,
  type SenderType,
  type SystemPromptMode,
  type Thread,
  type Workspace,
} from "@agentx/protocol";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, channels, messages, projects, threads, workspaces } from "../db/schema.ts";
import {
  type AgentSessionRecord,
  createAgentRecord,
  createMessageRecord,
  getAgentSessionRecord,
  type ListMessagesOptions,
  listDirectConversationMembers,
  listMessageRecords,
  mapAgentRow,
  parseJson,
  type ResolvedConversationMember,
  setConversationMemberRecords,
  updateMessageRecord,
  upsertAgentSessionRecord,
} from "./chat-records.ts";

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
    const now = Date.now();
    const id = newId(IdPrefix.workspace);
    const type = input.type ?? "local";
    this.kdb.db
      .insert(workspaces)
      .values({
        id,
        orgId: input.orgId,
        type,
        name: input.name.trim(),
        path: input.path.trim(),
        configJson: "{}",
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return {
      id,
      orgId: input.orgId,
      type,
      name: input.name.trim(),
      path: input.path.trim(),
      config: {},
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
  }

  getWorkspace(id: string): Workspace | null {
    const r = this.kdb.db.select().from(workspaces).where(eq(workspaces.id, id)).get();
    if (!r) return null;
    return {
      id: r.id,
      orgId: r.orgId,
      type: r.type,
      name: r.name,
      path: r.path,
      config: parseJson(r.configJson, {}),
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  listWorkspaces(orgId: string): Workspace[] {
    return this.kdb.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.orgId, orgId))
      .orderBy(asc(workspaces.createdAt))
      .all()
      .map((r) => ({
        id: r.id,
        orgId: r.orgId,
        type: r.type,
        name: r.name,
        path: r.path,
        config: parseJson(r.configJson, {}),
        createdBy: r.createdBy,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
  }

  getProject(projectId: string): Project | null {
    return this.kdb.db.select().from(projects).where(eq(projects.id, projectId)).get() ?? null;
  }

  getChannel(channelId: string): Channel | null {
    const r = this.kdb.db.select().from(channels).where(eq(channels.id, channelId)).get();
    if (!r) return null;
    return {
      id: r.id,
      orgId: r.orgId,
      projectId: r.projectId,
      type: r.type as ChannelType,
      name: r.name,
      settings: ChannelSettingsSchema.parse(parseJson(r.settingsJson, {})),
      archivedAt: r.archivedAt ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  createProject(input: {
    orgId: string;
    name: string;
    workspaceId: string;
    createdBy: string;
  }): Project {
    const now = Date.now();
    const id = newId(IdPrefix.project);
    this.kdb.db
      .insert(projects)
      .values({
        id,
        orgId: input.orgId,
        name: input.name.trim(),
        workspaceId: input.workspaceId,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return {
      id,
      orgId: input.orgId,
      name: input.name.trim(),
      workspaceId: input.workspaceId,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
  }

  listProjects(orgId: string): Project[] {
    return this.kdb.db
      .select()
      .from(projects)
      .where(eq(projects.orgId, orgId))
      .orderBy(asc(projects.createdAt))
      .all();
  }

  createChannel(input: {
    orgId: string;
    projectId: string;
    type: ChannelType;
    name: string;
  }): Channel {
    const now = Date.now();
    const id = newId(IdPrefix.channel);
    const settings = ChannelSettingsSchema.parse({});
    this.kdb.db
      .insert(channels)
      .values({
        id,
        orgId: input.orgId,
        projectId: input.projectId,
        type: input.type,
        name: input.name.trim(),
        settingsJson: JSON.stringify(settings),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return {
      id,
      orgId: input.orgId,
      projectId: input.projectId,
      type: input.type,
      name: input.name.trim(),
      settings,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  listChannels(projectId: string): Channel[] {
    return this.kdb.db
      .select()
      .from(channels)
      .where(and(eq(channels.projectId, projectId), isNull(channels.archivedAt)))
      .orderBy(asc(channels.createdAt))
      .all()
      .map((r) => ({
        id: r.id,
        orgId: r.orgId,
        projectId: r.projectId,
        type: r.type as ChannelType,
        name: r.name,
        settings: ChannelSettingsSchema.parse(parseJson(r.settingsJson, {})),
        archivedAt: r.archivedAt ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
  }

  createThread(input: {
    orgId: string;
    projectId: string;
    channelId: string;
    title: string;
    createdBy: string;
  }): Thread {
    const now = Date.now();
    const id = newId(IdPrefix.thread);
    this.kdb.db
      .insert(threads)
      .values({
        id,
        orgId: input.orgId,
        projectId: input.projectId,
        channelId: input.channelId,
        title: input.title.trim(),
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return {
      id,
      orgId: input.orgId,
      projectId: input.projectId,
      channelId: input.channelId,
      title: input.title.trim(),
      createdBy: input.createdBy,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  listThreads(channelId: string): Thread[] {
    return this.kdb.db
      .select()
      .from(threads)
      .where(and(eq(threads.channelId, channelId), isNull(threads.archivedAt)))
      .orderBy(asc(threads.createdAt))
      .all()
      .map((r) => ({
        id: r.id,
        orgId: r.orgId,
        projectId: r.projectId,
        channelId: r.channelId,
        title: r.title,
        createdBy: r.createdBy,
        archivedAt: r.archivedAt ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
  }

  getThread(threadId: string): Thread | null {
    const r = this.kdb.db.select().from(threads).where(eq(threads.id, threadId)).get();
    if (!r) return null;
    return {
      id: r.id,
      orgId: r.orgId,
      projectId: r.projectId,
      channelId: r.channelId,
      title: r.title,
      createdBy: r.createdBy,
      archivedAt: r.archivedAt ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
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

  getAgentSession(
    agentId: string,
    conversationType: ConversationType,
    conversationId: string,
  ): AgentSessionRecord | null {
    return getAgentSessionRecord(this.kdb, agentId, conversationType, conversationId);
  }

  upsertAgentSession(input: {
    agentId: string;
    conversationType: ConversationType;
    conversationId: string;
    providerSessionId: string;
    status: string;
  }): void {
    upsertAgentSessionRecord(this.kdb, input);
  }
}
