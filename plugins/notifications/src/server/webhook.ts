import { createHmac } from "node:crypto";
import type {
  Attachment,
  ConversationType,
  InputRequestOption,
  Message,
  MessageReplyPreview,
} from "@agentx/protocol";
import {
  MAX_WEBHOOK_SECRET_LENGTH,
  MAX_WEBHOOK_URL_LENGTH,
  type NotificationEventType,
} from "../schema.ts";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_URL_BODY_LIMIT = 50;
export const WEBHOOK_MESSAGE_BODY_LIMIT = 50;
export const WEBHOOK_REPLY_BODY_LIMIT = 50;
export const WEBHOOK_PAYLOAD_BYTE_LIMIT = 8_192;

const PLACEHOLDER_RE = /\$\{(title|body)\}|\$%7b(title|body)%7d|%24%7b(title|body)%7d/gi;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

export class NotificationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationValidationError";
  }
}

export class WebhookDeliveryError extends Error {
  readonly statusCode: number | null;

  constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.name = "WebhookDeliveryError";
    this.statusCode = statusCode;
  }
}

export interface StoredNotificationChannel {
  id: string;
  orgId: string;
  type: string;
  name: string;
  enabled: boolean;
  events: NotificationEventType[];
  config: Record<string, unknown>;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookInputRequestPayload {
  runId: string;
  agentId: string;
  questionId: string;
  question: string;
  options: InputRequestOption[];
}

export interface WebhookNotificationPayload {
  event: NotificationEventType;
  delivery: string;
  title: string;
  organizationId: string;
  conversationType?: ConversationType;
  conversationId?: string;
  message?: {
    id: string;
    orgId: string;
    conversationType: ConversationType;
    conversationId: string;
    senderType: Message["senderType"];
    senderId: string;
    kind: string;
    body: string;
    metadata?: Record<string, unknown>;
    replyToId: string | null;
    replyTo?: MessageReplyPreview | null;
    attachments?: Attachment[];
    createdAt: number;
  };
  inputRequest?: WebhookInputRequestPayload;
  test?: boolean;
  createdAt: number;
}

export interface NotifierDeliveryContext {
  channel: StoredNotificationChannel;
  payload: WebhookNotificationPayload;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface NotifierDeliveryResult {
  statusCode: number;
}

export interface NotifierProvider {
  readonly type: string;
  validateConfig(config: Record<string, unknown>, enabled: boolean): Record<string, unknown>;
  deliver(ctx: NotifierDeliveryContext): Promise<NotifierDeliveryResult>;
}

export function truncateCodePoints(value: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  if (limit <= 3) return chars.slice(0, limit).join("");
  return `${chars.slice(0, limit - 3).join("")}...`;
}

export function normalizeSnippet(value: string, limit: number, fallback: string): string {
  const collapsed = value.trim().replace(/\s+/g, " ");
  if (!collapsed) return fallback;
  return truncateCodePoints(collapsed, limit);
}

export function hasWebhookURLPlaceholder(value: string): boolean {
  PLACEHOLDER_RE.lastIndex = 0;
  return PLACEHOLDER_RE.test(value);
}

export function sanitizeDeliveryErrorMessage(raw: string): string {
  const redacted = raw.replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]").trim();
  return truncateCodePoints(redacted || "Webhook delivery failed", 240);
}

export function validateWebhookURL(rawValue: string, enabled: boolean): string {
  const value = rawValue.trim();
  if (!value) {
    if (enabled) {
      throw new NotificationValidationError("Webhook URL is required when channel is enabled");
    }
    return "";
  }
  if (value.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new NotificationValidationError(
      `Webhook URL must be at most ${MAX_WEBHOOK_URL_LENGTH} characters`,
    );
  }
  if (hasControlOrWhitespace(value)) {
    throw new NotificationValidationError(
      "Webhook URL must not contain whitespace or control characters",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new NotificationValidationError("Invalid webhook URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NotificationValidationError("Webhook URL must use http or https");
  }
  if (!parsed.hostname) {
    throw new NotificationValidationError("Webhook URL must include a host");
  }
  if (parsed.username || parsed.password) {
    throw new NotificationValidationError("Webhook URL must not include embedded credentials");
  }
  const rawHost = parsed.hostname.toLowerCase();
  if (
    rawHost.includes("$") ||
    rawHost.includes("{") ||
    rawHost.includes("}") ||
    rawHost.includes("%7b") ||
    rawHost.includes("%7d")
  ) {
    throw new NotificationValidationError("Webhook URL placeholders are not allowed in the host");
  }
  return hasWebhookURLPlaceholder(value) ? value : parsed.toString();
}

export function renderWebhookURL(template: string, payload: WebhookNotificationPayload): string {
  const title = payload.title.trim() || "Agent";
  const rawBody = payload.inputRequest?.question?.trim() || payload.message?.body || "";
  const body = normalizeSnippet(rawBody, WEBHOOK_URL_BODY_LIMIT, "New message");

  const encodedTitle = encodeURIComponent(title);
  const encodedBody = encodeURIComponent(body);
  PLACEHOLDER_RE.lastIndex = 0;
  const rendered = template.trim().replace(PLACEHOLDER_RE, (_match, g1, g2, g3) => {
    const token = String(g1 ?? g2 ?? g3 ?? "").toLowerCase();
    return token === "title" ? encodedTitle : encodedBody;
  });
  return validateWebhookURL(rendered, true);
}

export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", secret)
    .update(timestamp)
    .update(".")
    .update(body)
    .digest("hex");
  return `sha256=${digest}`;
}

function compactMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const next: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(metadata)) {
    if (k === "thinking" || k === "process") continue;
    next[k] = v;
    count += 1;
  }
  return count > 0 ? next : undefined;
}

