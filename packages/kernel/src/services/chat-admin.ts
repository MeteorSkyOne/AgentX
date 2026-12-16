import {
  type Agent,
  type AgentEnvPatch,
  type AgentFlags,
  AgentFlagsSchema,
  type AgentMcpConfig,
  AgentMcpConfigSchema,
  type Channel,
  ChannelSettingsSchema,
  type Project,
  type SystemPromptMode,
  type Thread,
} from "@agentx/protocol";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import {
  agentSessions,
  agents,
  channels,
  conversationMembers,
  projects,
  threads,
} from "../db/schema.ts";
import { mapChannelRow } from "./chat-channels.ts";
import { mapAgentRow, parseJson } from "./chat-records.ts";
import { validateTeamBudget } from "./orchestrator-team-protocol.ts";

export interface UpdateAgentInput {
  name?: string;
  handle?: string;
  kind?: string;
  description?: string;
  systemPrompt?: string;
  systemPromptMode?: SystemPromptMode;
  model?: string;
  effort?: string;
  defaultWorkspaceId?: string | null;
  flags?: Partial<AgentFlags>;
  mcpConfig?: AgentMcpConfig;
  runtimeConfig?: Record<string, unknown>;
  env?: Record<string, string>;
  envPatch?: AgentEnvPatch;
}

export function updateProjectRecord(
  kdb: KernelDatabase,
  projectId: string,
  patch: { name?: string; workspaceId?: string },
): Project {
  const existing = kdb.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!existing) throw new Error(`Project "${projectId}" not found`);

  const now = Date.now();
  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  const nextWs = patch.workspaceId !== undefined ? patch.workspaceId : existing.workspaceId;
  kdb.db
    .update(projects)
    .set({ name: nextName, workspaceId: nextWs, updatedAt: now })
    .where(eq(projects.id, projectId))
    .run();

  return { ...existing, name: nextName, workspaceId: nextWs, updatedAt: now };
}

export function deleteProjectRecord(kdb: KernelDatabase, projectId: string): void {
  const existing = kdb.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!existing) throw new Error(`Project "${projectId}" not found`);
  kdb.db.delete(projects).where(eq(projects.id, projectId)).run();
}

export function updateChannelRecord(
  kdb: KernelDatabase,
  channelId: string,
  patch: { name?: string; settings?: { teamMaxBatches?: number; teamMaxRuns?: number } },
): Channel {
  const existing = kdb.db.select().from(channels).where(eq(channels.id, channelId)).get();
  if (!existing) throw new Error(`Channel "${channelId}" not found`);

  const currentSettings = ChannelSettingsSchema.parse(parseJson(existing.settingsJson, {}));
  const nextSettings = patch.settings
    ? {
        teamMaxBatches: patch.settings.teamMaxBatches ?? currentSettings.teamMaxBatches,
        teamMaxRuns: patch.settings.teamMaxRuns ?? currentSettings.teamMaxRuns,
      }
    : currentSettings;
  validateTeamBudget(nextSettings.teamMaxBatches, nextSettings.teamMaxRuns);

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  const now = Date.now();
  kdb.db
    .update(channels)
    .set({ name: nextName, settingsJson: JSON.stringify(nextSettings), updatedAt: now })
    .where(eq(channels.id, channelId))
    .run();

  return {
    ...mapChannelRow(existing),
    name: nextName,
    settings: nextSettings,
    updatedAt: now,
  };
}

export function archiveChannelRecord(kdb: KernelDatabase, channelId: string): void {
  const existing = kdb.db.select().from(channels).where(eq(channels.id, channelId)).get();
  if (!existing) throw new Error(`Channel "${channelId}" not found`);
  const now = Date.now();
  kdb.db
    .update(channels)
    .set({ archivedAt: existing.archivedAt ?? now, updatedAt: now })
    .where(eq(channels.id, channelId))
    .run();
}

export function updateThreadRecord(
  kdb: KernelDatabase,
  threadId: string,
  patch: { title?: string; archived?: boolean },
): Thread {
  const existing = kdb.db.select().from(threads).where(eq(threads.id, threadId)).get();
  if (!existing) throw new Error(`Thread "${threadId}" not found`);

  const now = Date.now();
  const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
  const nextArchivedAt =
    patch.archived === undefined
      ? (existing.archivedAt ?? null)
      : patch.archived
        ? (existing.archivedAt ?? now)
        : null;

  // Renaming a post must not move it to the top of the forum.
  const updatedAt = nextArchivedAt === (existing.archivedAt ?? null) ? existing.updatedAt : now;
  kdb.db
    .update(threads)
    .set({ title: nextTitle, archivedAt: nextArchivedAt, updatedAt })
    .where(eq(threads.id, threadId))
    .run();

  return {
    id: existing.id,
    orgId: existing.orgId,
    projectId: existing.projectId,
    channelId: existing.channelId,
    title: nextTitle,
    createdBy: existing.createdBy,
    archivedAt: nextArchivedAt,
    createdAt: existing.createdAt,
    updatedAt,
  };
}

export function archiveThreadRecord(kdb: KernelDatabase, threadId: string): void {
  updateThreadRecord(kdb, threadId, { archived: true });
}

