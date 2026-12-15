import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  passwordUpdatedAt: integer("password_updated_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const apiSessions = sqliteTable("api_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const userPreferences = sqliteTable("user_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  preferencesJson: text("preferences_json").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull(),
});

export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const orgMembers = sqliteTable(
  "org_members",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  type: text("type").notNull().default("local"),
  name: text("name").notNull(),
  path: text("path").notNull(),
  configJson: text("config_json").notNull().default("{}"),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const channels = sqliteTable("channels", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  name: text("name").notNull(),
  settingsJson: text("settings_json").notNull().default("{}"),
  archivedAt: integer("archived_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const threads = sqliteTable("threads", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  channelId: text("channel_id")
    .notNull()
    .references(() => channels.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  archivedAt: integer("archived_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  handle: text("handle").notNull(),
  description: text("description").notNull().default(""),
  systemPrompt: text("system_prompt").notNull().default(""),
  systemPromptMode: text("system_prompt_mode").notNull().default("append"),
  model: text("model").notNull().default(""),
  effort: text("effort").notNull().default(""),
  configWorkspaceId: text("config_workspace_id")
    .notNull()
    .references(() => workspaces.id),
  defaultWorkspaceId: text("default_workspace_id").references(() => workspaces.id),
  flagsJson: text("flags_json").notNull().default("{}"),
  envJson: text("env_json").notNull().default("{}"),
  mcpConfigJson: text("mcp_config_json").notNull().default("{}"),
  runtimeConfigJson: text("runtime_config_json").notNull().default("{}"),
  deletedAt: integer("deleted_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const conversationMembers = sqliteTable(
  "conversation_members",
  {
    conversationType: text("conversation_type").notNull(),
    conversationId: text("conversation_id").notNull(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runWorkspaceId: text("run_workspace_id").references(() => workspaces.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationType, t.conversationId, t.agentId] })],
);

export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  conversationType: text("conversation_type").notNull(),
  conversationId: text("conversation_id").notNull(),
  senderType: text("sender_type").notNull(),
  senderId: text("sender_id").notNull(),
  kind: text("kind").notNull().default("text"),
  body: text("body").notNull(),
  contentJson: text("content_json"),
  metadataJson: text("metadata_json").notNull().default("{}"),
  replyToId: text("reply_to_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const attachments = sqliteTable("attachments", {
  id: text("id").primaryKey(),
  messageId: text("message_id")
    .notNull()
    .references(() => messages.id, { onDelete: "cascade" }),
  orgId: text("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  kind: text("kind").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  storagePath: text("storage_path").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    conversationType: text("conversation_type").notNull(),
    conversationId: text("conversation_id").notNull(),
    providerSessionId: text("provider_session_id").notNull().default(""),
    status: text("status").notNull().default("idle"),
    contextStartedAt: integer("context_started_at"),
    contextUsageJson: text("context_usage_json"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.conversationType, t.conversationId] })],
);

export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  version: text("version").notNull(),
  source: text("source").notNull().default("builtin"),
  mode: text("mode").notNull().default("in-process"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  manifestJson: text("manifest_json").notNull(),
  installedAt: integer("installed_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const pluginConfigs = sqliteTable(
  "plugin_configs",
  {
    pluginId: text("plugin_id").notNull(),
    scopeType: text("scope_type").notNull(),
    scopeId: text("scope_id").notNull().default(""),
    configJson: text("config_json").notNull().default("{}"),
    secretsJson: text("secrets_json").notNull().default("{}"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.scopeType, t.scopeId] })],
);

export const pluginKv = sqliteTable(
  "plugin_kv",
  {
    pluginId: text("plugin_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    key: text("key").notNull(),
    valueJson: text("value_json").notNull(),
    expiresAt: integer("expires_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.scopeKey, t.key] })],
);