export function serializeCompactWebhookPayload(payload: WebhookNotificationPayload): string {
  const compactedReplyTo =
    payload.message?.replyTo != null
      ? {
          ...payload.message.replyTo,
          body: truncateCodePoints(payload.message.replyTo.body, WEBHOOK_REPLY_BODY_LIMIT),
        }
      : payload.message?.replyTo;

  const compacted: WebhookNotificationPayload = {
    ...payload,
    title: truncateCodePoints(payload.title.trim() || "Agent", 120),
    ...(payload.message
      ? {
          message: {
            ...payload.message,
            body: truncateCodePoints(payload.message.body, WEBHOOK_MESSAGE_BODY_LIMIT),
            metadata: compactMetadata(payload.message.metadata),
            ...(compactedReplyTo !== undefined ? { replyTo: compactedReplyTo } : {}),
            ...(payload.message.attachments && payload.message.attachments.length > 0
              ? { attachments: payload.message.attachments }
              : {}),
          },
        }
      : {}),
    ...(payload.inputRequest
      ? {
          inputRequest: {
            ...payload.inputRequest,
            question: truncateCodePoints(payload.inputRequest.question, WEBHOOK_MESSAGE_BODY_LIMIT),
          },
        }
      : {}),
  };

  const json = JSON.stringify(compacted);
  if (Buffer.byteLength(json, "utf8") <= WEBHOOK_PAYLOAD_BYTE_LIMIT) {
    return json;
  }

  const minimal: WebhookNotificationPayload = {
    ...compacted,
    ...(compacted.message
      ? {
          message: {
            ...compacted.message,
            body: truncateCodePoints(compacted.message.body, WEBHOOK_MESSAGE_BODY_LIMIT),
            metadata: undefined,
            replyTo: undefined,
            attachments: undefined,
          },
        }
      : {}),
    ...(compacted.inputRequest
      ? {
          inputRequest: {
            ...compacted.inputRequest,
            question: truncateCodePoints(
              compacted.inputRequest.question,
              WEBHOOK_MESSAGE_BODY_LIMIT,
            ),
            options: [],
          },
        }
      : {}),
  };
  return JSON.stringify(minimal);
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class WebhookNotifierProvider implements NotifierProvider {
  readonly type = "webhook";
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(options: { fetchImpl?: FetchLike; now?: () => number } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  validateConfig(config: Record<string, unknown>, enabled: boolean): Record<string, unknown> {
    if (config.url !== undefined && typeof config.url !== "string") {
      throw new NotificationValidationError("Webhook URL must be a string");
    }
    if (config.secret !== undefined && typeof config.secret !== "string") {
      throw new NotificationValidationError("Webhook secret must be a string");
    }
    const rawUrl = config.url ?? "";
    const rawSecret = (config.secret ?? "").trim();
    if (rawSecret.length > MAX_WEBHOOK_SECRET_LENGTH) {
      throw new NotificationValidationError(
        `Webhook secret must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters`,
      );
    }
    const url = validateWebhookURL(rawUrl, enabled);
    return { url, secret: rawSecret };
  }

  async deliver(ctx: NotifierDeliveryContext): Promise<NotifierDeliveryResult> {
    const rawUrl = typeof ctx.channel.config.url === "string" ? ctx.channel.config.url : "";
    const secret = typeof ctx.channel.config.secret === "string" ? ctx.channel.config.secret : "";
    const targetUrl = renderWebhookURL(rawUrl, ctx.payload);
    const body = serializeCompactWebhookPayload(ctx.payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const signature = signWebhookPayload(secret, timestamp, body);

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(ctx.signal.reason);
    if (ctx.signal.aborted) {
      controller.abort(ctx.signal.reason);
    } else {
      ctx.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timeoutMs = Math.max(100, ctx.timeoutMs || DEFAULT_WEBHOOK_TIMEOUT_MS);
    const timer = setTimeout(() => {
      controller.abort(new Error(`Webhook delivery timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    try {
      const resp = await this.fetchImpl(targetUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "X-AgentX-Event": ctx.payload.event,
          "X-AgentX-Delivery": ctx.payload.delivery,
          "X-AgentX-Timestamp": timestamp,
          "X-AgentX-Signature": signature,
        },
        body,
        signal: controller.signal,
      });
      await resp.body?.cancel().catch(() => {});
      if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400)) {
        const statusCode = resp.status >= 300 && resp.status < 400 ? resp.status : 302;
        throw new WebhookDeliveryError(
          `Webhook delivery rejected redirect status ${statusCode}`,
          statusCode,
        );
      }
      if (resp.status < 200 || resp.status >= 300) {
        throw new WebhookDeliveryError(
          `Webhook delivery failed with status ${resp.status}`,
          resp.status,
        );
      }
      return { statusCode: resp.status };
    } catch (err) {
      if (err instanceof WebhookDeliveryError) throw err;
      const reason =
        controller.signal.aborted && controller.signal.reason instanceof Error
          ? controller.signal.reason.message
          : err instanceof Error
            ? err.message
            : String(err);
      throw new WebhookDeliveryError(
        sanitizeDeliveryErrorMessage(`Webhook delivery failed: ${reason}`),
        null,
      );
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onParentAbort);
    }
  }
}
