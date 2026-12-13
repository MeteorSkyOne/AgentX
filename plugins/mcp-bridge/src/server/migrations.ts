import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const MCP_BRIDGE_TABLE_PREFIX = "p_mcp_bridge_";

export const MCP_BRIDGE_MIGRATIONS: PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_mcp_bridge_tables",
    upSql: `
      CREATE TABLE IF NOT EXISTS p_mcp_bridge_project_policies (
        project_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        policy_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_mcp_bridge_project_policies_org_idx
        ON p_mcp_bridge_project_policies(org_id);

      CREATE TABLE IF NOT EXISTS p_mcp_bridge_servers (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        env_json TEXT NOT NULL DEFAULT '{}',
        workspace_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 30000,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(project_id, slug)
      );

      CREATE INDEX IF NOT EXISTS p_mcp_bridge_servers_project_idx
        ON p_mcp_bridge_servers(org_id, project_id, created_at);
    `,
  },
];
