import {
  type Agent,
  type AgentMcpConfig,
  AgentMcpConfigSchema,
  type Attachment,
  type ContextUsage,
  ContextUsageSchema,
  type ConversationContext,
  type ConversationType,
  type UserPreferences,
  UserPreferencesSchema,
} from "@agentx/protocol";
import { and, eq, inArray } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agentSessions, agents, attachments, userPreferences } from "../db/schema.ts";
import { mapAgentRow, parseJson } from "./chat-records.ts";

export interface StoredAttachmentRecord extends Attachment {
  orgId: string;
  storagePath: string;
}

export function getAttachmentRecord(
  kdb: KernelDatabase,
  id: string,
): StoredAttachmentRecord | null {
  const row = kdb.db.select().from(attachments).where(eq(attachments.id, id)).get();
  if (!row) return null;
  return {
    id: row.id,
    messageId: row.messageId,
    orgId: row.orgId,
    filename: row.filename,
    contentType: row.contentType,
    kind: (row.kind === "image" || row.kind === "text" ? row.kind : "file") as Attachment["kind"],
    sizeBytes: row.sizeBytes,
    storagePath: row.storagePath,
    createdAt: row.createdAt,
  };
}

export function createAttachmentRecords(
  kdb: KernelDatabase,
  items: StoredAttachmentRecord[],
): Attachment[] {
  if (items.length === 0) return [];
  kdb.sqlite.transaction(() => {
    for (const item of items) {
      kdb.db
        .insert(attachments)
        .values({
          id: item.id,
          messageId: item.messageId,
          orgId: item.orgId,
          filename: item.filename,
          contentType: item.contentType,
          kind: item.kind,
          sizeBytes: item.sizeBytes,
          storagePath: item.storagePath,
          createdAt: item.createdAt,
        })
        .run();
    }
  })();
  return items.map(({ id, messageId, filename, contentType, kind, sizeBytes, createdAt }) => ({
    id,
    messageId,
    filename,
    contentType,
    kind,
    sizeBytes,
    createdAt,
  }));
}

export function listMessageAttachmentRecords(
  kdb: KernelDatabase,
  messageId: string,
): StoredAttachmentRecord[] {
  return kdb.db
    .select()
    .from(attachments)
    .where(eq(attachments.messageId, messageId))
    .all()
    .map((r) => ({
      id: r.id,
      messageId: r.messageId,
      orgId: r.orgId,
      filename: r.filename,
      contentType: r.contentType,
      kind: (r.kind === "image" || r.kind === "text" ? r.kind : "file") as Attachment["kind"],
      sizeBytes: r.sizeBytes,
      storagePath: r.storagePath,
      createdAt: r.createdAt,
    }));
}

export function listAttachmentsByMessageIds(
  kdb: KernelDatabase,
  messageIds: string[],
): Map<string, Attachment[]> {
  const byMsg = new Map<string, Attachment[]>();
  if (messageIds.length === 0) return byMsg;
  const rows = kdb.db
    .select()
    .from(attachments)
    .where(inArray(attachments.messageId, messageIds))
    .all();
  for (const a of rows) {
    const list = byMsg.get(a.messageId) ?? [];
    list.push({
      id: a.id,
      messageId: a.messageId,
      filename: a.filename,
      contentType: a.contentType,
      kind: (a.kind === "image" || a.kind === "text" ? a.kind : "file") as Attachment["kind"],
      sizeBytes: a.sizeBytes,
      createdAt: a.createdAt,
    });
    byMsg.set(a.messageId, list);
  }
  return byMsg;
}

export function updateAgentMcpConfigRecord(
  kdb: KernelDatabase,
  agentId: string,
  mcpConfig: AgentMcpConfig,
): Agent {
  const existing = kdb.db.select().from(agents).where(eq(agents.id, agentId)).get();
  if (!existing) {
    throw new Error(`Agent "${agentId}" not found`);
  }
  const normalized = AgentMcpConfigSchema.parse(mcpConfig);
  const now = Date.now();
  kdb.db
    .update(agents)
    .set({ mcpConfigJson: JSON.stringify(normalized), updatedAt: now })
    .where(eq(agents.id, agentId))
    .run();
  return mapAgentRow({
    ...existing,
    mcpConfigJson: JSON.stringify(normalized),
    updatedAt: now,
  });
}

export function getUserPreferencesRecord(kdb: KernelDatabase, userId: string): UserPreferences {
  const row = kdb.db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).get();
  if (!row) return UserPreferencesSchema.parse({});
  return UserPreferencesSchema.parse(parseJson(row.preferencesJson, {}));
}

export function upsertUserPreferencesRecord(
  kdb: KernelDatabase,
  userId: string,
  prefs: Partial<UserPreferences>,
): UserPreferences {
  const existing = getUserPreferencesRecord(kdb, userId);
  const merged = UserPreferencesSchema.parse({ ...existing, ...prefs });
  const now = Date.now();
  kdb.db
    .insert(userPreferences)
    .values({
      userId,
      preferencesJson: JSON.stringify(merged),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: {
        preferencesJson: JSON.stringify(merged),
        updatedAt: now,
      },
    })
    .run();
  return merged;
}

export function getConversationContextRecord(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
): ConversationContext {
  const rows = kdb.db
    .select({
      agentId: agentSessions.agentId,
      agentName: agents.name,
      kind: agents.kind,
      model: agents.model,
      sessionId: agentSessions.providerSessionId,
      contextUsageJson: agentSessions.contextUsageJson,
      updatedAt: agentSessions.updatedAt,
    })
    .from(agentSessions)
    .innerJoin(agents, eq(agentSessions.agentId, agents.id))
    .where(
      and(
        eq(agentSessions.conversationType, conversationType),
        eq(agentSessions.conversationId, conversationId),
      ),
    )
    .all();

  const sessions = rows.map((r) => {
    let usage: ContextUsage | null = null;
    if (r.contextUsageJson) {
      const parsed = ContextUsageSchema.safeParse(parseJson(r.contextUsageJson, null));
      if (parsed.success) usage = parsed.data;
    }
    return {
      agentId: r.agentId,
      agentName: r.agentName,
      kind: r.kind,
      sessionId: r.sessionId,
      model: usage?.model ?? (r.model || null),
      contextTokens: usage?.totalTokens,
      contextWindow:
        usage?.contextWindowTokens && usage.contextWindowTokens > 0
          ? usage.contextWindowTokens
          : undefined,
      updatedAt: r.updatedAt,
    };
  });

  return {
    conversationType,
    conversationId,
    sessions,
  };
}
