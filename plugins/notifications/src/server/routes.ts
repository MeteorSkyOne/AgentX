import type { AuthServiceContract } from "@agentx/plugin-sdk";
import type { Organization, User } from "@agentx/protocol";
import { Hono } from "hono";
import { validator } from "hono/validator";
import {
  CreateNotificationChannelInputSchema,
  DEFAULT_DELIVERIES_LIMIT,
  DEFAULT_INBOX_LIMIT,
  MAX_DELIVERIES_LIMIT,
  MAX_INBOX_LIMIT,
  MarkReadAllInputSchema,
  type NotificationEventType,
  NotificationEventTypeSchema,
  UpdateNotificationChannelInputSchema,
} from "../schema.ts";
import type { NotificationsDispatcher } from "./dispatcher.ts";
import { ChannelLimitError, type NotificationsStore, UnknownProviderError } from "./store.ts";
import { NotificationValidationError, WebhookDeliveryError } from "./webhook.ts";

export class NotificationsHttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 502;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 502, message: string) {
    super(message);
    this.name = "NotificationsHttpError";
    this.status = status;
  }
}

function parseStrictLimit(raw: string | undefined, defaultLimit: number, maxLimit: number): number {
  if (raw === undefined || raw === "") return defaultLimit;
  if (!/^\d+$/.test(raw)) {
    throw new NotificationsHttpError(400, "Invalid limit query parameter");
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > maxLimit) {
    throw new NotificationsHttpError(400, `limit must be between 1 and ${maxLimit}`);
  }
  return n;
}

function parseOptionalBoolean(raw: string | undefined, field: string): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new NotificationsHttpError(400, `Invalid ${field} query parameter`);
}

function parseOptionalEventType(raw: string | undefined): NotificationEventType | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = NotificationEventTypeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NotificationsHttpError(400, "Invalid eventType query parameter");
  }
  return parsed.data;
}

function extractUser(c: { env: unknown }): User | undefined {
  const envObj = c.env as { hostVars?: { user?: User } } | undefined;
  return envObj?.hostVars?.user;
}

function requireUserOrg(
  c: { env: unknown },
  auth: AuthServiceContract,
  orgId: string,
): { user: User; org: Organization } {
  const user = extractUser(c);
  if (!user) throw new NotificationsHttpError(401, "unauthorized");
  const org = auth.listOrganizationsForUser(user.id).find((o) => o.id === orgId);
  if (!org) throw new NotificationsHttpError(404, "organization not found");
  return { user, org };
}

function requireOrgAdmin(org: Organization): void {
  if (org.role !== "owner" && org.role !== "admin") {
    throw new NotificationsHttpError(403, "admin_role_required");
  }
}

async function readJsonBody(req: Request, allowEmpty = false): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) {
    if (allowEmpty) return {};
    throw new NotificationsHttpError(400, "Request body is required");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new NotificationsHttpError(400, "Malformed JSON body");
  }
}

