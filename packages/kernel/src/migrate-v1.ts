import { Database } from "bun:sqlite";
import {
  SqlitePluginDatabase,
  type V1PluginMigrator,
  type V1PluginMigratorContext,
} from "@agentx/plugin-sdk";
import { type KernelDatabase, openKernelDatabase } from "./db/database.ts";
import {
  type AttachmentMigrationPlan,
  type AttachmentMigrationSummary,
  planAttachmentCopies,
  validateSourceAttachmentsDir,
} from "./migrate-v1-attachments.ts";
import {
  parseV1OptionalTimestamp,
  parseV1Timestamp,
  prepareV1CoreData,
  writePreparedV1Data,
} from "./migrate-v1-writer.ts";

export type { AttachmentMigrationSummary } from "./migrate-v1-attachments.ts";
export { type MigrateV1FileOptions, migrateV1DatabaseFile } from "./migrate-v1-file.ts";

export interface MigrateV1Options {
  dryRun?: boolean;
  coreOnly?: boolean;
  pluginMigrators?: readonly V1PluginMigrator[];
  attachmentsDir?: string;
  /** Internal hook used by migrateV1DatabaseFile to receive the validated attachment copy plan. */
  onAttachmentPlan?: (plan: AttachmentMigrationPlan) => void;
}

export interface MigrateV1Report {
  dryRun: boolean;
  coreOnly: boolean;
  counts: {
    users: number;
    userPreferences: number;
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
  pluginCounts: Record<string, Record<string, number>>;
  attachments: AttachmentMigrationSummary;
  skipped: {
    apiSessions: number;
    agentSessions: number;
  };
  convertedRuntimes: Array<{ agentId: string; from: string; to: string }>;
  warnings: string[];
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
  "scheduled_task_runs",
  "roadmap_stages",
  "roadmap_tasks",
  "notification_settings",
  "agent_run_metrics",
  "user_messages",
] as const;

function tableExists(db: Database, name: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

export function validateV1SourceSchema(src: Database): void {
  const missing = REQUIRED_V1_TABLES.filter((t) => !tableExists(src, t));
  if (missing.length > 0) {
    throw new Error(
      `Source database does not match AgentX v1 schema (missing tables: ${missing.join(", ")})`,
    );
  }
}

/**
 * One-way best-effort importer from AgentX v1 SQLite into v2 KernelDatabase.
 * Always opens v1 read-only and executes core + plugin target writes atomically inside one transaction.
 */
export function migrateV1Core(
  v1DbPath: string,
  target: KernelDatabase,
  options: MigrateV1Options = {},
): MigrateV1Report {
  const dryRun = options.dryRun ?? false;
  const activeMigrators = options.coreOnly ? [] : (options.pluginMigrators ?? []);
  const coreOnly = options.coreOnly ?? activeMigrators.length === 0;
  const warnings: string[] = [];
  const convertedRuntimes: MigrateV1Report["convertedRuntimes"] = [];
  const pluginCounts: Record<string, Record<string, number>> = {};

  const realAttachmentsRoot = options.attachmentsDir?.trim()
    ? validateSourceAttachmentsDir(options.attachmentsDir)
    : null;

  const src = new Database(v1DbPath, { readonly: true });

  try {
    validateV1SourceSchema(src);

    const hasTable = (name: string): boolean => tableExists(src, name);
    const readTable = (name: string): Record<string, unknown>[] =>
      hasTable(name) ? (src.query(`SELECT * FROM ${name}`).all() as Record<string, unknown>[]) : [];
    const countTable = (name: string): number =>
      hasTable(name)
        ? ((src.query(`SELECT COUNT(*) as c FROM ${name}`).get() as { c: number })?.c ?? 0)
        : 0;

    const handledTables = new Set<string>();
    for (const migrator of activeMigrators) {
      for (const tbl of migrator.sourceTables) handledTables.add(tbl);
    }
    for (const deferred of DEFERRED_V1_TABLES) {
      if (handledTables.has(deferred)) continue;
      const count = countTable(deferred);
      if (count > 0) {
        warnings.push(
          `Deferred v1 table "${deferred}" has ${count} row(s) not migrated by core importer`,
        );
      }
    }

    const prepared = prepareV1CoreData(
      {
        users: readTable("users"),
        userPreferences: readTable("user_preferences"),
        organizations: readTable("organizations"),
        memberships: readTable("memberships"),
        workspaces: readTable("workspaces"),
        projects: readTable("projects"),
        channels: readTable("channels"),
        threads: readTable("threads"),
        botUsers: readTable("bot_users"),
        agents: readTable("agents"),
        channelAgents: readTable("channel_agents"),
        threadAgents: readTable("thread_agents"),
        bindings: readTable("conversation_bindings"),
        messages: readTable("messages"),
        attachments: readTable("message_attachments"),
      },
      warnings,
      convertedRuntimes,
    );

    const attachmentPlan = realAttachmentsRoot
      ? planAttachmentCopies(prepared.attachments, realAttachmentsRoot, warnings)
      : null;

    if (attachmentPlan) {
      prepared.attachments = prepared.attachments.map((att) => ({
        ...att,
        storagePath: attachmentPlan.rewrittenStoragePaths.get(att.id) ?? att.storagePath,
      }));
    }

    const runWrites = (dest: KernelDatabase) => {
      const pluginDb = new SqlitePluginDatabase(dest.sqlite);
      const migratorCtx: V1PluginMigratorContext = {
        tableExists: hasTable,
        readTable,
        pluginDb,
        parseTimestamp: (raw, label) => parseV1Timestamp(raw, warnings, label),
        parseOptionalTimestamp: (raw, label) => parseV1OptionalTimestamp(raw, warnings, label),
        warn: (msg) => warnings.push(msg),
      };
      writePreparedV1Data(dest, prepared, () => {
        for (const migrator of activeMigrators) {
          pluginCounts[migrator.pluginId] = migrator.migrate(migratorCtx);
        }
      });
    };

    if (dryRun) {
      const memTarget = openKernelDatabase(":memory:");
      try {
        runWrites(memTarget);
      } finally {
        memTarget.close();
      }
    } else {
      runWrites(target);
    }

    if (attachmentPlan) {
      options.onAttachmentPlan?.(attachmentPlan);
    }

    return {
      dryRun,
      coreOnly,
      counts: {
        users: prepared.users.length,
        userPreferences: prepared.userPreferences.length,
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
      pluginCounts,
      attachments: attachmentPlan?.summary ?? { copied: 0, wouldCopy: 0, missing: 0, skipped: 0 },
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
