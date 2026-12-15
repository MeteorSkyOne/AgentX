import { IdPrefix, type Message, newId } from "@agentx/protocol";
import { redactMessageProcessDetails } from "./services/orchestrator-metadata.ts";

export const BROADCAST_EVENTS = [
  "message.created",
  "message.updated",
  "message.deleted",
  "run.started",
  "run.delta",
  "run.progress",
  "run.completed",
  "run.canceled",
  "run.failed",
  "run.input_request",
  "run.input_resolved",
  "queue.added",
  "queue.removed",
  "background_tasks.updated",
  "plugin.state_changed",
  "plugin.management_updated",
  "plugin.custom",
];

export function extractEventScope(payload: unknown): {
  orgId?: string;
  conversationType?: string;
  conversationId?: string;
} {
  if (typeof payload !== "object" || payload === null) return {};
  const obj = payload as Record<string, unknown>;
  if (typeof obj.orgId === "string") {
    return {
      orgId: obj.orgId,
      conversationType: typeof obj.conversationType === "string" ? obj.conversationType : undefined,
      conversationId: typeof obj.conversationId === "string" ? obj.conversationId : undefined,
    };
  }
  const msg = obj.message as Record<string, unknown> | undefined;
  if (msg && typeof msg.orgId === "string") {
    return {
      orgId: msg.orgId,
      conversationType: typeof msg.conversationType === "string" ? msg.conversationType : undefined,
      conversationId: typeof msg.conversationId === "string" ? msg.conversationId : undefined,
    };
  }
  return {};
}

export function sanitizeEventPayload(evtName: string, payload: unknown): unknown {
  if (
    (evtName === "message.created" || evtName === "message.updated") &&
    typeof payload === "object" &&
    payload !== null
  ) {
    const obj = payload as Record<string, unknown>;
    if (obj.message && typeof obj.message === "object") {
      return {
        ...obj,
        message: redactMessageProcessDetails(obj.message as Message),
      };
    }
  }
  return payload;
}

export function buildWsEnvelope(
  evtName: string,
  payload: unknown,
  scope?: { orgId?: string; conversationType?: string; conversationId?: string },
): string {
  const now = Date.now();
  return JSON.stringify({
    id: newId(IdPrefix.event),
    type: evtName,
    ...(scope?.orgId ? { orgId: scope.orgId } : {}),
    ...(scope?.conversationType ? { conversationType: scope.conversationType } : {}),
    ...(scope?.conversationId ? { conversationId: scope.conversationId } : {}),
    payload,
    createdAt: now,
    ts: now,
  });
}

const SESSION_ORG_CACHE_TTL_MS = 5_000;
const MAX_SESSION_ORG_CACHE_ENTRIES = 10_000;

export class SessionOrgCheckCache {
  private readonly entries = new Map<
    string,
    { status: "ok" | "session_expired" | "not_member"; cachedAt: number }
  >();

  getOrCheck(
    tokenHash: string,
    orgId: string,
    now: number,
    allowCached: boolean,
    checkFn: (tokenHash: string, orgId: string) => "ok" | "session_expired" | "not_member",
  ): "ok" | "session_expired" | "not_member" {
    const cacheKey = `${tokenHash}:${orgId}`;
    if (allowCached) {
      const cached = this.entries.get(cacheKey);
      if (cached && now - cached.cachedAt < SESSION_ORG_CACHE_TTL_MS) {
        return cached.status;
      }
    }
    const status = checkFn(tokenHash, orgId);
    if (status === "session_expired") {
      this.invalidateToken(tokenHash);
      return status;
    }
    if (this.entries.size >= MAX_SESSION_ORG_CACHE_ENTRIES) {
      for (const [k, v] of this.entries) {
        if (now - v.cachedAt >= SESSION_ORG_CACHE_TTL_MS) {
          this.entries.delete(k);
        }
      }
      if (this.entries.size >= MAX_SESSION_ORG_CACHE_ENTRIES) {
        this.entries.clear();
      }
    }
    this.entries.set(cacheKey, { status, cachedAt: now });
    return status;
  }

  invalidateToken(tokenHash: string): void {
    const prefix = `${tokenHash}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
