import {
  type Agent,
  AgentEnvPatchSchema,
  AgentFlagsSchema,
  AgentMcpConfigSchema,
  BackgroundTaskNotFoundError,
  BackgroundTaskOutputAccessError,
  BackgroundTaskStopRejectedError,
  BackgroundTaskTimeoutError,
  RuntimeSteerUncertainError,
  type User,
} from "@agentx/protocol";
import type { Context } from "hono";
import { validator } from "hono/validator";
import { z } from "zod";
import { mapPluginManagementError } from "./http-plugins.ts";
import { MAX_MESSAGE_ATTACHMENTS } from "./services/attachment-storage.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import {
  QueuedPromptNotFoundError,
  QueuedPromptNotSteerableError,
} from "./services/orchestrator.ts";
import { OrchestratorActionError } from "./services/orchestrator-actions.ts";

export type KernelEnv = { Variables: { user: User } };

export const SetupSchema = z.object({
  setupToken: z.string(),
  username: z.string(),
  displayName: z.string(),
  password: z.string(),
  orgName: z.string().optional(),
});

export const LoginSchema = z.object({ username: z.string(), password: z.string() });
export const WorkspaceCreateSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  type: z.string().optional(),
});
export const ProjectCreateSchema = z.object({
  name: z.string().min(1),
  workspaceId: z.string().min(1),
});
export const ProjectPatchSchema = z.object({
  name: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
});
export const AgentCreateSchema = z.object({
  kind: z.string().min(1),
  name: z.string().min(1),
  handle: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Invalid agent handle"),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  systemPromptMode: z.enum(["append", "replace"]).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  configWorkspaceId: z.string().min(1),
  defaultWorkspaceId: z.string().nullable().optional(),
  flags: AgentFlagsSchema.partial().optional(),
  mcpConfig: AgentMcpConfigSchema.optional(),
  env: z.record(z.string()).optional(),
});
export const AgentUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  handle: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Invalid agent handle")
    .optional(),
  kind: z.string().min(1).optional(),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  systemPromptMode: z.enum(["append", "replace"]).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  defaultWorkspaceId: z.string().nullable().optional(),
  flags: AgentFlagsSchema.partial().optional(),
  mcpConfig: AgentMcpConfigSchema.optional(),
  runtimeConfig: z.record(z.unknown()).optional(),
  env: z.record(z.string()).optional(),
  envPatch: AgentEnvPatchSchema.optional(),
});
export const ChannelCreateSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["text", "forum"]).default("text"),
});
export const ChannelSettingsPatchSchema = z.object({
  teamMaxBatches: z.number().int().optional(),
  teamMaxRuns: z.number().int().optional(),
});
export const ChannelPatchSchema = z.object({
  name: z.string().min(1).optional(),
  settings: ChannelSettingsPatchSchema.optional(),
});
export const ThreadCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().optional(),
});
export const ThreadPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
});
export const MembersUpdateSchema = z.object({
  members: z.array(
    z.object({ agentId: z.string().min(1), runWorkspaceId: z.string().nullable().optional() }),
  ),
});
export const MessageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before: z.string().optional(),
});
export const MessageCreateSchema = z.object({
  body: z.string().trim().min(1),
  replyToId: z.string().nullable().optional(),
});
export const MessagePatchSchema = z.object({
  body: z.string(),
});
export const RetryBodySchema = z.object({
  messageId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
});
export const SubagentStopSchema = z.object({
  agentId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  subagentId: z.string().min(1).optional(),
});
export const InputResponseSchema = z.object({ questionId: z.string().min(1), answer: z.string() });
export const CancelBodySchema = z.object({ agentId: z.string().min(1).optional() });
export const ProjectSearchQuerySchema = z.object({
  q: z.string().default(""),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 503;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 503, message: string) {
    super(message);
    this.status = status;
  }
}

export function extractBearerToken(authHeader?: string): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

export function sanitizeAgentForApi(agent: Agent): Agent {
  const redactedEnv: Record<string, string> = {};
  for (const key of Object.keys(agent.env)) {
    redactedEnv[key] = "[REDACTED]";
  }
  return { ...agent, env: redactedEnv };
}

export function isMultipartContentType(c: Context): boolean {
  const ct = c.req.header("content-type")?.toLowerCase() ?? "";
  return ct.includes("multipart/form-data");
}

