import type { PluginContext } from "@agentx/core";
import { ConversationTypeSchema, type Permission, PluginConfigScopeSchema } from "@agentx/protocol";
import { z } from "zod";
import {
  BRIDGE_INVALID_PARAMS,
  BRIDGE_METHOD_NOT_FOUND,
  BRIDGE_PERMISSION_DENIED,
  BRIDGE_SERVER_ERROR,
  BridgeRpcError,
  sanitizeBridgeLogMessage,
  sanitizeBridgeLogMeta,
} from "./protocol.ts";

const LogParamsSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  message: z.string(),
  meta: z.record(z.unknown()).optional(),
});

const ConfigGetParamsSchema = z
  .object({
    scope: PluginConfigScopeSchema.optional(),
  })
  .default({});

const KvGetParamsSchema = z.object({
  scopeKey: z.string().default("global"),
  key: z.string().min(1),
});

const KvSetParamsSchema = z.object({
  scopeKey: z.string().default("global"),
  key: z.string().min(1),
  value: z.unknown(),
  ttlMs: z.number().int().positive().optional(),
});

const KvListParamsSchema = z.object({
  scopeKey: z.string().default("global"),
  prefix: z.string().optional(),
});

const KvIncrementParamsSchema = z.object({
  scopeKey: z.string().default("global"),
  key: z.string().min(1),
  delta: z.number().int().finite().default(1),
  ttlMs: z.number().int().positive().optional(),
});

const EmitEventParamsSchema = z.object({
  name: z.string().min(1),
  payload: z.unknown().optional(),
});

const ListMessagesParamsSchema = z.object({
  conversationType: ConversationTypeSchema,
  conversationId: z.string().min(1),
  limit: z.number().int().min(1).max(200).optional(),
  beforeId: z.string().min(1).optional(),
});

const SendMessageParamsSchema = z.object({
  orgId: z.string().min(1),
  conversationType: ConversationTypeSchema,
  conversationId: z.string().min(1),
  senderId: z.string().min(1),
  body: z.string().min(1),
  replyToId: z.string().nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
  targetAgentIds: z.array(z.string().min(1)).optional(),
  freshContext: z.boolean().optional(),
});

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const res = schema.safeParse(raw ?? {});
  if (!res.success) {
    throw new BridgeRpcError(BRIDGE_INVALID_PARAMS, `Invalid params: ${res.error.message}`);
  }
  return res.data;
}

function requirePermission(ctx: PluginContext, permission: Permission): void {
  try {
    ctx.assertPermission(permission);
  } catch (err) {
    throw new BridgeRpcError(
      BRIDGE_PERMISSION_DENIED,
      err instanceof Error ? err.message : `Missing permission "${permission}"`,
    );
  }
}

function requireHostService<K extends "storage" | "chat" | "orchestrator">(
  ctx: PluginContext,
  name: K,
) {
  const svc = ctx.optionalService(name);
  if (!svc) {
    throw new BridgeRpcError(
      BRIDGE_SERVER_ERROR,
      `Host service "${name}" is not available to plugin "${ctx.pluginId}" (declare it in manifest.inject)`,
    );
  }
  return svc;
}

export function handleHostLogNotification(
  ctx: PluginContext,
  params: unknown,
  secretsToRedact: readonly string[] = [],
): void {
  const parsed = LogParamsSchema.safeParse(params);
  if (!parsed.success) return;
  ctx.logger[parsed.data.level](
    sanitizeBridgeLogMessage(parsed.data.message, secretsToRedact),
    sanitizeBridgeLogMeta(parsed.data.meta, secretsToRedact),
  );
}

/**
 * Permission-enforced Host API JSON-RPC dispatcher for out-of-process child plugins.
 * Every storage operation is locked to `ctx.pluginId` and every privileged API verifies
 * `manifest.permissions` via `ctx.assertPermission(...)` before touching host services.
 */
