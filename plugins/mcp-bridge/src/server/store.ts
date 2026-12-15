import { randomBytes } from "node:crypto";
import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import {
  type CreateDownstreamServerInput,
  type DownstreamServerRecord,
  MAX_POLICY_ITEMS,
  MAX_SERVERS_PER_PROJECT,
  type McpPolicy,
  McpPolicySchema,
  type UpdateDownstreamServerInput,
} from "../schema.ts";
import { normalizePolicy } from "./policy.ts";

interface PolicyRow {
  project_id: string;
  org_id: string;
  policy_json: string;
  updated_at: number;
}

interface ServerRow {
  id: string;
  org_id: string;
  project_id: string;
  name: string;
  slug: string;
  command: string;
  args_json: string;
  env_json: string;
  workspace_id: string | null;
  enabled: number;
  timeout_ms: number;
  created_at: number;
  updated_at: number;
}

export class McpServerLimitError extends Error {
  constructor() {
    super(`Project reached maximum of ${MAX_SERVERS_PER_PROJECT} MCP servers`);
  }
}

export class McpServerSlugConflictError extends Error {
  constructor(slug: string) {
    super(`MCP server slug "${slug}" already exists in this project`);
  }
}

export class McpPolicyLimitError extends Error {
  readonly maxItems = MAX_POLICY_ITEMS;
  constructor(field: "disabledTools" | "disabledPlugins" | "allowlist" = "disabledTools") {
    super(`MCP policy ${field} cannot exceed ${MAX_POLICY_ITEMS} items`);
  }
}

const BLOCKED_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
]);

export function assertSafeServerEnv(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
      throw new Error(`Environment variable "${key}" is not allowed for downstream MCP servers`);
    }
  }
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapServerRow(row: ServerRow): DownstreamServerRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    name: row.name,
    slug: row.slug,
    command: row.command,
    args: parseJsonSafe<string[]>(row.args_json, []),
    env: parseJsonSafe<Record<string, string>>(row.env_json, {}),
    workspaceId: row.workspace_id,
    enabled: row.enabled !== 0,
    timeoutMs: row.timeout_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizePolicyNameList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && trimmed.length <= 160) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Safely parses a persisted policy without throwing on legacy/external rows that
 * exceed MAX_POLICY_ITEMS, while preserving every valid restriction.
 */
export function parseStoredPolicySafe(raw: unknown): McpPolicy {
  const strict = McpPolicySchema.safeParse(raw ?? {});
  if (strict.success) {
    return normalizePolicy(strict.data);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return McpPolicySchema.parse({});
  }
  const obj = raw as Record<string, unknown>;
  const allowlist = sanitizePolicyNameList(obj.allowlist);
  return normalizePolicy({
    ...(allowlist.length > 0 ? { allowlist } : {}),
    disabledTools: sanitizePolicyNameList(obj.disabledTools),
    disabledPlugins: sanitizePolicyNameList(obj.disabledPlugins),
  });
}

export function applyToolToggleToPolicy(
  current: McpPolicy | null | undefined,
  toolName: string,
  enabled: boolean,
): McpPolicy {
  const base = parseStoredPolicySafe(current);
  const nextDisabled = new Set(base.disabledTools);
  if (enabled) {
    nextDisabled.delete(toolName);
  } else {
    nextDisabled.add(toolName);
  }
  const candidate = normalizePolicy({
    disabledTools: Array.from(nextDisabled),
    disabledPlugins: [...base.disabledPlugins],
    ...(base.allowlist !== undefined ? { allowlist: [...base.allowlist] } : {}),
  });

  if (!enabled && candidate.disabledTools.length > MAX_POLICY_ITEMS) {
    throw new McpPolicyLimitError("disabledTools");
  }
  if (
    candidate.disabledTools.length <= MAX_POLICY_ITEMS &&
    candidate.disabledPlugins.length <= MAX_POLICY_ITEMS &&
    (candidate.allowlist === undefined || candidate.allowlist.length <= MAX_POLICY_ITEMS)
  ) {
    return normalizePolicy(McpPolicySchema.parse(candidate));
  }
  // Allow shrinking/recovering an already over-limit legacy row via enabled=true
  return candidate;
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg);
}

export class McpBridgeStore {
  constructor(private readonly db: PluginSqlHandle) {}

  getProjectPolicy(orgId: string, projectId: string): McpPolicy {
    try {
      const row = this.db.get<PolicyRow>(
        "SELECT project_id, org_id, policy_json, updated_at FROM p_mcp_bridge_project_policies WHERE project_id = ? AND org_id = ?",
        projectId,
        orgId,
      );
      if (!row) return McpPolicySchema.parse({});
      return parseStoredPolicySafe(parseJsonSafe(row.policy_json, {}));
    } catch (err) {
      if (this.db.isReadonly && isMissingTableError(err)) {
        return McpPolicySchema.parse({});
      }
      throw err;
    }
  }

  setProjectPolicy(orgId: string, projectId: string, policy: McpPolicy): McpPolicy {
    const normalized = normalizePolicy(McpPolicySchema.parse(policy));
    const now = Date.now();
    this.db.run(
      `INSERT INTO p_mcp_bridge_project_policies (project_id, org_id, policy_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         org_id = excluded.org_id,
         policy_json = excluded.policy_json,
         updated_at = excluded.updated_at`,
      projectId,
      orgId,
      JSON.stringify(normalized),
      now,
    );
    return normalized;
  }

