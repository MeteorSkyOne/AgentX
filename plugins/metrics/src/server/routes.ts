import type {
  AuthServiceContract,
  Channel,
  ChatServiceContract,
  ConversationType,
  Project,
  User,
} from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { validator } from "hono/validator";
import type { MetricsFilter } from "../schema.ts";
import { normalizeProvider } from "./calculator.ts";
import type { MetricsStore } from "./store.ts";

const PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DIGITS_RE = /^\d+$/;

export class MetricsError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;

  constructor(status: ContentfulStatusCode, code: string, message: string) {
    super(message);
    this.name = "MetricsError";
    this.status = status;
    this.code = code;
  }
}

export function createMetricsRouter(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  store: MetricsStore,
) {
  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) {
      throw new HTTPException(401, { message: "unauthorized" });
    }
    return user;
  };

  const resolveAuthorizedProject = (env: unknown, projectId: string): Project => {
    const user = getUser(env);
    const project = chat.getProject(projectId);
    if (!project || !auth.isOrgMember(user.id, project.orgId)) {
      throw new MetricsError(404, "project_not_found", "Project not found");
    }
    return project;
  };

  const resolveAuthorizedChannel = (env: unknown, channelId: string): Channel => {
    const user = getUser(env);
    const channel = chat.getChannel(channelId);
    if (!channel || !auth.isOrgMember(user.id, channel.orgId)) {
      throw new MetricsError(404, "channel_not_found", "Channel not found");
    }
    return channel;
  };

  const resolveAuthorizedConversation = (
    env: unknown,
    rawType: string,
    conversationId: string,
  ): { orgId: string; type: ConversationType; id: string } => {
    const user = getUser(env);
    if (rawType !== "channel" && rawType !== "thread") {
      throw new MetricsError(400, "invalid_conversation_type", "Unknown conversation type");
    }
    const orgId = chat.resolveConversationOrgId(rawType, conversationId);
    if (!orgId || !auth.isOrgMember(user.id, orgId)) {
      throw new MetricsError(404, "conversation_not_found", "Conversation not found");
    }
    return { orgId, type: rawType, id: conversationId };
  };

  interface RawMetricsQuery {
    limit?: string;
    provider?: string;
    group?: string;
  }

  const parseFilter = (query: RawMetricsQuery): MetricsFilter => {
    let limit = 100;
    const rawLimit = query.limit?.trim() ?? "";
    if (rawLimit !== "") {
      if (!DIGITS_RE.test(rawLimit)) {
        throw new MetricsError(400, "invalid_limit", "Invalid limit");
      }
      const parsed = Number.parseInt(rawLimit, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new MetricsError(400, "invalid_limit", "Invalid limit");
      }
      limit = parsed === 0 ? 100 : Math.min(parsed, 500);
    }

    const rawProvider = query.provider?.trim() ?? "";
    let provider = "";
    if (rawProvider !== "") {
      if (!PROVIDER_SLUG_RE.test(rawProvider)) {
        throw new MetricsError(400, "invalid_provider", "Invalid provider");
      }
      provider = normalizeProvider(rawProvider);
    }

    const rawGroup = query.group?.trim() ?? "";
    if (rawGroup !== "" && rawGroup !== "agent") {
      throw new MetricsError(400, "invalid_group", "Invalid group");
    }

    return { limit, provider, group: rawGroup };
  };

  const queryValidator = validator(
    "query",
    (value: Record<string, string | string[] | undefined>): RawMetricsQuery => {
      const readFirst = (raw: string | string[] | undefined): string | undefined =>
        Array.isArray(raw) ? raw[0] : raw;
      return {
        limit: readFirst(value.limit),
        provider: readFirst(value.provider),
        group: readFirst(value.group),
      };
    },
  );

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof MetricsError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get("/projects/:projectId/scopes", (c) => {
      const project = resolveAuthorizedProject(c.env, c.req.param("projectId"));
      const channels = chat.listChannels(project.id);
      const threads: Array<{ id: string; channelId: string; title: string }> = [];
      for (const ch of channels) {
        if (ch.type !== "forum") continue;
        for (const thr of chat.listThreads(ch.id)) {
          threads.push({ id: thr.id, channelId: ch.id, title: thr.title });
        }
      }
      return c.json({
        projectId: project.id,
        channels: channels.map((ch) => ({ id: ch.id, name: ch.name, type: ch.type })),
        threads,
      });
    })
    .get("/projects/:projectId", queryValidator, (c) => {
      const project = resolveAuthorizedProject(c.env, c.req.param("projectId"));
      const filter = parseFilter(c.req.valid("query"));
      return c.json({
        metrics: store.listByProject(project.orgId, project.id, filter),
        overview: store.overviewByProject(project.orgId, project.id, filter.provider),
      });
    })
    .get("/channels/:channelId", queryValidator, (c) => {
      const channel = resolveAuthorizedChannel(c.env, c.req.param("channelId"));
      const filter = parseFilter(c.req.valid("query"));
      return c.json({
        metrics: store.listByChannel(channel.orgId, channel.id, filter),
        overview: store.overviewByChannel(channel.orgId, channel.id, filter.provider),
      });
    })
    .get("/conversations/:type/:id", queryValidator, (c) => {
      const conv = resolveAuthorizedConversation(c.env, c.req.param("type"), c.req.param("id"));
      const filter = parseFilter(c.req.valid("query"));
      return c.json({
        metrics: store.listByConversation(conv.orgId, conv.type, conv.id, filter),
        overview: store.overviewByConversation(conv.orgId, conv.type, conv.id, filter.provider),
      });
    });
}

export type MetricsRoutes = ReturnType<typeof createMetricsRouter>;
