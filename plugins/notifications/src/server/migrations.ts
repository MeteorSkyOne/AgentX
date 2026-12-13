import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const NOTIFICATIONS_MIGRATIONS: readonly PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_notifications_tables",
    upSql: `
      CREATE TABLE IF NOT EXISTS p_notifications_channels (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        events_json TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_notifications_channels_org_idx
        ON p_notifications_channels (org_id, created_at ASC, id ASC);

      CREATE TABLE IF NOT EXISTS p_notifications_items (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        conversation_type TEXT,
        conversation_id TEXT,
        project_id TEXT,
        agent_id TEXT,
        message_id TEXT,
        run_id TEXT,
        question_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(org_id, dedupe_key)
      );

      CREATE INDEX IF NOT EXISTS p_notifications_items_org_created_idx
        ON p_notifications_items (org_id, created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS p_notifications_items_org_project_idx
        ON p_notifications_items (org_id, project_id, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS p_notifications_reads (
        user_id TEXT NOT NULL,
        notification_id TEXT NOT NULL REFERENCES p_notifications_items(id) ON DELETE CASCADE,
        org_id TEXT NOT NULL,
        read_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, notification_id)
      );

      CREATE INDEX IF NOT EXISTS p_notifications_reads_user_org_idx
        ON p_notifications_reads (user_id, org_id, read_at DESC);

      CREATE TABLE IF NOT EXISTS p_notifications_deliveries (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        notification_id TEXT NOT NULL REFERENCES p_notifications_items(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL REFERENCES p_notifications_channels(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER,
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(channel_id, dedupe_key)
      );

      CREATE INDEX IF NOT EXISTS p_notifications_deliveries_org_created_idx
        ON p_notifications_deliveries (org_id, created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS p_notifications_deliveries_channel_idx
        ON p_notifications_deliveries (channel_id, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS p_notifications_suppressed_triggers (
        message_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_notifications_suppressed_triggers_created_idx
        ON p_notifications_suppressed_triggers (created_at ASC);
    `,
  },
];
