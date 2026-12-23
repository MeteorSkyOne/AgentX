import { Database } from "bun:sqlite";
import { type BunSQLiteDatabase, drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema.ts";

export interface OpenKernelDatabaseOptions {
  readonly?: boolean;
}

export interface KernelDatabase {
  readonly sqlite: Database;
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly readonly: boolean;
  close(): void;
}

const CORE_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'local',
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  system_prompt_mode TEXT NOT NULL DEFAULT 'append',
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  config_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  default_workspace_id TEXT REFERENCES workspaces(id),
  flags_json TEXT NOT NULL DEFAULT '{}',
  env_json TEXT NOT NULL DEFAULT '{}',
  mcp_config_json TEXT NOT NULL DEFAULT '{}',
  runtime_config_json TEXT NOT NULL DEFAULT '{}',
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, handle)
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_type TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_workspace_id TEXT REFERENCES workspaces(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_type, conversation_id, agent_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_type TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  body TEXT NOT NULL,
  content_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  reply_to_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_conv_created_idx
  ON messages(conversation_type, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  conversation_type TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  provider_session_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idle',
  context_started_at INTEGER,
  context_usage_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, conversation_type, conversation_id)
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'builtin',
  mode TEXT NOT NULL DEFAULT 'in-process',
  enabled INTEGER NOT NULL DEFAULT 1,
  manifest_json TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_configs (
  plugin_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  secrets_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, scope_key, key)
);

CREATE TABLE IF NOT EXISTS plugin_migrations (
  plugin_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
);

CREATE TABLE IF NOT EXISTS plugin_sql_namespaces (
  plugin_id TEXT PRIMARY KEY,
  table_prefix TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS attachments_message_idx
  ON attachments(message_id);

CREATE INDEX IF NOT EXISTS messages_reply_to_idx
  ON messages(reply_to_id);

CREATE INDEX IF NOT EXISTS org_members_user_idx
  ON org_members(user_id);

CREATE INDEX IF NOT EXISTS threads_project_arch_upd_idx
  ON threads(project_id, archived_at, updated_at);

CREATE INDEX IF NOT EXISTS threads_channel_idx
  ON threads(channel_id);

CREATE INDEX IF NOT EXISTS channels_project_idx
  ON channels(project_id);

CREATE INDEX IF NOT EXISTS agents_org_idx
  ON agents(org_id);

CREATE INDEX IF NOT EXISTS projects_org_idx
  ON projects(org_id);
`;

export function openKernelDatabase(
  filePath: string,
  options: OpenKernelDatabaseOptions = {},
): KernelDatabase {
  const readonlyMode = Boolean(options.readonly);
  const sqlite = readonlyMode
    ? new Database(filePath, { readonly: true })
    : new Database(filePath, { create: true });

  // The last connection may still be checkpointing and removing the WAL.
  // Even PRAGMA journal_mode needs a lock, so install the busy handler first.
  if (filePath !== ":memory:") sqlite.exec("PRAGMA busy_timeout = 5000;");
  if (!readonlyMode) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    if (filePath !== ":memory:") {
      sqlite.exec("PRAGMA journal_mode = WAL;");
      sqlite.exec("PRAGMA synchronous = NORMAL;");
    }
    sqlite.exec(CORE_DDL);
    const agentCols = sqlite.query<{ name: string }, []>("PRAGMA table_info(agents)").all();
    if (!agentCols.some((c) => c.name === "deleted_at")) {
      sqlite.exec("ALTER TABLE agents ADD COLUMN deleted_at INTEGER;");
    }
  }

  const db = drizzle(sqlite, { schema });
  return {
    sqlite,
    db,
    readonly: readonlyMode,
    close() {
      sqlite.close();
    },
  };
}
