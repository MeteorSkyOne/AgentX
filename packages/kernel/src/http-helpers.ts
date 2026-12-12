import type { Agent } from "@agentx/protocol";
import { validator } from "hono/validator";
import type { z } from "zod";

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
