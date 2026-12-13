import { z } from "zod";

export const MCP_BRIDGE_PLUGIN_ID = "mcp-bridge";
export const MAX_SERVERS_PER_PROJECT = 20;
export const MAX_POLICY_ITEMS = 200;
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30_000;
export const MIN_TOOL_CALL_TIMEOUT_MS = 100;
export const MAX_TOOL_CALL_TIMEOUT_MS = 300_000;
export const MAX_SERVER_ARGS = 64;
export const MAX_SERVER_ENV_KEYS = 64;

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
] as const;
export const MCP_LATEST_PROTOCOL_VERSION = "2025-06-18";

const SAFE_TOOL_OR_PLUGIN_NAME = z.string().trim().min(1).max(160);

export const McpPolicySchema = z.object({
  allowlist: z.array(SAFE_TOOL_OR_PLUGIN_NAME).max(MAX_POLICY_ITEMS).optional(),
  disabledTools: z.array(SAFE_TOOL_OR_PLUGIN_NAME).max(MAX_POLICY_ITEMS).default([]),
  disabledPlugins: z.array(SAFE_TOOL_OR_PLUGIN_NAME).max(MAX_POLICY_ITEMS).default([]),
});
export type McpPolicy = z.infer<typeof McpPolicySchema>;

export const ToggleToolPolicySchema = z.object({
  toolName: SAFE_TOOL_OR_PLUGIN_NAME,
  enabled: z.boolean(),
});
export type ToggleToolPolicyInput = z.infer<typeof ToggleToolPolicySchema>;

const NO_NUL_STRING = (maxLen: number) =>
  z
    .string()
    .max(maxLen)
    .refine((v) => !v.includes("\0"), "Must not contain NUL characters");

export const DownstreamServerSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Slug must be 1-32 lowercase alphanumeric, _ or - chars");

export const CreateDownstreamServerSchema = z.object({
  name: NO_NUL_STRING(120).refine((v) => v.trim().length > 0, "Name is required"),
  slug: DownstreamServerSlugSchema,
  command: NO_NUL_STRING(512).refine((v) => v.trim().length > 0, "Command is required"),
  args: z.array(NO_NUL_STRING(2048)).max(MAX_SERVER_ARGS).default([]),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), NO_NUL_STRING(4096))
    .refine((r) => Object.keys(r).length <= MAX_SERVER_ENV_KEYS, "Too many env variables")
    .default({}),
  workspaceId: z.string().trim().min(1).max(128).nullable().optional(),
  enabled: z.boolean().default(true),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_TOOL_CALL_TIMEOUT_MS)
    .max(MAX_TOOL_CALL_TIMEOUT_MS)
    .default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
});
export type CreateDownstreamServerInput = z.infer<typeof CreateDownstreamServerSchema>;

export const UpdateDownstreamServerSchema = z.object({
  name: NO_NUL_STRING(120)
    .refine((v) => v.trim().length > 0, "Name cannot be empty")
    .optional(),
  command: NO_NUL_STRING(512)
    .refine((v) => v.trim().length > 0, "Command cannot be empty")
    .optional(),
  args: z.array(NO_NUL_STRING(2048)).max(MAX_SERVER_ARGS).optional(),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), NO_NUL_STRING(4096))
    .refine((r) => Object.keys(r).length <= MAX_SERVER_ENV_KEYS, "Too many env variables")
    .optional(),
  workspaceId: z.string().trim().min(1).max(128).nullable().optional(),
  enabled: z.boolean().optional(),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_TOOL_CALL_TIMEOUT_MS)
    .max(MAX_TOOL_CALL_TIMEOUT_MS)
    .optional(),
});
export type UpdateDownstreamServerInput = z.infer<typeof UpdateDownstreamServerSchema>;

export const DownstreamServerStatusSchema = z.enum([
  "disabled",
  "starting",
  "connected",
  "error",
  "stopped",
]);
export type DownstreamServerStatus = z.infer<typeof DownstreamServerStatusSchema>;

export interface DownstreamServerRecord {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  slug: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  workspaceId: string | null;
  enabled: boolean;
  timeoutMs: number;
  createdAt: number;
  updatedAt: number;
}

export interface DownstreamServerPublicView {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  slug: string;
  command: string;
  args: string[];
  envKeys: string[];
  workspaceId: string | null;
  enabled: boolean;
  timeoutMs: number;
  status: DownstreamServerStatus;
  lastError: string | null;
  toolCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface McpToolOverviewItem {
  name: string;
  title?: string;
  description: string;
  pluginId: string;
  readOnly: boolean;
  requiredRole: "member" | "admin";
  enabledInProject: boolean;
  projectDenyReason?: string;
}

export interface McpAgentPolicySummary {
  id: string;
  name: string;
  handle: string;
  mcpConfig: McpPolicy;
}

export interface McpSetupCommands {
  command: string;
  claudeCommand: string;
  codexCommand: string;
  piCommand: string;
  agyCommand: string;
}

export interface McpBridgeOverviewResponse {
  tools: McpToolOverviewItem[];
  projectPolicy: McpPolicy;
  agents: McpAgentPolicySummary[];
  servers: DownstreamServerPublicView[];
  externalServersEnabled: boolean;
  canManage: boolean;
  setup: McpSetupCommands;
}

export type McpContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolCallResult {
  content: McpContentItem[];
  isError?: boolean;
}