export async function dispatchHostRpcCall(
  ctx: PluginContext,
  method: string,
  params: unknown,
  secretsToRedact: readonly string[] = [],
): Promise<unknown> {
  switch (method) {
    case "host/log": {
      const p = parseOrThrow(LogParamsSchema, params);
      ctx.logger[p.level](
        sanitizeBridgeLogMessage(p.message, secretsToRedact),
        sanitizeBridgeLogMeta(p.meta, secretsToRedact),
      );
      return { ok: true };
    }

    case "host/config.get": {
      const p = parseOrThrow(ConfigGetParamsSchema, params);
      return ctx.getConfig(p.scope);
    }

    case "host/storage.kv.get": {
      requirePermission(ctx, "storage:kv");
      const p = parseOrThrow(KvGetParamsSchema, params);
      const storage = requireHostService(ctx, "storage");
      const value = storage.getKv(ctx.pluginId, p.scopeKey, p.key);
      return { found: value !== undefined, value: value ?? null };
    }

    case "host/storage.kv.set": {
      requirePermission(ctx, "storage:kv");
      const p = parseOrThrow(KvSetParamsSchema, params);
      const storage = requireHostService(ctx, "storage");
      storage.setKv(
        ctx.pluginId,
        p.scopeKey,
        p.key,
        p.value,
        p.ttlMs ? { ttlMs: p.ttlMs } : undefined,
      );
      return { ok: true };
    }

    case "host/storage.kv.delete": {
      requirePermission(ctx, "storage:kv");
      const p = parseOrThrow(KvGetParamsSchema, params);
      const storage = requireHostService(ctx, "storage");
      storage.deleteKv(ctx.pluginId, p.scopeKey, p.key);
      return { ok: true };
    }

    case "host/storage.kv.list": {
      requirePermission(ctx, "storage:kv");
      const p = parseOrThrow(KvListParamsSchema, params);
      const storage = requireHostService(ctx, "storage");
      return { items: storage.listKv(ctx.pluginId, p.scopeKey, p.prefix) };
    }

    case "host/storage.kv.increment": {
      requirePermission(ctx, "storage:kv");
      const p = parseOrThrow(KvIncrementParamsSchema, params);
      const storage = requireHostService(ctx, "storage");
      const ttlOpt = p.ttlMs ? { ttlMs: p.ttlMs } : undefined;
      if (typeof storage.incrementKv === "function") {
        const value = storage.incrementKv(ctx.pluginId, p.scopeKey, p.key, p.delta, ttlOpt);
        return { value };
      }
      const existing = storage.getKv<unknown>(ctx.pluginId, p.scopeKey, p.key);
      const current = typeof existing === "number" && Number.isFinite(existing) ? existing : 0;
      const next = current + p.delta;
      storage.setKv(ctx.pluginId, p.scopeKey, p.key, next, ttlOpt);
      return { value: next };
    }

    case "host/events.emit": {
      requirePermission(ctx, "events:emit");
      const p = parseOrThrow(EmitEventParamsSchema, params);
      await ctx.events.emitCustom(p.name, p.payload);
      return { ok: true };
    }

    case "host/chat.listProjects": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ orgId: z.string().min(1) }), params);
      return { projects: requireHostService(ctx, "chat").listProjects(p.orgId) };
    }

    case "host/chat.getProject": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ projectId: z.string().min(1) }), params);
      return { project: requireHostService(ctx, "chat").getProject(p.projectId) };
    }

    case "host/chat.listChannels": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ projectId: z.string().min(1) }), params);
      return { channels: requireHostService(ctx, "chat").listChannels(p.projectId) };
    }

    case "host/chat.getChannel": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ channelId: z.string().min(1) }), params);
      return { channel: requireHostService(ctx, "chat").getChannel(p.channelId) };
    }

    case "host/chat.listThreads": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ channelId: z.string().min(1) }), params);
      return { threads: requireHostService(ctx, "chat").listThreads(p.channelId) };
    }

    case "host/chat.getThread": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ threadId: z.string().min(1) }), params);
      return { thread: requireHostService(ctx, "chat").getThread(p.threadId) };
    }

    case "host/chat.listMessages": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(ListMessagesParamsSchema, params);
      const chat = requireHostService(ctx, "chat");
      if (!chat.listMessages) {
        throw new BridgeRpcError(BRIDGE_SERVER_ERROR, "chat.listMessages is not supported by host");
      }
      return {
        messages: chat.listMessages(p.conversationType, p.conversationId, {
          limit: p.limit,
          beforeId: p.beforeId,
        }),
      };
    }

    case "host/chat.getMessage": {
      requirePermission(ctx, "chat:read");
      const p = parseOrThrow(z.object({ id: z.string().min(1) }), params);
      const chat = requireHostService(ctx, "chat");
      if (!chat.getMessage) {
        throw new BridgeRpcError(BRIDGE_SERVER_ERROR, "chat.getMessage is not supported by host");
      }
      return { message: chat.getMessage(p.id) };
    }

    case "host/orchestrator.sendMessage": {
      requirePermission(ctx, "chat:write");
      requirePermission(ctx, "orchestrator:run");
      const p = parseOrThrow(SendMessageParamsSchema, params);
      const chat = ctx.optionalService("chat");
      if (chat) {
        const resolvedOrgId = chat.resolveConversationOrgId(p.conversationType, p.conversationId);
        if (!resolvedOrgId || resolvedOrgId !== p.orgId) {
          throw new BridgeRpcError(
            BRIDGE_PERMISSION_DENIED,
            "Conversation does not belong to target organization",
          );
        }
      }
      const orchestrator = requireHostService(ctx, "orchestrator");
      const message = await orchestrator.sendMessage({
        ...p,
        skipCommands: true,
      });
      return { message };
    }

    default:
      throw new BridgeRpcError(BRIDGE_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
