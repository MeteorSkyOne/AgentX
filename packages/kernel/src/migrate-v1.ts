import { Database } from "bun:sqlite";
import { type KernelDatabase, openKernelDatabase } from "./db/database.ts";
import { type PreparedV1Data, writePreparedV1Data } from "./migrate-v1-writer.ts";

export { type MigrateV1FileOptions, migrateV1DatabaseFile } from "./migrate-v1-file.ts";

export interface MigrateV1Options {
  dryRun?: boolean;
}

export interface MigrateV1Report {
  dryRun: boolean;
  counts: {
    users: number;
    organizations: number;
    orgMembers: number;
    workspaces: number;
    projects: number;
    channels: number;
    threads: number;
    agents: number;
    conversationMembers: number;
    messages: number;
    attachments: number;
  };
  skipped: {
    apiSessions: number;
    agentSessions: number;
  };
  convertedRuntimes: Array<{ agentId: string; from: string; to: string }>;
  warnings: string[];
}

function tableExists(db: Database, name: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

function parseTs(raw: unknown, warnings: string[], label: string): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  warnings.push(`Invalid timestamp for ${label}; defaulted to current time`);
  return Date.now();
}

function parseOptTs(raw: unknown, warnings: string[], label: string): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  return parseTs(raw, warnings, label);
}

