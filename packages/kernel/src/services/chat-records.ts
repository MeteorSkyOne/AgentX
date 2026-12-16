import {
  type Agent,
  type AgentFlags,
  AgentFlagsSchema,
  type AgentMcpConfig,
  AgentMcpConfigSchema,
  type Attachment,
  type ConversationType,
  IdPrefix,
  type Message,
  type MessageReplyPreview,
  newId,
  type SenderType,
  type SystemPromptMode,
} from "@agentx/protocol";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, conversationMembers, messages, users } from "../db/schema.ts";
import { normalizeV1MessageMetadata } from "../migrate-v1-metadata.ts";
import { listAttachmentsByMessageIds } from "./chat-extras.ts";

export function formatAgentOriginalHandle(handle: string, agentId: string): string {
  const suffix = `__deleted_${agentId}`;
  return handle.endsWith(suffix) ? handle.slice(0, -suffix.length) : handle;
}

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
    flags?: Partial<AgentFlags>;
    mcpConfig?: Partial<AgentMcpConfig>;
    env?: Record<string, string>;
  },
): Agent {
  const now = Date.now();
  const id = newId(IdPrefix.agent);
  const handle = input.handle.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(handle)) {
    throw new Error("Invalid agent handle");
  }
  const existing = kdb.db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, input.orgId), eq(agents.handle, handle)))
    .get();
  if (existing) {
    throw new Error(`Invalid handle: agent handle "${handle}" is already in use`);
  }
  const flags = AgentFlagsSchema.parse(input.flags ?? {});
  const mcpConfig = AgentMcpConfigSchema.parse(input.mcpConfig ?? {});
  const env = input.env ?? {};

  const row = {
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
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  kdb.db.insert(agents).values(row).run();
  return mapAgentRow(row);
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
  workspaceInherited?: boolean;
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
        isNull(agents.deletedAt),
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

  const created: Message = {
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
  return input.replyToId ? (attachReplyPreviews(kdb, [created])[0] ?? created) : created;
}

export interface ListMessagesOptions {
  limit?: number;
  before?: string;
}

export function listMessageRecords(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
  limitOrOptions: number | ListMessagesOptions = 100,
): Message[] {
  const limit =
    typeof limitOrOptions === "number"
      ? limitOrOptions
      : Math.min(Math.max(limitOrOptions.limit ?? 100, 1), 500);
  const beforeId = typeof limitOrOptions === "number" ? undefined : limitOrOptions.before?.trim();

  const baseCond = and(
    eq(messages.conversationType, conversationType),
    eq(messages.conversationId, conversationId),
  );

  let whereCond = baseCond;
  if (beforeId) {
    const cursor = kdb.db
      .select({
        id: messages.id,
        createdAt: messages.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(messages)
      .where(and(eq(messages.id, beforeId), baseCond))
      .get();
    if (cursor) {
      whereCond = and(
        baseCond,
        or(
          lt(messages.createdAt, cursor.createdAt),
          and(eq(messages.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
        ),
      );
    }
  }

  // Fetch the newest page in DESC order using stable tie-breaker (createdAt, rowid), then reverse to ASC.
  const rows = kdb.db
    .select()
    .from(messages)
    .where(whereCond)
    .orderBy(desc(messages.createdAt), sql`rowid DESC`)
    .limit(limit)
    .all()
    .reverse();

  if (rows.length === 0) return [];

  const msgIds = rows.map((r) => r.id);
  const attByMessage = listAttachmentsByMessageIds(kdb, msgIds);

  return attachReplyPreviews(
    kdb,
    rows.map((r) => mapMessageRow(r, attByMessage.get(r.id) ?? [])),
  );
}

export function getMessageRecord(kdb: KernelDatabase, id: string): Message | null {
  const row = kdb.db.select().from(messages).where(eq(messages.id, id)).get();
  if (!row) return null;
  const msgAtts = listAttachmentsByMessageIds(kdb, [id]).get(id) ?? [];
  const msg = mapMessageRow(row, msgAtts);
  return msg.replyToId ? (attachReplyPreviews(kdb, [msg])[0] ?? msg) : msg;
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

  const msgAtts = listAttachmentsByMessageIds(kdb, [id]).get(id) ?? [];
  const msg = mapMessageRow(
    {
      ...existing,
      body: nextBody,
      metadataJson: JSON.stringify(nextMeta),
      updatedAt: now,
    },
    msgAtts,
  );
  return msg.replyToId ? (attachReplyPreviews(kdb, [msg])[0] ?? msg) : msg;
}

function attachReplyPreviews(kdb: KernelDatabase, items: Message[]): Message[] {
  const replyIds = Array.from(
    new Set(items.map((m) => m.replyToId?.trim()).filter((id): id is string => Boolean(id))),
  );
  if (replyIds.length === 0) return items;

  const refRows = kdb.db.select().from(messages).where(inArray(messages.id, replyIds)).all();
  const refById = new Map(refRows.map((r) => [r.id, r]));
  const userIds = Array.from(
    new Set(refRows.filter((r) => r.senderType === "user").map((r) => r.senderId)),
  );
  const agentIds = Array.from(
    new Set(refRows.filter((r) => r.senderType === "agent").map((r) => r.senderId)),
  );

  const userNames = new Map(
    userIds.length > 0
      ? kdb.db
          .select({ id: users.id, displayName: users.displayName, username: users.username })
          .from(users)
          .where(inArray(users.id, userIds))
          .all()
          .map((u) => [u.id, u.displayName || u.username] as const)
      : [],
  );
  const agentNames = new Map(
    agentIds.length > 0
      ? kdb.db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(inArray(agents.id, agentIds))
          .all()
          .map((a) => [a.id, a.name] as const)
      : [],
  );

  return items.map((m) => {
    const rid = m.replyToId?.trim();
    if (!rid) return m;
    const ref = refById.get(rid);
    const sameConv =
      ref &&
      ref.orgId === m.orgId &&
      ref.conversationType === m.conversationType &&
      ref.conversationId === m.conversationId;
    const replyTo: MessageReplyPreview = sameConv
      ? {
          id: ref.id,
          senderType: ref.senderType as SenderType,
          senderId: ref.senderId,
          senderName:
            ref.senderType === "user"
              ? (userNames.get(ref.senderId) ?? ref.senderId)
              : ref.senderType === "agent"
                ? (agentNames.get(ref.senderId) ?? ref.senderId)
                : "System",
          body: ref.body,
        }
      : { id: rid, senderType: "system", senderId: "", body: "", deleted: true };
    return { ...m, replyTo };
  });
}

export function mapMessageRow(
  r: typeof messages.$inferSelect,
  msgAttachments: Attachment[] = [],
): Message {
  const metadata = parseJson<Record<string, unknown>>(r.metadataJson, {}) ?? {};
  // Older v2 imports still have v1 keys in the stored message.
  if (r.senderType === "agent" && !metadata.runId) normalizeV1MessageMetadata(metadata);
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
    metadata,
    replyToId: r.replyToId ?? null,
    attachments: msgAttachments,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
