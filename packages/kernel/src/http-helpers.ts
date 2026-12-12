import type { Agent } from "@agentx/protocol";
import { validator } from "hono/validator";
import { z } from "zod";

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
export const AgentCreateSchema = z.object({
  kind: z.string().min(1),
  name: z.string().min(1),
  handle: z.string().min(1),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  systemPromptMode: z.enum(["append", "replace"]).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  configWorkspaceId: z.string().min(1),
  defaultWorkspaceId: z.string().nullable().optional(),
});
export const ChannelCreateSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["text", "forum"]).default("text"),
});
export const ThreadCreateSchema = z.object({ title: z.string().min(1) });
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
  body: z.string().min(1),
  replyToId: z.string().nullable().optional(),
});
export const InputResponseSchema = z.object({ questionId: z.string().min(1), answer: z.string() });
export const CancelBodySchema = z.object({ agentId: z.string().min(1).optional() });
export const ChannelSettingsPatchSchema = z.object({
  teamMaxBatches: z.number().int().optional(),
  teamMaxRuns: z.number().int().optional(),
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

/**
 * Redacts sensitive environment variable values from Agent payloads returned over ordinary APIs.
 */
export function sanitizeAgentForApi(agent: Agent): Agent {
  const redactedEnv: Record<string, string> = {};
  for (const key of Object.keys(agent.env)) {
    redactedEnv[key] = "[REDACTED]";
  }
  return { ...agent, env: redactedEnv };
}

/**
 * Built-in Hono validator wrapper for Zod JSON bodies so `hc<KernelApiRoutes>`
 * automatically infers both request payload types and response types.
 */
export function zJson<T extends z.ZodTypeAny>(schema: T) {
  return validator("json", (value, c): z.infer<T> => {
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
