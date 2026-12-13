import type { McpToolDescriptor, Organization } from "@agentx/protocol";
import type { McpPolicy } from "../schema.ts";

export interface ToolAccessContext {
  projectPolicy?: McpPolicy | null;
  agentPolicy?: McpPolicy | null;
  userRole?: Organization["role"];
}

export interface ToolAccessDecision {
  allowed: boolean;
  reason?:
    | "admin_role_required"
    | "disabled_by_project_policy"
    | "not_in_project_allowlist"
    | "disabled_by_agent_policy"
    | "not_in_agent_allowlist";
}

export function isOrgAdminRole(role?: Organization["role"]): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Evaluates whether a tool is permitted under the layered default-open MCP policy:
 * 1. Tool RBAC (`requiredRole === "admin"` requires org `owner` or `admin`).
 * 2. Project policy (`disabledPlugins`, `disabledTools`, optional `allowlist`).
 * 3. Agent policy (`disabledPlugins`, `disabledTools`, optional `allowlist`).
 * Both allowlists apply as a strict intersection so an agent cannot escalate past project policy.
 */
export function evaluateToolAccess(
  tool: Pick<McpToolDescriptor, "name" | "pluginId" | "requiredRole">,
  ctx: ToolAccessContext = {},
): ToolAccessDecision {
  if (tool.requiredRole === "admin" && !isOrgAdminRole(ctx.userRole)) {
    return { allowed: false, reason: "admin_role_required" };
  }

  const projectPolicy = ctx.projectPolicy;
  if (projectPolicy) {
    if (
      projectPolicy.disabledPlugins.includes(tool.pluginId) ||
      projectPolicy.disabledTools.includes(tool.name)
    ) {
      return { allowed: false, reason: "disabled_by_project_policy" };
    }
    if (
      projectPolicy.allowlist &&
      projectPolicy.allowlist.length > 0 &&
      !projectPolicy.allowlist.includes(tool.name)
    ) {
      return { allowed: false, reason: "not_in_project_allowlist" };
    }
  }

  const agentPolicy = ctx.agentPolicy;
  if (agentPolicy) {
    if (
      agentPolicy.disabledPlugins.includes(tool.pluginId) ||
      agentPolicy.disabledTools.includes(tool.name)
    ) {
      return { allowed: false, reason: "disabled_by_agent_policy" };
    }
    if (
      agentPolicy.allowlist &&
      agentPolicy.allowlist.length > 0 &&
      !agentPolicy.allowlist.includes(tool.name)
    ) {
      return { allowed: false, reason: "not_in_agent_allowlist" };
    }
  }

  return { allowed: true };
}

export function normalizePolicy(policy: McpPolicy): McpPolicy {
  const dedupe = (arr: string[]): string[] =>
    Array.from(new Set(arr.map((v) => v.trim()).filter(Boolean))).sort((a, b) =>
      a.localeCompare(b),
    );
  const allowlist =
    policy.allowlist && policy.allowlist.length > 0 ? dedupe(policy.allowlist) : undefined;
  return {
    ...(allowlist ? { allowlist } : {}),
    disabledTools: dedupe(policy.disabledTools),
    disabledPlugins: dedupe(policy.disabledPlugins),
  };
}