function normalizeRuntimeKind(kind: string): string {
  if (kind === "claude-persistent" || kind === "claude") return "claude";
  if (kind === "codex-persistent" || kind === "codex") return "codex";
  return kind;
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

const REQUIRED_V1_TABLES = [
  "users",
  "organizations",
  "projects",
  "channels",
  "agents",
  "messages",
] as const;

const DEFERRED_V1_TABLES = [
  "scheduled_tasks",
  "roadmap_stages",
  "roadmap_tasks",
  "notification_settings",
  "agent_run_metrics",
  "user_messages",
] as const;

export function validateV1SourceSchema(src: Database): void {
  const missing = REQUIRED_V1_TABLES.filter((t) => !tableExists(src, t));
  if (missing.length > 0) {
    throw new Error(
      `Source database does not match AgentX v1 schema (missing tables: ${missing.join(", ")})`,
    );
  }
}

/**
 * One-way best-effort core data importer from AgentX v1 SQLite into v2 KernelDatabase.
 * Always opens v1 read-only and executes target writes atomically inside one transaction.
 */
export function migrateV1Core(
  v1DbPath: string,
  target: KernelDatabase,
  options: MigrateV1Options = {},
): MigrateV1Report {
  const dryRun = options.dryRun ?? false;
  const warnings: string[] = [];
  const convertedRuntimes: MigrateV1Report["convertedRuntimes"] = [];
  const src = new Database(v1DbPath, { readonly: true });

  try {
    validateV1SourceSchema(src);

    const readTable = (name: string): Record<string, unknown>[] =>
      tableExists(src, name)
        ? (src.query(`SELECT * FROM ${name}`).all() as Record<string, unknown>[])
        : [];
    const countTable = (name: string): number =>
      tableExists(src, name)
        ? ((src.query(`SELECT COUNT(*) as c FROM ${name}`).get() as { c: number })?.c ?? 0)
        : 0;

    const v1Users = readTable("users");
    const v1Prefs = readTable("user_preferences");
    const v1Orgs = readTable("organizations");
    const v1Memberships = readTable("memberships");
    const v1Workspaces = readTable("workspaces");
    const v1Projects = readTable("projects");
    const v1Channels = readTable("channels");
    const v1Threads = readTable("threads");
    const v1BotUsers = readTable("bot_users");
    const v1Agents = readTable("agents");
    const v1ChannelAgents = readTable("channel_agents");
    const v1ThreadAgents = readTable("thread_agents");
    const v1Bindings = readTable("conversation_bindings");
    const v1Messages = readTable("messages");
    const v1Attachments = readTable("message_attachments");

    for (const deferred of DEFERRED_V1_TABLES) {
      const count = countTable(deferred);
      if (count > 0) {
        warnings.push(
          `Deferred v1 table "${deferred}" has ${count} row(s) not migrated by core importer`,
        );
      }
    }

    const botNameById = new Map<string, string>();
    for (const b of v1BotUsers) botNameById.set(String(b.id), String(b.display_name ?? b.id));

    const botToAgent = new Map<string, string>();
    for (const a of v1Agents) {
      if (a.bot_user_id) botToAgent.set(String(a.bot_user_id), String(a.id));
      const from = String(a.kind ?? "");
      const to = normalizeRuntimeKind(from);
      if (from !== to) convertedRuntimes.push({ agentId: String(a.id), from, to });
    }

    const memberSet = new Set<string>();
    const conversationsWithMembers = new Set<string>();
    const conversationMembers: PreparedV1Data["conversationMembers"] = [];
    for (const ca of v1ChannelAgents) {
      const convId = String(ca.channel_id);
      const key = `channel:${convId}:${String(ca.agent_id)}`;
      conversationsWithMembers.add(`channel:${convId}`);
      if (memberSet.has(key)) continue;
      memberSet.add(key);
      conversationMembers.push({
        conversationType: "channel",
        conversationId: convId,
        agentId: String(ca.agent_id),
        runWorkspaceId: ca.run_workspace_id ? String(ca.run_workspace_id) : null,
        createdAt: parseTs(ca.created_at, warnings, key),
        updatedAt: parseTs(ca.updated_at, warnings, key),
      });
    }
    for (const ta of v1ThreadAgents) {
      const convId = String(ta.thread_id);
      const key = `thread:${convId}:${String(ta.agent_id)}`;
      conversationsWithMembers.add(`thread:${convId}`);
      if (memberSet.has(key)) continue;
      memberSet.add(key);
      const ts = parseTs(ta.created_at, warnings, key);
      conversationMembers.push({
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
      conversationMembers.push({
        conversationType: convType,
        conversationId: convId,
        agentId,
        runWorkspaceId: cb.workspace_id ? String(cb.workspace_id) : null,
        createdAt: parseTs(cb.created_at, warnings, key),
        updatedAt: parseTs(cb.updated_at, warnings, key),
      });
    }

    const prepared: PreparedV1Data = {
      users: v1Users.map((u) => {
        const createdAt = parseTs(u.created_at, warnings, `users:${String(u.id)}`);
        return {
          id: String(u.id),
          username: String(u.username || u.id),
          displayName: String(u.display_name ?? u.username ?? u.id),
          passwordHash: String(u.password_hash ?? ""),
          passwordUpdatedAt: parseOptTs(u.password_updated_at, warnings, `users:${String(u.id)}`),
          createdAt,
          updatedAt: createdAt,
        };
      }),
      userPreferences: v1Prefs.map((p) => ({
        userId: String(p.user_id),
        preferencesJson: JSON.stringify({
          showTtft: Boolean(p.show_ttft),
          showTps: Boolean(p.show_tps),
          hideAvatars: Boolean(p.hide_avatars),
        }),
        updatedAt: parseTs(p.updated_at, warnings, `user_preferences:${String(p.user_id)}`),
      })),
      organizations: v1Orgs.map((o) => {
        const ts = parseTs(o.created_at, warnings, `organizations:${String(o.id)}`);
        return { id: String(o.id), name: String(o.name), createdAt: ts, updatedAt: ts };
      }),
      orgMembers: v1Memberships.map((m) => ({
        orgId: String(m.org_id),
        userId: String(m.user_id),
        role: String(m.role),
        createdAt: parseTs(m.created_at, warnings, `memberships:${String(m.org_id)}`),
      })),
      workspaces: v1Workspaces.map((w) => ({
        id: String(w.id),
        orgId: String(w.org_id),
        type: String(w.type ?? "local"),
        name: String(w.name),
        path: String(w.path),
        configJson: "{}",
        createdBy: String(w.created_by),
        createdAt: parseTs(w.created_at, warnings, `workspaces:${String(w.id)}`),
        updatedAt: parseTs(w.updated_at, warnings, `workspaces:${String(w.id)}`),
      })),
      projects: v1Projects.map((p) => ({
        id: String(p.id),
        orgId: String(p.org_id),
        name: String(p.name),
        workspaceId: String(p.workspace_id),
        createdBy: String(p.created_by),
        createdAt: parseTs(p.created_at, warnings, `projects:${String(p.id)}`),
        updatedAt: parseTs(p.updated_at, warnings, `projects:${String(p.id)}`),
      })),
      channels: v1Channels.map((ch) => ({
        id: String(ch.id),
        orgId: String(ch.org_id),
        projectId: String(ch.project_id),
        type: String(ch.type) === "thread" ? "forum" : "text",
        name: String(ch.name),
        settingsJson: JSON.stringify({
          teamMaxBatches: Number(ch.team_max_batches ?? 3),
          teamMaxRuns: Number(ch.team_max_runs ?? 8),
        }),
        archivedAt: parseOptTs(ch.archived_at, warnings, `channels:${String(ch.id)}`),
        createdAt: parseTs(ch.created_at, warnings, `channels:${String(ch.id)}`),
        updatedAt: parseTs(ch.updated_at, warnings, `channels:${String(ch.id)}`),
      })),
      threads: v1Threads.map((t) => ({
        id: String(t.id),
        orgId: String(t.org_id),
        projectId: String(t.project_id),
        channelId: String(t.channel_id),
        title: String(t.title),
        createdBy: String(t.created_by),
        archivedAt: parseOptTs(t.archived_at, warnings, `threads:${String(t.id)}`),
        createdAt: parseTs(t.created_at, warnings, `threads:${String(t.id)}`),
        updatedAt: parseTs(t.updated_at, warnings, `threads:${String(t.id)}`),
      })),
      agents: v1Agents.map((a) => ({
        id: String(a.id),
        orgId: String(a.org_id),
        kind: normalizeRuntimeKind(String(a.kind)),
        name: String(a.name),
        handle: String(a.handle).toLowerCase(),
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
        createdAt: parseTs(a.created_at, warnings, `agents:${String(a.id)}`),
        updatedAt: parseTs(a.updated_at, warnings, `agents:${String(a.id)}`),
      })),
      conversationMembers,
      messages: v1Messages.map((m) => {
        const id = String(m.id);
        let senderType = String(m.sender_type ?? "system");
        let senderId = String(m.sender_id ?? "system");
        const meta = safeParseObject(m.metadata_json);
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
        const createdAt = parseTs(m.created_at, warnings, `messages:${id}`);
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
          replyToId: m.reply_to_message_id ? String(m.reply_to_message_id) : null,
          createdAt,
          updatedAt: createdAt,
        };
      }),
      attachments: v1Attachments.map((att) => ({
        id: String(att.id),
        messageId: String(att.message_id),
        orgId: String(att.org_id),
        filename: String(att.filename),
        contentType: String(att.content_type),
        kind: String(att.kind),
        sizeBytes: Number(att.size_bytes ?? 0),
        storagePath: String(att.storage_path ?? ""),
        createdAt: parseTs(att.created_at, warnings, `attachments:${String(att.id)}`),
      })),
    };

    if (dryRun) {
      // Execute the full write against an ephemeral in-memory DB to validate all FK/UNIQUE constraints.
      const memTarget = openKernelDatabase(":memory:");
      try {
        writePreparedV1Data(memTarget, prepared);
      } finally {
        memTarget.close();
      }
    } else {
      writePreparedV1Data(target, prepared);
    }

    return {
      dryRun,
      counts: {
        users: prepared.users.length,
        organizations: prepared.organizations.length,
        orgMembers: prepared.orgMembers.length,
        workspaces: prepared.workspaces.length,
        projects: prepared.projects.length,
        channels: prepared.channels.length,
        threads: prepared.threads.length,
        agents: prepared.agents.length,
        conversationMembers: prepared.conversationMembers.length,
        messages: prepared.messages.length,
        attachments: prepared.attachments.length,
      },
      skipped: {
        apiSessions: countTable("api_sessions"),
        agentSessions: countTable("agent_sessions"),
      },
      convertedRuntimes,
      warnings,
    };
  } finally {
    src.close();
  }
}
