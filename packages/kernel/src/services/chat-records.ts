import {
  type Agent,
  AgentFlagsSchema,
  AgentMcpConfigSchema,
  type ConversationType,
  IdPrefix,
  type Message,
  newId,
  type SenderType,
  type SystemPromptMode,
} from "@agentx/protocol";
import { and, asc, eq } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agentSessions, agents, conversationMembers, messages } from "../db/schema.ts";

export function createAgentRecord(
  kdb: KernelDatabase,
  input: {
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
  },
): Agent {
  const now = Date.now();
  const id = newId(IdPrefix.agent);
  const handle = input.handle.trim().toLowerCase();
  const flags = AgentFlagsSchema.parse({});
  const mcpConfig = AgentMcpConfigSchema.parse({});
  const env = input.env ?? {};

  kdb.db
    .insert(agents)
    .values({
      id,
      orgId: input.orgId,
      kind: input.kind,
      name: input.name.trim(),
      handle,
      description: input.description ?? "",
      systemPrompt: input.systemPrompt ?? "",
      systemPromptMode: input.systemPromptMode ?? "append",
      model: input.model ?? "",
      effort: input.effort ?? "",
      configWorkspaceId: input.configWorkspaceId,
      defaultWorkspaceId: input.defaultWorkspaceId ?? null,
      flagsJson: JSON.stringify(flags),
      envJson: JSON.stringify(env),
      mcpConfigJson: JSON.stringify(mcpConfig),
      runtimeConfigJson: "{}",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return {
    id,
    orgId: input.orgId,
    kind: input.kind,
    name: input.name.trim(),
    handle,
    description: input.description ?? "",
    systemPrompt: input.systemPrompt ?? "",
    systemPromptMode: input.systemPromptMode ?? "append",
    model: input.model ?? "",
    effort: input.effort ?? "",
    configWorkspaceId: input.configWorkspaceId,
    defaultWorkspaceId: input.defaultWorkspaceId ?? null,
    flags,
    env,
    mcpConfig,
    runtimeConfig: {},
    createdAt: now,
    updatedAt: now,
  };
}

export function mapAgentRow(r: typeof agents.$inferSelect): Agent {
  return {
    id: r.id,
    orgId: r.orgId,
    kind: r.kind,
    name: r.name,
    handle: r.handle,
    description: r.description,
    systemPrompt: r.systemPrompt,
    systemPromptMode: r.systemPromptMode as SystemPromptMode,
    model: r.model,
    effort: r.effort,
    configWorkspaceId: r.configWorkspaceId,
    defaultWorkspaceId: r.defaultWorkspaceId ?? null,
    flags: AgentFlagsSchema.parse(parseJson(r.flagsJson, {})),
    env: parseJson(r.envJson, {}),
    mcpConfig: AgentMcpConfigSchema.parse(parseJson(r.mcpConfigJson, {})),
    runtimeConfig: parseJson(r.runtimeConfigJson, {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function setConversationMemberRecords(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
  members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
): void {
  const now = Date.now();
  kdb.sqlite.transaction(() => {
    kdb.db
      .delete(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationType, conversationType),
          eq(conversationMembers.conversationId, conversationId),
        ),
      )
      .run();

    for (const m of members) {
      kdb.db
        .insert(conversationMembers)
        .values({
          conversationType,
          conversationId,
          agentId: m.agentId,
          runWorkspaceId: m.runWorkspaceId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  })();
}

export interface ResolvedConversationMember {
  agent: Agent;
  runWorkspaceId: string | null;
}

export function listDirectConversationMembers(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
): ResolvedConversationMember[] {
  return kdb.db
    .select({ agent: agents, runWorkspaceId: conversationMembers.runWorkspaceId })
    .from(conversationMembers)
    .innerJoin(agents, eq(conversationMembers.agentId, agents.id))
    .where(
      and(
        eq(conversationMembers.conversationType, conversationType),
        eq(conversationMembers.conversationId, conversationId),
      ),
    )
    .all()
    .map((r) => ({
      agent: mapAgentRow(r.agent),
      runWorkspaceId: r.runWorkspaceId ?? null,
    }));
}

export function listDirectConversationAgents(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
): Agent[] {
  return listDirectConversationMembers(kdb, conversationType, conversationId).map((m) => m.agent);
}

export function createMessageRecord(
  kdb: KernelDatabase,
  input: {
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
  },
): Message {
  const now = Date.now();
  const id = newId(IdPrefix.message);
  const kind = input.kind ?? "text";
  const metadata = input.metadata ?? {};

  kdb.db
    .insert(messages)
    .values({
      id,
      orgId: input.orgId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      senderType: input.senderType,
      senderId: input.senderId,
      kind,
      body: input.body,
      contentJson: input.content ? JSON.stringify(input.content) : null,
      metadataJson: JSON.stringify(metadata),
      replyToId: input.replyToId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return {
    id,
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: input.senderType,
    senderId: input.senderId,
    kind,
    body: input.body,
    content: input.content,
    metadata,
    replyToId: input.replyToId ?? null,
    attachments: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function listMessageRecords(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
  limit = 100,
): Message[] {
  return kdb.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.conversationType, conversationType),
        eq(messages.conversationId, conversationId),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(limit)
    .all()
    .map(mapMessageRow);
}

export function updateMessageRecord(
  kdb: KernelDatabase,
  id: string,
  patch: { body?: string; metadata?: Record<string, unknown> },
): Message {
  const existing = kdb.db.select().from(messages).where(eq(messages.id, id)).get();
  if (!existing) throw new Error(`Message "${id}" not found`);
  const now = Date.now();
  const nextBody = patch.body ?? existing.body;
  const nextMeta = patch.metadata ?? parseJson(existing.metadataJson, {});

  kdb.db
    .update(messages)
    .set({ body: nextBody, metadataJson: JSON.stringify(nextMeta), updatedAt: now })
    .where(eq(messages.id, id))
    .run();

  return mapMessageRow({
    ...existing,
    body: nextBody,
    metadataJson: JSON.stringify(nextMeta),
    updatedAt: now,
  });
}

export function mapMessageRow(r: typeof messages.$inferSelect): Message {
  return {
    id: r.id,
    orgId: r.orgId,
    conversationType: r.conversationType as ConversationType,
    conversationId: r.conversationId,
    senderType: r.senderType as SenderType,
    senderId: r.senderId,
    kind: r.kind,
    body: r.body,
    content: r.contentJson ? parseJson(r.contentJson, undefined) : undefined,
    metadata: parseJson(r.metadataJson, {}),
    replyToId: r.replyToId ?? null,
    attachments: [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export interface AgentSessionRecord {
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  providerSessionId: string;
  status: string;
  updatedAt: number;
}

export function getAgentSessionRecord(
  kdb: KernelDatabase,
  agentId: string,
  conversationType: ConversationType,
  conversationId: string,
): AgentSessionRecord | null {
  const row = kdb.db
    .select()
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.agentId, agentId),
        eq(agentSessions.conversationType, conversationType),
        eq(agentSessions.conversationId, conversationId),
      ),
    )
    .get();
  if (!row) return null;
  return {
    agentId: row.agentId,
    conversationType: row.conversationType as ConversationType,
    conversationId: row.conversationId,
    providerSessionId: row.providerSessionId,
    status: row.status,
    updatedAt: row.updatedAt,
  };
}

export function upsertAgentSessionRecord(
  kdb: KernelDatabase,
  input: {
    agentId: string;
    conversationType: ConversationType;
    conversationId: string;
    providerSessionId: string;
    status: string;
  },
): void {
  const now = Date.now();
  kdb.db
    .insert(agentSessions)
    .values({
      agentId: input.agentId,
      conversationType: input.conversationType,
      conversationId: input.conversationId,
      providerSessionId: input.providerSessionId,
      status: input.status,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [agentSessions.agentId, agentSessions.conversationType, agentSessions.conversationId],
      set: {
        providerSessionId: input.providerSessionId,
        status: input.status,
        updatedAt: now,
      },
    })
    .run();
}

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
