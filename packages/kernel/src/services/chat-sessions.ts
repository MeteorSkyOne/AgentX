import { type ContextUsage, ContextUsageSchema, type ConversationType } from "@agentx/protocol";
import { and, eq } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agentSessions } from "../db/schema.ts";
import { parseJson } from "./chat-records.ts";

export interface AgentSessionRecord {
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  providerSessionId: string;
  status: string;
  contextStartedAt: number | null;
  contextUsage: ContextUsage | null;
  updatedAt: number;
}

function parseContextUsage(raw: string | null): ContextUsage | null {
  if (!raw) return null;
  const parsed = ContextUsageSchema.safeParse(parseJson(raw, null));
  return parsed.success ? parsed.data : null;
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
    contextStartedAt: row.contextStartedAt ?? null,
    contextUsage: parseContextUsage(row.contextUsageJson ?? null),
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

export function resetAgentSessionContextRecord(
  kdb: KernelDatabase,
  agentId: string,
  conversationType: ConversationType,
  conversationId: string,
  startedAt = Date.now(),
): void {
  kdb.db
    .insert(agentSessions)
    .values({
      agentId,
      conversationType,
      conversationId,
      providerSessionId: "",
      status: "idle",
      contextStartedAt: startedAt,
      contextUsageJson: null,
      updatedAt: startedAt,
    })
    .onConflictDoUpdate({
      target: [agentSessions.agentId, agentSessions.conversationType, agentSessions.conversationId],
      set: {
        providerSessionId: "",
        status: "idle",
        contextStartedAt: startedAt,
        contextUsageJson: null,
        updatedAt: startedAt,
      },
    })
    .run();
}

export function setAgentSessionContextStartedAtRecord(
  kdb: KernelDatabase,
  agentId: string,
  conversationType: ConversationType,
  conversationId: string,
  startedAt = Date.now(),
): void {
  kdb.db
    .insert(agentSessions)
    .values({
      agentId,
      conversationType,
      conversationId,
      providerSessionId: "",
      status: "idle",
      contextStartedAt: startedAt,
      updatedAt: startedAt,
    })
    .onConflictDoUpdate({
      target: [agentSessions.agentId, agentSessions.conversationType, agentSessions.conversationId],
      set: {
        contextStartedAt: startedAt,
        updatedAt: startedAt,
      },
    })
    .run();
}

export function setAgentSessionContextUsageRecord(
  kdb: KernelDatabase,
  agentId: string,
  conversationType: ConversationType,
  conversationId: string,
  usage: ContextUsage | null,
): void {
  const now = Date.now();
  const contextUsageJson = usage ? JSON.stringify(usage) : null;
  kdb.db
    .insert(agentSessions)
    .values({
      agentId,
      conversationType,
      conversationId,
      providerSessionId: "",
      status: "idle",
      contextUsageJson,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [agentSessions.agentId, agentSessions.conversationType, agentSessions.conversationId],
      set: {
        contextUsageJson,
        updatedAt: now,
      },
    })
    .run();
}