export function createNotificationsRouter(
  auth: AuthServiceContract,
  store: NotificationsStore,
  dispatcher: NotificationsDispatcher,
  now: () => number = () => Date.now(),
) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof NotificationsHttpError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof NotificationValidationError || err instanceof UnknownProviderError) {
      return c.json({ error: err.message }, 400);
    }
    if (err instanceof ChannelLimitError) {
      return c.json({ error: err.message }, 409);
    }
    if (err instanceof WebhookDeliveryError) {
      return c.json({ error: err.message, statusCode: err.statusCode }, 502);
    }
    return c.json({ error: "Internal notifications error" }, 500);
  });

  const routes = app
    .get(
      "/orgs/:orgId/inbox",
      validator(
        "query",
        (
          value: Record<string, string | string[] | undefined>,
        ): {
          unreadOnly?: string;
          eventType?: string;
          projectId?: string;
          limit?: string;
        } => ({
          unreadOnly: typeof value.unreadOnly === "string" ? value.unreadOnly : undefined,
          eventType: typeof value.eventType === "string" ? value.eventType : undefined,
          projectId: typeof value.projectId === "string" ? value.projectId : undefined,
          limit: typeof value.limit === "string" ? value.limit : undefined,
        }),
      ),
      (c) => {
        const { user, org } = requireUserOrg(c, auth, c.req.param("orgId"));
        const q = c.req.valid("query");
        const unreadOnly = parseOptionalBoolean(q.unreadOnly, "unreadOnly");
        const eventType = parseOptionalEventType(q.eventType);
        const projectId = q.projectId?.trim() || undefined;
        const limit = parseStrictLimit(q.limit, DEFAULT_INBOX_LIMIT, MAX_INBOX_LIMIT);

        const inbox = store.listInbox({
          orgId: c.req.param("orgId"),
          userId: user.id,
          unreadOnly,
          eventType,
          projectId,
          limit,
        });
        return c.json({
          ...inbox,
          canManageChannels: org.role === "owner" || org.role === "admin",
        });
      },
    )
    .post("/orgs/:orgId/inbox/read-all", async (c) => {
      const { user } = requireUserOrg(c, auth, c.req.param("orgId"));
      const raw = await readJsonBody(c.req.raw, true);
      const parsed = MarkReadAllInputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new NotificationsHttpError(400, parsed.error.issues[0]?.message ?? "Invalid input");
      }
      const result = store.markAllRead({
        orgId: c.req.param("orgId"),
        userId: user.id,
        projectId: parsed.data.projectId,
        beforeMs: parsed.data.beforeMs,
        now: now(),
      });
      return c.json(result);
    })
    .post("/orgs/:orgId/inbox/:notificationId/read", (c) => {
      const { user } = requireUserOrg(c, auth, c.req.param("orgId"));
      const result = store.markRead({
        orgId: c.req.param("orgId"),
        userId: user.id,
        notificationId: c.req.param("notificationId"),
        now: now(),
      });
      if (!result) throw new NotificationsHttpError(404, "notification not found");
      return c.json(result);
    })
    .post("/orgs/:orgId/inbox/:notificationId/unread", (c) => {
      const { user } = requireUserOrg(c, auth, c.req.param("orgId"));
      const result = store.markUnread({
        orgId: c.req.param("orgId"),
        userId: user.id,
        notificationId: c.req.param("notificationId"),
      });
      if (!result) throw new NotificationsHttpError(404, "notification not found");
      return c.json(result);
    })
    .get("/orgs/:orgId/channels", (c) => {
      const { org } = requireUserOrg(c, auth, c.req.param("orgId"));
      requireOrgAdmin(org);
      const channels = store.listChannels(org.id);
      return c.json({ channels });
    })
    .post("/orgs/:orgId/channels", async (c) => {
      const { user, org } = requireUserOrg(c, auth, c.req.param("orgId"));
      requireOrgAdmin(org);
      const raw = await readJsonBody(c.req.raw);
      const parsed = CreateNotificationChannelInputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new NotificationsHttpError(400, parsed.error.issues[0]?.message ?? "Invalid input");
      }
      const channel = store.createChannel({
        orgId: org.id,
        type: parsed.data.type,
        name: parsed.data.name,
        enabled: parsed.data.enabled,
        url: parsed.data.url,
        secret: parsed.data.secret,
        events: parsed.data.events,
        config: parsed.data.config,
        createdBy: user.id,
        now: now(),
      });
      return c.json({ channel }, 201);
    })
    .patch("/orgs/:orgId/channels/:channelId", async (c) => {
      const { org } = requireUserOrg(c, auth, c.req.param("orgId"));
      requireOrgAdmin(org);
      const raw = await readJsonBody(c.req.raw);
      const parsed = UpdateNotificationChannelInputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new NotificationsHttpError(400, parsed.error.issues[0]?.message ?? "Invalid input");
      }
      const channel = store.updateChannel({
        orgId: org.id,
        channelId: c.req.param("channelId"),
        name: parsed.data.name,
        enabled: parsed.data.enabled,
        url: parsed.data.url,
        secret: parsed.data.secret,
        events: parsed.data.events,
        config: parsed.data.config,
        now: now(),
      });
      if (!channel) throw new NotificationsHttpError(404, "channel not found");
      return c.json({ channel });
    })
    .delete("/orgs/:orgId/channels/:channelId", (c) => {
      const { org } = requireUserOrg(c, auth, c.req.param("orgId"));
      requireOrgAdmin(org);
      const deleted = store.deleteChannel(org.id, c.req.param("channelId"));
      if (!deleted) throw new NotificationsHttpError(404, "channel not found");
      return c.json({ deleted: true });
    })
    .post("/orgs/:orgId/channels/:channelId/test", async (c) => {
      const { org } = requireUserOrg(c, auth, c.req.param("orgId"));
      requireOrgAdmin(org);
      const channel = store.getStoredChannel(org.id, c.req.param("channelId"));
      if (!channel) throw new NotificationsHttpError(404, "channel not found");
      const result = await dispatcher.sendTestChannel(channel, c.req.raw.signal);
      return c.json({ ok: true as const, ...result });
    })
    .get(
      "/orgs/:orgId/deliveries",
      validator(
        "query",
        (
          value: Record<string, string | string[] | undefined>,
        ): {
          channelId?: string;
          limit?: string;
        } => ({
          channelId: typeof value.channelId === "string" ? value.channelId : undefined,
          limit: typeof value.limit === "string" ? value.limit : undefined,
        }),
      ),
      (c) => {
        const { org } = requireUserOrg(c, auth, c.req.param("orgId"));
        requireOrgAdmin(org);
        const q = c.req.valid("query");
        const channelId = q.channelId?.trim() || undefined;
        const limit = parseStrictLimit(q.limit, DEFAULT_DELIVERIES_LIMIT, MAX_DELIVERIES_LIMIT);
        const deliveries = store.listDeliveries({
          orgId: org.id,
          channelId,
          limit,
        });
        return c.json({ deliveries });
      },
    );

  return routes;
}

export type NotificationsRoutes = ReturnType<typeof createNotificationsRouter>;