export function deleteThreadRecord(kdb: KernelDatabase, threadId: string): void {
  kdb.sqlite.transaction(() => {
    kdb.db
      .delete(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationType, "thread"),
          eq(conversationMembers.conversationId, threadId),
        ),
      )
      .run();
    kdb.db.delete(threads).where(eq(threads.id, threadId)).run();
  })();
}

export function mergeAgentEnv(
  existingEnv: Record<string, string>,
  env?: Record<string, string>,
  envPatch?: AgentEnvPatch,
): Record<string, string> {
  let next: Record<string, string> = { ...existingEnv };
  if (env !== undefined) {
    const replaced: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      const key = k.trim();
      if (!key) continue;
      if (v === "[REDACTED]") {
        if (existingEnv[key] !== undefined) {
          replaced[key] = existingEnv[key];
        }
      } else {
        replaced[key] = v;
      }
    }
    next = replaced;
  }
  if (envPatch) {
    for (const k of envPatch.unset) {
      delete next[k.trim()];
    }
    for (const [k, v] of Object.entries(envPatch.set)) {
      const key = k.trim();
      if (!key) continue;
      if (v === "[REDACTED]" && existingEnv[key] !== undefined) {
        next[key] = existingEnv[key];
      } else if (v !== "[REDACTED]") {
        next[key] = v;
      }
    }
  }
  return next;
}

export function updateAgentRecord(
  kdb: KernelDatabase,
  agentId: string,
  patch: UpdateAgentInput,
): Agent {
  const existing = kdb.db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .get();
  if (!existing) throw new Error(`Agent "${agentId}" not found`);

  const cur = mapAgentRow(existing);
  const now = Date.now();
  let nextHandle = existing.handle;
  if (patch.handle !== undefined) {
    nextHandle = patch.handle.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(nextHandle)) {
      throw new Error("Invalid agent handle");
    }
    if (nextHandle !== existing.handle) {
      const conflict = kdb.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.orgId, existing.orgId), eq(agents.handle, nextHandle)))
        .get();
      if (conflict && conflict.id !== agentId) {
        throw new Error(`Invalid handle: agent handle "${nextHandle}" is already in use`);
      }
    }
  }

  const nextFlags = patch.flags
    ? AgentFlagsSchema.parse({ ...cur.flags, ...patch.flags })
    : cur.flags;
  const nextMcp = patch.mcpConfig ? AgentMcpConfigSchema.parse(patch.mcpConfig) : cur.mcpConfig;
  const nextEnv = mergeAgentEnv(cur.env, patch.env, patch.envPatch);
  const nextRuntime = patch.runtimeConfig ?? cur.runtimeConfig;

  const nextRow = {
    name: patch.name !== undefined ? patch.name.trim() : existing.name,
    handle: nextHandle,
    kind: patch.kind !== undefined ? patch.kind : existing.kind,
    description: patch.description !== undefined ? patch.description : existing.description,
    systemPrompt: patch.systemPrompt !== undefined ? patch.systemPrompt : existing.systemPrompt,
    systemPromptMode:
      patch.systemPromptMode !== undefined ? patch.systemPromptMode : existing.systemPromptMode,
    model: patch.model !== undefined ? patch.model : existing.model,
    effort: patch.effort !== undefined ? patch.effort : existing.effort,
    defaultWorkspaceId:
      patch.defaultWorkspaceId !== undefined
        ? patch.defaultWorkspaceId
        : existing.defaultWorkspaceId,
    flagsJson: JSON.stringify(nextFlags),
    envJson: JSON.stringify(nextEnv),
    mcpConfigJson: JSON.stringify(nextMcp),
    runtimeConfigJson: JSON.stringify(nextRuntime),
    updatedAt: now,
  };

  kdb.db.update(agents).set(nextRow).where(eq(agents.id, agentId)).run();
  return mapAgentRow({ ...existing, ...nextRow });
}

export function deleteAgentRecord(kdb: KernelDatabase, agentId: string): void {
  const existing = kdb.db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .get();
  if (!existing) throw new Error(`Agent "${agentId}" not found`);

  const now = Date.now();
  const mangledHandle = `${existing.handle}__deleted_${agentId}`;
  const nextFlags = AgentFlagsSchema.parse({
    ...parseJson(existing.flagsJson, {}),
    enabled: false,
  });

  kdb.sqlite.transaction(() => {
    // Keep post restrictions until their members are replaced, even after soft deletion.
    kdb.db
      .delete(conversationMembers)
      .where(
        and(
          eq(conversationMembers.agentId, agentId),
          eq(conversationMembers.conversationType, "channel"),
        ),
      )
      .run();
    kdb.db.delete(agentSessions).where(eq(agentSessions.agentId, agentId)).run();
    kdb.db
      .update(agents)
      .set({
        handle: mangledHandle,
        flagsJson: JSON.stringify(nextFlags),
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(agents.id, agentId))
      .run();
  })();
}

export function listAgentChannelRecords(kdb: KernelDatabase, agentId: string): Channel[] {
  return kdb.db
    .select({ channel: channels })
    .from(conversationMembers)
    .innerJoin(channels, eq(conversationMembers.conversationId, channels.id))
    .where(
      and(
        eq(conversationMembers.agentId, agentId),
        eq(conversationMembers.conversationType, "channel"),
        isNull(channels.archivedAt),
      ),
    )
    .orderBy(asc(channels.createdAt))
    .all()
    .map((r) => mapChannelRow(r.channel));
}
