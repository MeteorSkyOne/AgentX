import {
  type Channel,
  ChannelSettingsSchema,
  type ChannelType,
  type ConversationType,
  IdPrefix,
  newId,
} from "@agentx/protocol";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { channels, threads } from "../db/schema.ts";
import { validateTeamBudget } from "./orchestrator-team-protocol.ts";

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapChannelRow(r: typeof channels.$inferSelect): Channel {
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

export function createChannelRecord(
  kdb: KernelDatabase,
  input: {
    orgId: string;
    projectId: string;
    type: ChannelType;
    name: string;
    teamMaxBatches?: number;
    teamMaxRuns?: number;
  },
): Channel {
  const now = Date.now();
  const id = newId(IdPrefix.channel);
  const settings = ChannelSettingsSchema.parse({
    teamMaxBatches: input.teamMaxBatches,
    teamMaxRuns: input.teamMaxRuns,
  });
  kdb.db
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

export function listChannelRecords(kdb: KernelDatabase, projectId: string): Channel[] {
  return kdb.db
    .select()
    .from(channels)
    .where(and(eq(channels.projectId, projectId), isNull(channels.archivedAt)))
    .orderBy(asc(channels.createdAt))
    .all()
    .map(mapChannelRow);
}

export function updateChannelSettingsRecord(
  kdb: KernelDatabase,
  channelId: string,
  patch: { teamMaxBatches?: number; teamMaxRuns?: number },
): Channel {
  const existing = kdb.db.select().from(channels).where(eq(channels.id, channelId)).get();
  if (!existing) {
    throw new Error(`Channel "${channelId}" not found`);
  }
  const current = ChannelSettingsSchema.parse(parseJson(existing.settingsJson, {}));
  const next = {
    teamMaxBatches: patch.teamMaxBatches ?? current.teamMaxBatches,
    teamMaxRuns: patch.teamMaxRuns ?? current.teamMaxRuns,
  };
  validateTeamBudget(next.teamMaxBatches, next.teamMaxRuns);

  const now = Date.now();
  kdb.db
    .update(channels)
    .set({ settingsJson: JSON.stringify(next), updatedAt: now })
    .where(eq(channels.id, channelId))
    .run();

  return {
    ...mapChannelRow(existing),
    settings: next,
    updatedAt: now,
  };
}

export function resolveConversationChannelRecord(
  kdb: KernelDatabase,
  conversationType: ConversationType,
  conversationId: string,
): Channel | null {
  if (conversationType === "channel") {
    const row = kdb.db.select().from(channels).where(eq(channels.id, conversationId)).get();
    return row ? mapChannelRow(row) : null;
  }
  const thread = kdb.db.select().from(threads).where(eq(threads.id, conversationId)).get();
  if (!thread) return null;
  const row = kdb.db.select().from(channels).where(eq(channels.id, thread.channelId)).get();
  return row ? mapChannelRow(row) : null;
}