  /**
   * Atomically toggles a single tool inside a SQLite transaction against the latest
   * persisted policy, preserving unrelated disabledTools, disabledPlugins, and allowlist.
   */
  toggleProjectTool(
    orgId: string,
    projectId: string,
    toolName: string,
    enabled: boolean,
  ): McpPolicy {
    return this.db.transaction((tx) => {
      const row = tx.get<PolicyRow>(
        "SELECT project_id, org_id, policy_json, updated_at FROM p_mcp_bridge_project_policies WHERE project_id = ? AND org_id = ?",
        projectId,
        orgId,
      );
      const current = row
        ? parseStoredPolicySafe(parseJsonSafe(row.policy_json, {}))
        : McpPolicySchema.parse({});
      const next = applyToolToggleToPolicy(current, toolName, enabled);
      const now = Date.now();
      tx.run(
        `INSERT INTO p_mcp_bridge_project_policies (project_id, org_id, policy_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           org_id = excluded.org_id,
           policy_json = excluded.policy_json,
           updated_at = excluded.updated_at`,
        projectId,
        orgId,
        JSON.stringify(next),
        now,
      );
      return next;
    });
  }

  listAllServers(): DownstreamServerRecord[] {
    try {
      return this.db
        .all<ServerRow>(
          "SELECT id, org_id, project_id, name, slug, command, args_json, env_json, workspace_id, enabled, timeout_ms, created_at, updated_at FROM p_mcp_bridge_servers ORDER BY created_at ASC, id ASC",
        )
        .map(mapServerRow);
    } catch (err) {
      if (this.db.isReadonly && isMissingTableError(err)) {
        return [];
      }
      throw err;
    }
  }

  listServersByProject(orgId: string, projectId: string): DownstreamServerRecord[] {
    try {
      return this.db
        .all<ServerRow>(
          "SELECT id, org_id, project_id, name, slug, command, args_json, env_json, workspace_id, enabled, timeout_ms, created_at, updated_at FROM p_mcp_bridge_servers WHERE org_id = ? AND project_id = ? ORDER BY created_at ASC, id ASC",
          orgId,
          projectId,
        )
        .map(mapServerRow);
    } catch (err) {
      if (this.db.isReadonly && isMissingTableError(err)) {
        return [];
      }
      throw err;
    }
  }

  getServerById(id: string): DownstreamServerRecord | null {
    try {
      const row = this.db.get<ServerRow>(
        "SELECT id, org_id, project_id, name, slug, command, args_json, env_json, workspace_id, enabled, timeout_ms, created_at, updated_at FROM p_mcp_bridge_servers WHERE id = ?",
        id,
      );
      return row ? mapServerRow(row) : null;
    } catch (err) {
      if (this.db.isReadonly && isMissingTableError(err)) {
        return null;
      }
      throw err;
    }
  }

  createServer(
    orgId: string,
    projectId: string,
    input: CreateDownstreamServerInput,
  ): DownstreamServerRecord {
    assertSafeServerEnv(input.env);
    return this.db.transaction((tx) => {
      const countRow = tx.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM p_mcp_bridge_servers WHERE org_id = ? AND project_id = ?",
        orgId,
        projectId,
      );
      if ((countRow?.count ?? 0) >= MAX_SERVERS_PER_PROJECT) {
        throw new McpServerLimitError();
      }
      const dup = tx.get<{ id: string }>(
        "SELECT id FROM p_mcp_bridge_servers WHERE project_id = ? AND slug = ?",
        projectId,
        input.slug,
      );
      if (dup) {
        throw new McpServerSlugConflictError(input.slug);
      }
      const now = Date.now();
      const id = `mcps_${randomBytes(10).toString("hex")}`;
      tx.run(
        `INSERT INTO p_mcp_bridge_servers
          (id, org_id, project_id, name, slug, command, args_json, env_json, workspace_id, enabled, timeout_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        orgId,
        projectId,
        input.name.trim(),
        input.slug,
        input.command.trim(),
        JSON.stringify(input.args),
        JSON.stringify(input.env),
        input.workspaceId ?? null,
        input.enabled ? 1 : 0,
        input.timeoutMs,
        now,
        now,
      );
      return {
        id,
        orgId,
        projectId,
        name: input.name.trim(),
        slug: input.slug,
        command: input.command.trim(),
        args: [...input.args],
        env: { ...input.env },
        workspaceId: input.workspaceId ?? null,
        enabled: input.enabled,
        timeoutMs: input.timeoutMs,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  updateServer(
    orgId: string,
    id: string,
    patch: UpdateDownstreamServerInput,
  ): DownstreamServerRecord | null {
    if (patch.env) assertSafeServerEnv(patch.env);
    const existing = this.getServerById(id);
    if (!existing || existing.orgId !== orgId) return null;
    const now = Date.now();
    const next: DownstreamServerRecord = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      command: patch.command !== undefined ? patch.command.trim() : existing.command,
      args: patch.args !== undefined ? [...patch.args] : existing.args,
      env: patch.env !== undefined ? { ...patch.env } : existing.env,
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : existing.workspaceId,
      enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
      timeoutMs: patch.timeoutMs !== undefined ? patch.timeoutMs : existing.timeoutMs,
      updatedAt: now,
    };
    this.db.run(
      `UPDATE p_mcp_bridge_servers
       SET name = ?, command = ?, args_json = ?, env_json = ?, workspace_id = ?, enabled = ?, timeout_ms = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
      next.name,
      next.command,
      JSON.stringify(next.args),
      JSON.stringify(next.env),
      next.workspaceId,
      next.enabled ? 1 : 0,
      next.timeoutMs,
      now,
      id,
      orgId,
    );
    return next;
  }

  deleteServer(orgId: string, id: string): boolean {
    const res = this.db.run(
      "DELETE FROM p_mcp_bridge_servers WHERE id = ? AND org_id = ?",
      id,
      orgId,
    );
    return res.changes > 0;
  }
}
