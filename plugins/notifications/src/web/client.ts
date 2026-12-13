import { hc } from "hono/client";
import type {
  CreateNotificationChannelInput,
  MarkReadAllInput,
  NotificationChannel,
  NotificationDelivery,
  NotificationEventType,
  NotificationInboxResponse,
  NotificationItem,
  TestNotificationChannelResponse,
  UpdateNotificationChannelInput,
} from "../schema.ts";
import type { NotificationsRoutes } from "../server/routes.ts";

export class NotificationsApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "NotificationsApiError";
    this.status = status;
  }
}

type JsonResponseLike = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

async function readErrorMessage(res: JsonResponseLike): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; message?: string };
    if (typeof data.error === "string" && data.error.trim()) return data.error;
    if (typeof data.message === "string" && data.message.trim()) return data.message;
  } catch {
    // ignore non-JSON body
  }
  return `Request failed (${res.status})`;
}

async function parseJsonOrThrow<T>(res: JsonResponseLike): Promise<T> {
  if (!res.ok) {
    throw new NotificationsApiError(res.status, await readErrorMessage(res));
  }
  return (await res.json()) as T;
}

export function createNotificationsClient(
  getToken: () => string | null,
  baseUrl = "/api/plugins/notifications",
) {
  const rpc = hc<NotificationsRoutes>(baseUrl, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = getToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });

  return {
    async listInbox(
      orgId: string,
      params?: {
        unreadOnly?: boolean;
        eventType?: NotificationEventType;
        projectId?: string;
        limit?: number;
      },
    ): Promise<NotificationInboxResponse> {
      const query: {
        unreadOnly?: string;
        eventType?: string;
        projectId?: string;
        limit?: string;
      } = {};
      if (params?.unreadOnly !== undefined) query.unreadOnly = String(params.unreadOnly);
      if (params?.eventType) query.eventType = params.eventType;
      if (params?.projectId) query.projectId = params.projectId;
      if (params?.limit !== undefined) query.limit = String(params.limit);
      const res = await rpc.orgs[":orgId"].inbox.$get({
        param: { orgId },
        query,
      });
      return parseJsonOrThrow<NotificationInboxResponse>(res);
    },

    async markRead(
      orgId: string,
      notificationId: string,
    ): Promise<{ item: NotificationItem; unreadCount: number }> {
      const res = await rpc.orgs[":orgId"].inbox[":notificationId"].read.$post({
        param: { orgId, notificationId },
      });
      return parseJsonOrThrow<{ item: NotificationItem; unreadCount: number }>(res);
    },

    async markUnread(
      orgId: string,
      notificationId: string,
    ): Promise<{ item: NotificationItem; unreadCount: number }> {
      const res = await rpc.orgs[":orgId"].inbox[":notificationId"].unread.$post({
        param: { orgId, notificationId },
      });
      return parseJsonOrThrow<{ item: NotificationItem; unreadCount: number }>(res);
    },

    async markAllRead(
      orgId: string,
      input: MarkReadAllInput = {},
    ): Promise<{ markedCount: number; unreadCount: number }> {
      const res = await rpc.orgs[":orgId"].inbox["read-all"].$post(
        { param: { orgId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          },
        },
      );
      return parseJsonOrThrow<{ markedCount: number; unreadCount: number }>(res);
    },

    async listChannels(orgId: string): Promise<NotificationChannel[]> {
      const res = await rpc.orgs[":orgId"].channels.$get({ param: { orgId } });
      const data = await parseJsonOrThrow<{ channels: NotificationChannel[] }>(res);
      return data.channels;
    },

    async createChannel(
      orgId: string,
      input: Partial<CreateNotificationChannelInput> & { name: string },
    ): Promise<NotificationChannel> {
      const res = await rpc.orgs[":orgId"].channels.$post(
        { param: { orgId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          },
        },
      );
      const data = await parseJsonOrThrow<{ channel: NotificationChannel }>(res);
      return data.channel;
    },

    async updateChannel(
      orgId: string,
      channelId: string,
      patch: UpdateNotificationChannelInput,
    ): Promise<NotificationChannel> {
      const res = await rpc.orgs[":orgId"].channels[":channelId"].$patch(
        { param: { orgId, channelId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
          },
        },
      );
      const data = await parseJsonOrThrow<{ channel: NotificationChannel }>(res);
      return data.channel;
    },

    async deleteChannel(orgId: string, channelId: string): Promise<void> {
      const res = await rpc.orgs[":orgId"].channels[":channelId"].$delete({
        param: { orgId, channelId },
      });
      await parseJsonOrThrow<{ deleted: true }>(res);
    },

    async testChannel(orgId: string, channelId: string): Promise<TestNotificationChannelResponse> {
      const res = await rpc.orgs[":orgId"].channels[":channelId"].test.$post({
        param: { orgId, channelId },
      });
      return parseJsonOrThrow<TestNotificationChannelResponse>(res);
    },

    async listDeliveries(
      orgId: string,
      params?: { channelId?: string; limit?: number },
    ): Promise<NotificationDelivery[]> {
      const query: { channelId?: string; limit?: string } = {};
      if (params?.channelId) query.channelId = params.channelId;
      if (params?.limit !== undefined) query.limit = String(params.limit);
      const res = await rpc.orgs[":orgId"].deliveries.$get({
        param: { orgId },
        query,
      });
      const data = await parseJsonOrThrow<{ deliveries: NotificationDelivery[] }>(res);
      return data.deliveries;
    },
  };
}

export type NotificationsClient = ReturnType<typeof createNotificationsClient>;
