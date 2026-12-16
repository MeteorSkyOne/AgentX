import type { KernelDatabase } from "./db/database.ts";
import {
  agents,
  attachments,
  channels,
  conversationMembers,
  messages,
  organizations,
  orgMembers,
  projects,
  threads,
  userPreferences,
  users,
  workspaces,
} from "./db/schema.ts";

export interface PreparedV1Data {
  users: Array<typeof users.$inferInsert>;
  userPreferences: Array<typeof userPreferences.$inferInsert>;
  organizations: Array<typeof organizations.$inferInsert>;
  orgMembers: Array<typeof orgMembers.$inferInsert>;
  workspaces: Array<typeof workspaces.$inferInsert>;
  projects: Array<typeof projects.$inferInsert>;
  channels: Array<typeof channels.$inferInsert>;
  threads: Array<typeof threads.$inferInsert>;
  agents: Array<typeof agents.$inferInsert>;
  conversationMembers: Array<typeof conversationMembers.$inferInsert>;
  messages: Array<typeof messages.$inferInsert>;
  attachments: Array<typeof attachments.$inferInsert>;
}

export interface V1RawCoreTables {
  users: Record<string, unknown>[];
  userPreferences: Record<string, unknown>[];
  organizations: Record<string, unknown>[];
  memberships: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
  projects: Record<string, unknown>[];
  channels: Record<string, unknown>[];
  threads: Record<string, unknown>[];
  botUsers: Record<string, unknown>[];
  agents: Record<string, unknown>[];
  channelAgents: Record<string, unknown>[];
  threadAgents: Record<string, unknown>[];
  bindings: Record<string, unknown>[];
  messages: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
}

const KNOWN_V2_RUNTIME_KINDS = new Set(["fake", "claude", "codex", "pi", "agy"]);

export function parseV1Timestamp(raw: unknown, warnings: string[], label: string): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  warnings.push(`Invalid timestamp for ${label}; defaulted to current time`);
  return Date.now();
}

export function parseV1OptionalTimestamp(
  raw: unknown,
  warnings: string[],
  label: string,
): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  return parseV1Timestamp(raw, warnings, label);
}

function normalizeRuntimeKind(kind: string): string {
  if (kind === "claude-persistent" || kind === "claude") return "claude";
  if (kind === "codex-persistent" || kind === "codex") return "codex";
  return kind;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeV1MessageMetadata(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...meta };
  const rawMetrics = asObject(out.metrics);
  if (rawMetrics) {
    const metrics: Record<string, unknown> = { ...rawMetrics };
    if (metrics.ttftMs === undefined && typeof rawMetrics.ttft_ms === "number") {
      metrics.ttftMs = rawMetrics.ttft_ms;
    }
    if (metrics.durationMs === undefined && typeof rawMetrics.duration_ms === "number") {
      metrics.durationMs = rawMetrics.duration_ms;
    }
    if (metrics.inputTokens === undefined && typeof rawMetrics.input_tokens === "number") {
      metrics.inputTokens = rawMetrics.input_tokens;
    }
    if (metrics.outputTokens === undefined && typeof rawMetrics.output_tokens === "number") {
      metrics.outputTokens = rawMetrics.output_tokens;
    }
    if (metrics.costUsd === undefined && typeof rawMetrics.cost_usd === "number") {
      metrics.costUsd = rawMetrics.cost_usd;
    }
    out.metrics = metrics;
  }
  const rawCtx = asObject(out.contextUsage) ?? asObject(out.context_usage);
  if (rawCtx && out.contextUsage === undefined) {
    const ctx: Record<string, unknown> = { ...rawCtx };
    if (ctx.totalTokens === undefined && typeof rawCtx.total_tokens === "number") {
      ctx.totalTokens = rawCtx.total_tokens;
    }
    if (ctx.contextWindowTokens === undefined && typeof rawCtx.context_window_tokens === "number") {
      ctx.contextWindowTokens = rawCtx.context_window_tokens;
    }
    if (ctx.usedPercent === undefined && typeof rawCtx.used_percent === "number") {
      ctx.usedPercent = rawCtx.used_percent;
    }
    if (ctx.inputTokens === undefined && typeof rawCtx.input_tokens === "number") {
      ctx.inputTokens = rawCtx.input_tokens;
    }
    if (ctx.cachedInputTokens === undefined && typeof rawCtx.cached_input_tokens === "number") {
      ctx.cachedInputTokens = rawCtx.cached_input_tokens;
    }
    if (ctx.outputTokens === undefined && typeof rawCtx.output_tokens === "number") {
      ctx.outputTokens = rawCtx.output_tokens;
    }
    out.contextUsage = ctx;
  }
  return out;
}

function safeParseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function buildConversationMembers(
  v1ChannelAgents: Record<string, unknown>[],
  v1ThreadAgents: Record<string, unknown>[],
  v1Bindings: Record<string, unknown>[],
  warnings: string[],
): PreparedV1Data["conversationMembers"] {
  const memberSet = new Set<string>();
  const conversationsWithMembers = new Set<string>();
  const out: PreparedV1Data["conversationMembers"] = [];

  for (const ca of v1ChannelAgents) {
    const convId = String(ca.channel_id);
    const key = `channel:${convId}:${String(ca.agent_id)}`;
    conversationsWithMembers.add(`channel:${convId}`);
    if (memberSet.has(key)) continue;
    memberSet.add(key);
    out.push({
      conversationType: "channel",
      conversationId: convId,
      agentId: String(ca.agent_id),
      runWorkspaceId: ca.run_workspace_id ? String(ca.run_workspace_id) : null,
      createdAt: parseV1Timestamp(ca.created_at, warnings, key),
      updatedAt: parseV1Timestamp(ca.updated_at, warnings, key),
    });
  }
  for (const ta of v1ThreadAgents) {
    const convId = String(ta.thread_id);
    const key = `thread:${convId}:${String(ta.agent_id)}`;
    conversationsWithMembers.add(`thread:${convId}`);
    if (memberSet.has(key)) continue;
    memberSet.add(key);
    const ts = parseV1Timestamp(ta.created_at, warnings, key);
    out.push({
      conversationType: "thread",
      conversationId: convId,
      agentId: String(ta.agent_id),
      runWorkspaceId: null,
      createdAt: ts,
      updatedAt: ts,
    });
  }
  for (const cb of v1Bindings) {
    const convType = String(cb.conversation_type ?? "");
    if (convType !== "channel" && convType !== "thread") continue;
    const convId = String(cb.conversation_id);
    // RFC-002: conversation_bindings is strictly a fallback ONLY when the conversation has no explicit members.
    if (conversationsWithMembers.has(`${convType}:${convId}`)) continue;
    const agentId = String(cb.agent_id);
    const key = `${convType}:${convId}:${agentId}`;
    if (memberSet.has(key)) continue;
    memberSet.add(key);
    out.push({
      conversationType: convType,
      conversationId: convId,
      agentId,
      runWorkspaceId: cb.workspace_id ? String(cb.workspace_id) : null,
      createdAt: parseV1Timestamp(cb.created_at, warnings, key),
      updatedAt: parseV1Timestamp(cb.updated_at, warnings, key),
    });
  }
  return out;
}

