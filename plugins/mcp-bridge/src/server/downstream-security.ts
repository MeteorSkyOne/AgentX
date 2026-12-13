import { existsSync, realpathSync, statSync } from "node:fs";
import type { ChatServiceContract } from "@agentx/plugin-sdk";
import type { McpToolAnnotations } from "@agentx/protocol";
import { MCP_SUPPORTED_PROTOCOL_VERSIONS } from "../schema.ts";

export interface DownstreamDiscoveredTool {
  rawName: string;
  title?: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already exited
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseDownstreamToolsPage(raw: unknown): {
  tools: DownstreamDiscoveredTool[];
  nextCursor: string | null;
} {
  if (!isPlainObject(raw)) return { tools: [], nextCursor: null };
  const nextCursor =
    typeof raw.nextCursor === "string" && raw.nextCursor.length > 0 ? raw.nextCursor : null;
  if (!Array.isArray(raw.tools)) return { tools: [], nextCursor };
  const tools: DownstreamDiscoveredTool[] = [];
  for (const item of raw.tools) {
    if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    const schema = isPlainObject(item.inputSchema)
      ? item.inputSchema
      : { type: "object", properties: {} };
    const annotations = isPlainObject(item.annotations)
      ? {
          ...(typeof item.annotations.readOnlyHint === "boolean"
            ? { readOnlyHint: item.annotations.readOnlyHint }
            : {}),
          ...(typeof item.annotations.destructiveHint === "boolean"
            ? { destructiveHint: item.annotations.destructiveHint }
            : {}),
          ...(typeof item.annotations.idempotentHint === "boolean"
            ? { idempotentHint: item.annotations.idempotentHint }
            : {}),
          ...(typeof item.annotations.openWorldHint === "boolean"
            ? { openWorldHint: item.annotations.openWorldHint }
            : {}),
        }
      : undefined;
    tools.push({
      rawName: item.name.trim(),
      title: typeof item.title === "string" ? item.title : undefined,
      description: typeof item.description === "string" ? item.description : "",
      inputJsonSchema: schema,
      annotations,
    });
  }
  return { tools, nextCursor };
}

/**
 * Security helpers for external downstream stdio MCP servers:
 * - Minimal host environment allowlist (never blindly inherits AGENTX_* or host secrets)
 * - Secret/credential redaction for admin diagnostics and logs
 * - Workspace directory confinement & safe public error type
 */

export function sanitizeToolSegment(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  return cleaned || "tool";
}

export function resolveValidatedWorkspaceDir(
  chat: ChatServiceContract,
  orgId: string,
  projectId: string,
  workspaceId: string | null,
): string {
  let targetWorkspaceId = workspaceId;
  if (!targetWorkspaceId) {
    const project = chat.getProject(projectId);
    if (!project || project.orgId !== orgId) {
      throw new Error("Project not found in organization");
    }
    targetWorkspaceId = project.workspaceId;
  }
  const ws = chat.getWorkspace(targetWorkspaceId);
  if (!ws || ws.orgId !== orgId) {
    throw new Error("Workspace does not belong to organization");
  }
  if (!existsSync(ws.path)) {
    throw new Error(`Workspace path does not exist: ${ws.path}`);
  }
  const realPath = realpathSync(ws.path);
  if (!statSync(realPath).isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${realPath}`);
  }
  return realPath;
}

const SAFE_HOST_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
]);

export function buildIsolatedChildEnv(serverEnv: Record<string, string>): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      childEnv[key] = val;
    }
  }
  for (const [k, v] of Object.entries(serverEnv)) {
    childEnv[k] = v;
  }
  return childEnv;
}

const URL_CRED_RE = /(https?:\/\/)([^/\s@]+)@/gi;
const BEARER_RE = /\b(Bearer\s+)[^\s,;'"`]+/gi;
const KV_SECRET_RE =
  /\b([a-z0-9_-]*(?:token|secret|password|passwd|apikey|api_key|key|auth)[a-z0-9_-]*\s*[:=]\s*)([^\s,&;'"`]+)/gi;

export function redactDiagnosticText(
  raw: string,
  serverEnv: Record<string, string>,
  maxLen = 240,
): string {
  let out = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (!out) return "";

  // Redact any configured server env values (longest first to avoid partial match leaks)
  const secretValues = Array.from(
    new Set(
      Object.values(serverEnv)
        .map((v) => v.trim())
        .filter((v) => v.length >= 3),
    ),
  ).sort((a, b) => b.length - a.length);

  for (const secret of secretValues) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  out = out
    .replace(URL_CRED_RE, "$1[REDACTED]@")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(KV_SECRET_RE, "$1[REDACTED]");

  if (out.length > maxLen) {
    out = `${out.slice(0, maxLen)}...`;
  }
  return out;
}

export class DownstreamPublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DownstreamPublicError";
  }
}

export function validateDownstreamInitializeResult(raw: unknown): {
  protocolVersion: string;
  supportsTools: boolean;
} {
  if (!isPlainObject(raw)) {
    throw new Error("Downstream MCP initialize response must be an object");
  }
  const protocolVersion = typeof raw.protocolVersion === "string" ? raw.protocolVersion.trim() : "";
  if (
    !protocolVersion ||
    !(MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protocolVersion)
  ) {
    throw new Error(`Unsupported downstream MCP protocol version: ${protocolVersion || "missing"}`);
  }
  if (!isPlainObject(raw.serverInfo)) {
    throw new Error("Invalid downstream MCP serverInfo: must be an object");
  }
  if (typeof raw.serverInfo.name !== "string" || !raw.serverInfo.name.trim()) {
    throw new Error("Invalid downstream MCP serverInfo.name: must be a non-empty string");
  }
  if (typeof raw.serverInfo.version !== "string" || !raw.serverInfo.version.trim()) {
    throw new Error("Invalid downstream MCP serverInfo.version: must be a non-empty string");
  }
  if (!isPlainObject(raw.capabilities)) {
    throw new Error("Invalid downstream MCP capabilities: must be an object");
  }
  if (!Object.hasOwn(raw.capabilities, "tools") || raw.capabilities.tools === undefined) {
    return { protocolVersion, supportsTools: false };
  }
  const toolsCap = raw.capabilities.tools;
  if (!isPlainObject(toolsCap)) {
    throw new Error("Invalid downstream MCP capabilities.tools: must be an object");
  }
  if (
    Object.hasOwn(toolsCap, "listChanged") &&
    toolsCap.listChanged !== undefined &&
    typeof toolsCap.listChanged !== "boolean"
  ) {
    throw new Error("Invalid downstream MCP capabilities.tools.listChanged: must be a boolean");
  }
  return { protocolVersion, supportsTools: true };
}