export function validateUploadedFiles(
  files: ReadonlyArray<{ filename: string; data: Uint8Array }>,
): void {
  if (files.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new HttpError(400, `Too many attachments (maximum ${MAX_MESSAGE_ATTACHMENTS})`);
  }
  for (const f of files) {
    if (f.data.byteLength === 0) {
      throw new HttpError(400, `Empty attachment "${f.filename}" is not allowed`);
    }
  }
}

export function formatContentDisposition(
  dispositionType: "inline" | "attachment",
  filename: string,
): string {
  const safeName = filename.replace(/["\\\r\n]/g, "_") || "attachment";
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, "_").slice(0, 128) || "attachment";
  const encoded = encodeURIComponent(safeName).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export async function parseMultipartFiles(
  form: FormData,
): Promise<Array<{ filename: string; contentType: string; data: Uint8Array }>> {
  const rawEntries: FormDataEntryValue[] = [...form.getAll("files"), ...form.getAll("files[]")];
  const out: Array<{ filename: string; contentType: string; data: Uint8Array }> = [];
  for (const entry of rawEntries) {
    if (entry instanceof File) {
      out.push({
        filename: entry.name || "upload",
        contentType: entry.type || "application/octet-stream",
        data: new Uint8Array(await entry.arrayBuffer()),
      });
    }
  }
  return out;
}

export function createAccessGuards(auth: AuthService, chat: ChatService) {
  const requireOrgMember = (userId: string, orgId: string): void => {
    if (!auth.isOrgMember(userId, orgId)) {
      throw new HttpError(403, "forbidden");
    }
  };
  const validateMembersInOrg = (
    orgId: string,
    members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
  ): void => {
    for (const m of members) {
      const agent = chat.getAgent(m.agentId);
      if (!agent || agent.orgId !== orgId) {
        throw new HttpError(400, `Invalid agent "${m.agentId}" for organization`);
      }
      if (m.runWorkspaceId) {
        const ws = chat.getWorkspace(m.runWorkspaceId);
        if (!ws || ws.orgId !== orgId) {
          throw new HttpError(400, `Invalid runWorkspaceId "${m.runWorkspaceId}" for organization`);
        }
      }
    }
  };
  return { requireOrgMember, validateMembersInOrg };
}

export function zJson<T extends z.ZodTypeAny>(schema: T) {
  return validator("json", (value, c): z.infer<T> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return c.json({ error: "validation_error", issues: parsed.error.issues }, 400) as never;
    }
    return parsed.data;
  });
}

export function zJsonOrMultipart<T extends z.ZodTypeAny>(schema: T) {
  return validator("json", (value, c): z.infer<T> => {
    if (isMultipartContentType(c)) {
      return undefined as unknown as z.infer<T>;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return c.json({ error: "validation_error", issues: parsed.error.issues }, 400) as never;
    }
    return parsed.data;
  });
}

export function zQuery<T extends z.ZodTypeAny>(schema: T) {
  return validator("query", (value, c): z.infer<T> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return c.json({ error: "validation_error", issues: parsed.error.issues }, 400) as never;
    }
    return parsed.data;
  });
}

export function mapKernelHttpError(err: unknown): {
  status: 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503 | 504;
  body: Record<string, unknown>;
} {
  if (err instanceof HttpError || err instanceof OrchestratorActionError) {
    return { status: err.status, body: { error: err.message } };
  }
  const pluginErr = mapPluginManagementError(err);
  if (pluginErr) return pluginErr;
  if (err instanceof QueuedPromptNotFoundError || err instanceof BackgroundTaskNotFoundError) {
    return { status: 404, body: { error: err.message } };
  }
  if (err instanceof BackgroundTaskOutputAccessError) {
    return { status: 403, body: { error: err.message } };
  }
  if (
    err instanceof QueuedPromptNotSteerableError ||
    err instanceof BackgroundTaskStopRejectedError
  ) {
    return { status: 409, body: { error: err.message } };
  }
  if (err instanceof RuntimeSteerUncertainError || err instanceof BackgroundTaskTimeoutError) {
    return { status: 504, body: { error: err.message } };
  }
  if (err instanceof z.ZodError) {
    return { status: 400, body: { error: "validation_error", issues: err.issues } };
  }
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  const status =
    lower.includes("already set up") || lower.includes("already being submitted")
      ? 409
      : lower.includes("shutting down")
        ? 503
        : lower.includes("not found")
          ? 404
          : lower.includes("invalid") || lower.includes("must be at least")
            ? 400
            : 500;
  return { status, body: { error: message } };
}
