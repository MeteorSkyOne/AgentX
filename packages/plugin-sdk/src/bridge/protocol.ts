import { McpToolAnnotationsSchema } from "@agentx/protocol";
import { z } from "zod";

export const BRIDGE_PROTOCOL_VERSION = "2.0" as const;

export const BRIDGE_PARSE_ERROR = -32700;
export const BRIDGE_INVALID_REQUEST = -32600;
export const BRIDGE_METHOD_NOT_FOUND = -32601;
export const BRIDGE_INVALID_PARAMS = -32602;
export const BRIDGE_INTERNAL_ERROR = -32603;
export const BRIDGE_SERVER_ERROR = -32000;
export const BRIDGE_PERMISSION_DENIED = -32003;

export const MAX_BRIDGE_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_BRIDGE_HTTP_BODY_BYTES = 1 * 1024 * 1024;
export const MAX_BRIDGE_STDERR_BYTES = 16 * 1024;
export const DEFAULT_BRIDGE_MAX_OUTBOUND_BYTES = 4 * 1024 * 1024;
export const DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES = 256;
export const DEFAULT_BRIDGE_MAX_EVENT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_BRIDGE_MAX_EVENT_MESSAGES = 64;
export const DEFAULT_BRIDGE_MAX_CONTROL_MESSAGES = 64;
export const DEFAULT_BRIDGE_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_BRIDGE_GRACEFUL_KILL_MS = 500;
export const DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS = 32;

export type BridgeIncomingRequestHandler = (
  method: string,
  params: unknown,
) => unknown | Promise<unknown>;

export type BridgeIncomingNotificationHandler = (method: string, params: unknown) => void;

export interface OutboundQueueLimits {
  maxBytes?: number;
  maxMessages?: number;
  maxEventBytes?: number;
  maxEventMessages?: number;
  maxControlMessages?: number;
}

export interface BridgeProcessTrackerLike {
  register(pid: number): void;
  unregister(pid: number): void;
}

export interface OutOfProcessTransportOptions {
  pluginId: string;
  cmd: string[];
  cwd?: string;
  env: Record<string, string>;
  secretsToRedact?: readonly string[];
  defaultRequestTimeoutMs?: number;
  gracefulKillTimeoutMs?: number;
  maxConcurrentHostCalls?: number;
  maxPendingRequests?: number;
  outboundLimits?: OutboundQueueLimits;
  processTracker?: BridgeProcessTrackerLike;
  onIncomingRequest: BridgeIncomingRequestHandler;
  onIncomingNotification?: BridgeIncomingNotificationHandler;
  onUnexpectedExit?: (code: number | null, stderrTail: string) => void;
}

export const BridgeCommandDeclarationSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  description: z.string().min(1),
  usage: z.string().optional(),
  supportsTargets: z.boolean().optional(),
});
export type BridgeCommandDeclaration = z.infer<typeof BridgeCommandDeclarationSchema>;

export const BridgeMcpToolDeclarationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  title: z.string().optional(),
  description: z.string().min(1),
  inputJsonSchema: z.record(z.unknown()),
  annotations: McpToolAnnotationsSchema.optional(),
  requiredRole: z.enum(["member", "admin"]).optional(),
});
export type BridgeMcpToolDeclaration = z.infer<typeof BridgeMcpToolDeclarationSchema>;

export const BridgeHookDeclarationSchema = z.object({
  name: z.string().min(1),
  priority: z.number().int().optional(),
  timeoutMs: z.number().int().min(50).max(30_000).optional(),
  onError: z.enum(["fail_open", "fail_closed"]).optional(),
});
export type BridgeHookDeclaration = z.infer<typeof BridgeHookDeclarationSchema>;

export const BridgeHttpMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
export type BridgeHttpMethod = z.infer<typeof BridgeHttpMethodSchema>;

export const BridgeHttpRouteDeclarationSchema = z.object({
  method: BridgeHttpMethodSchema,
  path: z
    .string()
    .regex(/^\/[a-zA-Z0-9/_.:-]*$/, "HTTP route path must start with '/' and use safe segments"),
  public: z.boolean().optional(),
});
export type BridgeHttpRouteDeclaration = z.infer<typeof BridgeHttpRouteDeclarationSchema>;

export const BridgeInitializeResultSchema = z.object({
  protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
  commands: z.array(BridgeCommandDeclarationSchema).default([]),
  mcpTools: z.array(BridgeMcpToolDeclarationSchema).default([]),
  hooks: z.array(BridgeHookDeclarationSchema).default([]),
  events: z.array(z.string().min(1)).default([]),
  httpRoutes: z.array(BridgeHttpRouteDeclarationSchema).default([]),
});
export type BridgeInitializeResult = z.infer<typeof BridgeInitializeResultSchema>;

export const BridgeCommandResultSchema = z.object({
  body: z.string(),
  metadata: z.record(z.unknown()).optional(),
});

export const BridgeHookResultSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("continue"),
    payload: z.unknown().optional(),
  }),
  z.object({
    action: z.literal("abort"),
    reason: z.string().min(1),
  }),
]);

export const BridgeHttpResponseSchema = z.object({
  status: z.number().int().min(100).max(599).default(200),
  headers: z.record(z.string()).optional(),
  body: z.unknown().optional(),
});

export class BridgeRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "BridgeRpcError";
    this.code = code;
    this.data = data;
  }
}

const SAFE_BASELINE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

const FORBIDDEN_ENV_KEY_RE =
  /^(?:LD_.*|DYLD_.*|NODE_OPTIONS|BUN_OPTIONS|BASH_ENV|ENV|IFS|PYTHONSTARTUP|AGENTX_.*)$/i;

/**
 * Builds an isolated child environment that never leaks host secrets (`AGENTX_*`, API keys, etc.)
 * and blocks dangerous loader/interpreter injection variables.
 */
export function buildBridgeChildEnv(
  declaredEnv?: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_BASELINE_ENV_KEYS) {
    const value = hostEnv[key];
    if (typeof value === "string") out[key] = value;
  }
  out.PYTHONUNBUFFERED = "1";
  if (declaredEnv) {
    for (const [key, value] of Object.entries(declaredEnv)) {
      if (FORBIDDEN_ENV_KEY_RE.test(key)) {
        throw new Error(`Forbidden environment variable in out-of-process plugin: "${key}"`);
      }
      out[key] = value;
    }
  }
  return out;
}

const SENSITIVE_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
  "x-agentx-setup-token",
]);

const FORBIDDEN_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "transfer-encoding",
  "content-length",
  "connection",
  "keep-alive",
  "upgrade",
]);

export function sanitizeRequestHeadersForBridge(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (SENSITIVE_REQUEST_HEADERS.has(lower)) return;
    result[lower] = value;
  });
  return result;
}

export function sanitizeResponseHeadersFromBridge(
  headers?: Record<string, string>,
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_RESPONSE_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) continue;
    result[key] = value;
  }
  return result;
}

export function redactBridgeSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const sorted = [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, "$1[REDACTED]@")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[REDACTED]",
    );
}