export function prepareV1CoreData(
  raw: V1RawCoreTables,
  warnings: string[],
  convertedRuntimes: Array<{ agentId: string; from: string; to: string }>,
): PreparedV1Data {
  const botNameById = new Map<string, string>();
  for (const b of raw.botUsers) botNameById.set(String(b.id), String(b.display_name ?? b.id));

  const botToAgent = new Map<string, string>();
  for (const a of raw.agents) {
    if (a.bot_user_id) botToAgent.set(String(a.bot_user_id), String(a.id));
    const from = String(a.kind ?? "");
    const to = normalizeRuntimeKind(from);
    if (from !== to) convertedRuntimes.push({ agentId: String(a.id), from, to });
    if (!KNOWN_V2_RUNTIME_KINDS.has(to)) {
      warnings.push(`Agent ${String(a.id)}: unknown runtime kind "${to}" preserved as-is`);
    }
  }

  return {
    users: raw.users.map((u) => {
      const createdAt = parseV1Timestamp(u.created_at, warnings, `users:${String(u.id)}`);
      return {
        id: String(u.id),
        username: String(u.username || u.id),
        displayName: String(u.display_name ?? u.username ?? u.id),
        passwordHash: String(u.password_hash ?? ""),
        passwordUpdatedAt: parseV1OptionalTimestamp(
          u.password_updated_at,
          warnings,
          `users:${String(u.id)}`,
        ),
        createdAt,
        updatedAt: createdAt,
      };
    }),
    userPreferences: raw.userPreferences.map((p) => ({
      userId: String(p.user_id),
      preferencesJson: JSON.stringify({
        showTtft: Boolean(p.show_ttft),
        showTps: Boolean(p.show_tps),
        hideAvatars: Boolean(p.hide_avatars),
      }),
      updatedAt: parseV1Timestamp(p.updated_at, warnings, `user_preferences:${String(p.user_id)}`),
    })),
    organizations: raw.organizations.map((o) => {
      const ts = parseV1Timestamp(o.created_at, warnings, `organizations:${String(o.id)}`);
      return { id: String(o.id), name: String(o.name), createdAt: ts, updatedAt: ts };
    }),
    orgMembers: raw.memberships.map((m) => ({
      orgId: String(m.org_id),
      userId: String(m.user_id),
      role: String(m.role),
      createdAt: parseV1Timestamp(m.created_at, warnings, `memberships:${String(m.org_id)}`),
    })),
    workspaces: raw.workspaces.map((w) => ({
      id: String(w.id),
      orgId: String(w.org_id),
      type: String(w.type ?? "local"),
      name: String(w.name),
      path: String(w.path),
      configJson: "{}",
      createdBy: String(w.created_by),
      createdAt: parseV1Timestamp(w.created_at, warnings, `workspaces:${String(w.id)}`),
      updatedAt: parseV1Timestamp(w.updated_at, warnings, `workspaces:${String(w.id)}`),
    })),
    projects: raw.projects.map((p) => ({
      id: String(p.id),
      orgId: String(p.org_id),
      name: String(p.name),
      workspaceId: String(p.workspace_id),
      createdBy: String(p.created_by),
      createdAt: parseV1Timestamp(p.created_at, warnings, `projects:${String(p.id)}`),
      updatedAt: parseV1Timestamp(p.updated_at, warnings, `projects:${String(p.id)}`),
    })),
    channels: raw.channels.map((ch) => ({
      id: String(ch.id),
      orgId: String(ch.org_id),
      projectId: String(ch.project_id),
      type: String(ch.type) === "thread" ? "forum" : "text",
      name: String(ch.name),
      settingsJson: JSON.stringify({
        teamMaxBatches: Number(ch.team_max_batches ?? 6),
        teamMaxRuns: Number(ch.team_max_runs ?? 12),
      }),
      archivedAt: parseV1OptionalTimestamp(ch.archived_at, warnings, `channels:${String(ch.id)}`),
      createdAt: parseV1Timestamp(ch.created_at, warnings, `channels:${String(ch.id)}`),
      updatedAt: parseV1Timestamp(ch.updated_at, warnings, `channels:${String(ch.id)}`),
    })),
    threads: raw.threads.map((t) => ({
      id: String(t.id),
      orgId: String(t.org_id),
      projectId: String(t.project_id),
      channelId: String(t.channel_id),
      title: String(t.title),
      createdBy: String(t.created_by),
      archivedAt: parseV1OptionalTimestamp(t.archived_at, warnings, `threads:${String(t.id)}`),
      createdAt: parseV1Timestamp(t.created_at, warnings, `threads:${String(t.id)}`),
      updatedAt: parseV1Timestamp(t.updated_at, warnings, `threads:${String(t.id)}`),
    })),
    agents: raw.agents.map((a) => ({
      id: String(a.id),
      orgId: String(a.org_id),
      kind: normalizeRuntimeKind(String(a.kind)),
      name: String(a.name),
      handle: String(a.handle || a.name || a.id).toLowerCase(),
      description: String(a.description ?? ""),
      systemPrompt: String(a.system_prompt ?? ""),
      systemPromptMode: String(a.system_prompt_mode ?? "append"),
      model: String(a.model ?? ""),
      effort: String(a.effort ?? ""),
      configWorkspaceId: String(a.config_workspace_id || a.default_workspace_id),
      defaultWorkspaceId: a.default_workspace_id ? String(a.default_workspace_id) : null,
      flagsJson: JSON.stringify({
        enabled: Boolean(a.enabled ?? true),
        fastMode: Boolean(a.fast_mode ?? false),
        yoloMode: Boolean(a.yolo_mode ?? false),
      }),
      envJson: String(a.env_json ?? "{}"),
      mcpConfigJson: "{}",
      runtimeConfigJson: "{}",
      createdAt: parseV1Timestamp(a.created_at, warnings, `agents:${String(a.id)}`),
      updatedAt: parseV1Timestamp(a.updated_at, warnings, `agents:${String(a.id)}`),
    })),
    conversationMembers: buildConversationMembers(
      raw.channelAgents,
      raw.threadAgents,
      raw.bindings,
      warnings,
    ),
    messages: raw.messages.map((m) => {
      const id = String(m.id);
      let senderType = String(m.sender_type ?? "system");
      let senderId = String(m.sender_id ?? "system");
      const meta = normalizeV1MessageMetadata(safeParseObject(m.metadata_json));
      if (senderType === "bot") {
        const mappedAgentId = botToAgent.get(senderId);
        if (mappedAgentId) {
          senderType = "agent";
          senderId = mappedAgentId;
        } else {
          const legacyName = botNameById.get(senderId) ?? senderId;
          warnings.push(
            `Message ${id}: unmapped bot sender "${senderId}" ("${legacyName}") downgraded to system`,
          );
          senderType = "system";
          meta.legacy_bot_id = senderId;
          meta.legacy_bot_name = legacyName;
        }
      }
      const replyToRaw =
        typeof m.reply_to_message_id === "string" ? m.reply_to_message_id.trim() : "";
      const createdAt = parseV1Timestamp(m.created_at, warnings, `messages:${id}`);
      return {
        id,
        orgId: String(m.org_id),
        conversationType: String(m.conversation_type),
        conversationId: String(m.conversation_id),
        senderType,
        senderId,
        kind: String(m.kind ?? "text"),
        body: String(m.body ?? ""),
        contentJson: null,
        metadataJson: JSON.stringify(meta),
        replyToId: replyToRaw || null,
        createdAt,
        updatedAt: createdAt,
      };
    }),
    attachments: raw.attachments.map((att) => ({
      id: String(att.id),
      messageId: String(att.message_id),
      orgId: String(att.org_id),
      filename: String(att.filename),
      contentType: String(att.content_type),
      kind: String(att.kind),
      sizeBytes: Number(att.size_bytes ?? 0),
      storagePath: String(att.storage_path ?? ""),
      createdAt: parseV1Timestamp(att.created_at, warnings, `attachments:${String(att.id)}`),
    })),
  };
}

/** Writes all transformed v1 core records (and optional plugin migrations) atomically in one transaction. */
export function writePreparedV1Data(
  target: KernelDatabase,
  data: PreparedV1Data,
  onAfterCore?: () => void,
): void {
  target.sqlite.transaction(() => {
    for (const row of data.users) target.db.insert(users).values(row).run();
    for (const row of data.userPreferences) target.db.insert(userPreferences).values(row).run();
    for (const row of data.organizations) target.db.insert(organizations).values(row).run();
    for (const row of data.orgMembers) target.db.insert(orgMembers).values(row).run();
    for (const row of data.workspaces) target.db.insert(workspaces).values(row).run();
    for (const row of data.projects) target.db.insert(projects).values(row).run();
    for (const row of data.channels) target.db.insert(channels).values(row).run();
    for (const row of data.threads) target.db.insert(threads).values(row).run();
    for (const row of data.agents) target.db.insert(agents).values(row).run();
    for (const row of data.conversationMembers) {
      target.db.insert(conversationMembers).values(row).run();
    }
    for (const row of data.messages) target.db.insert(messages).values(row).run();
    for (const row of data.attachments) target.db.insert(attachments).values(row).run();
    onAfterCore?.();
  })();
}
