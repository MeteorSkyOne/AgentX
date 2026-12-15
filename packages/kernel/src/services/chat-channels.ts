import {
  type Channel,
  ChannelSettingsSchema,
  type ChannelType,
  type ConversationType,
  IdPrefix,
  newId,
  type Project,
  type Thread,
  type Workspace,
} from "@agentx/protocol";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { channels, projects, threads, workspaces } from "../db/schema.ts";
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

export function listChannelsByOrgRecords(kdb: KernelDatabase, orgId: string): Channel[] {
  return kdb.db
    .select()
    .from(channels)
    .where(and(eq(channels.orgId, orgId), isNull(channels.archivedAt)))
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

export function createWorkspaceRecord(
  kdb: KernelDatabase,
  input: { orgId: string; name: string; path: string; type?: string; createdBy: string },
): Workspace {
  const now = Date.now();
  const id = newId(IdPrefix.workspace);
  const type = input.type ?? "local";
  kdb.db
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

export function getWorkspaceRecord(kdb: KernelDatabase, id: string): Workspace | null {
  const r = kdb.db.select().from(workspaces).where(eq(workspaces.id, id)).get();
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

export function listWorkspaceRecords(kdb: KernelDatabase, orgId: string): Workspace[] {
  return kdb.db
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

export function createProjectRecord(
  kdb: KernelDatabase,
  input: { orgId: string; name: string; workspaceId: string; createdBy: string },
): Project {
  const now = Date.now();
  const id = newId(IdPrefix.project);
  kdb.db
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

export function createThreadRecord(
  kdb: KernelDatabase,
  input: { orgId: string; projectId: string; channelId: string; title: string; createdBy: string },
): Thread {
  const now = Date.now();
  const id = newId(IdPrefix.thread);
  kdb.db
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

export function listThreadRecords(kdb: KernelDatabase, channelId: string): Thread[] {
  return kdb.db
    .select()
    .from(threads)
    .where(and(eq(threads.channelId, channelId), isNull(threads.archivedAt)))
    .orderBy(desc(threads.updatedAt), desc(threads.createdAt))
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

export function getThreadRecord(kdb: KernelDatabase, threadId: string): Thread | null {
  const r = kdb.db.select().from(threads).where(eq(threads.id, threadId)).get();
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
