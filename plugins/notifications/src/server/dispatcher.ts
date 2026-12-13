import type { ChatServiceContract, Disposer, Logger } from "@agentx/plugin-sdk";
import {
  type ConversationType,
  type InputRequestOption,
  type Message,
  newId,
} from "@agentx/protocol";
import {
  isNotificationSuppressed,
  isTeamDiscussionMetadata,
  type NotificationCreatedEventData,
} from "../schema.ts";
import {
  asRecord,
  buildInputRequestWebhookBasePayload,
  buildMessageWebhookBasePayload,
  buildTestWebhookPayload,
  readConversationType,
  readString,
} from "./dispatcher-payloads.ts";
import type { ClaimedDelivery, NotificationsStore } from "./store.ts";
import {
  DEFAULT_WEBHOOK_TIMEOUT_MS,
  normalizeSnippet,
  type StoredNotificationChannel,
  sanitizeDeliveryErrorMessage,
  WebhookDeliveryError,
  type WebhookNotificationPayload,
} from "./webhook.ts";

const INBOX_BODY_LIMIT = 300;
const MAX_SUPPRESSED_TRIGGERS = 4_096;
const DEFAULT_DRAIN_GRACE_MS = 400;

export interface NotificationsDispatcherOptions {
  chat: ChatServiceContract;
  store: NotificationsStore;
  logger: Logger;
  now?: () => number;
  webhookTimeoutMs?: number;
  drainGraceMs?: number;
  emitNotificationCreated?: (event: NotificationCreatedEventData) => void;
}

export class NotificationsDispatcher {
  private readonly chat: ChatServiceContract;
  private readonly store: NotificationsStore;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly webhookTimeoutMs: number;
  private readonly drainGraceMs: number;
  private readonly emitNotificationCreated?: (event: NotificationCreatedEventData) => void;

  private readonly inFlight = new Set<Promise<void>>();
  private readonly pendingDeliveryIds = new Set<string>();
  private readonly suppressedTriggerIds = new Set<string>();
  private shutdownAbort = new AbortController();
  private accepting = false;
  private disposed = false;

  constructor(options: NotificationsDispatcherOptions) {
    this.chat = options.chat;
    this.store = options.store;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.webhookTimeoutMs = options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.drainGraceMs = options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;
    this.emitNotificationCreated = options.emitNotificationCreated;
  }

  arm(): Disposer {
    this.disposed = false;
    this.accepting = true;
    this.shutdownAbort = new AbortController();

    return () => {
      this.accepting = false;
      this.disposed = true;
      if (!this.shutdownAbort.signal.aborted) {
        this.shutdownAbort.abort(new Error("notifications plugin stopped"));
      }
      this.suppressedTriggerIds.clear();
    };
  }

  quiesce(): void {
    this.accepting = false;
  }

  async drain(): Promise<void> {
    this.accepting = false;
    if (this.inFlight.size === 0) return;

    const graceMs = Math.max(0, this.drainGraceMs);
    if (graceMs > 0) {
      await this.waitForInFlight(graceMs);
    }
    if (this.inFlight.size > 0 && !this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("notifications plugin drained"));
      await this.waitForInFlight(500);
    }
    this.markRemainingPendingAborted();
  }

  async waitForDeliveries(timeoutMs = 5_000): Promise<boolean> {
    return this.waitForInFlight(timeoutMs);
  }

  async sendTestChannel(
    channel: StoredNotificationChannel,
    signal?: AbortSignal,
  ): Promise<{ deliveryId: string; statusCode: number }> {
    const provider = this.store.getProvider(channel.type);
    if (!provider) {
      throw new WebhookDeliveryError(`Unsupported notification provider: ${channel.type}`, null);
    }
    // Re-validate config with enabled=true so testing a disabled channel with empty URL fails cleanly
    provider.validateConfig(channel.config, true);

    const now = this.now();
    const deliveryId = newId("dlv");
    const payload = buildTestWebhookPayload(channel.orgId, deliveryId, now);

    const effectiveSignal = signal
      ? AbortSignal.any([this.shutdownAbort.signal, signal])
      : this.shutdownAbort.signal;
    const result = await provider.deliver({
      channel,
      payload,
      signal: effectiveSignal,
      timeoutMs: this.webhookTimeoutMs,
    });
    return { deliveryId, statusCode: result.statusCode };
  }

  onMessageCreated(payload: unknown): void {
    if (this.disposed || this.store.isClosed) return;
    const rec = asRecord(payload);
    const message = rec?.message as Message | undefined;
    if (!message || typeof message.id !== "string" || !message.orgId) return;

    // Record suppressed triggers even while draining so replies arriving after reload stay silent.
    if (message.senderType === "user") {
      if (isNotificationSuppressed(message.metadata)) {
        this.trackSuppressedTrigger(message.orgId, message.id);
      }
      return;
    }

    if (!this.accepting) return;
    if (message.senderType !== "agent") return;
    if (isTeamDiscussionMetadata(message.metadata)) return;
    if (isNotificationSuppressed(message.metadata)) return;
    if (message.replyToId && this.isParentMessageSuppressed(message.orgId, message.replyToId)) {
      return;
    }

    const agentName = this.resolveAgentName(message.senderId, "Agent");
    const projectId = this.resolveProjectId(message.conversationType, message.conversationId);
    const createdAt = message.createdAt || this.now();
    const dedupeKey = `message:${message.id}`;
    const body = normalizeSnippet(message.body, INBOX_BODY_LIMIT, "New message from an agent");
    const runId = readString(asRecord(message.metadata), "runId") || null;

    const recordInput = {
      orgId: message.orgId,
      dedupeKey,
      eventType: "agent.message.created" as const,
      title: agentName,
      body,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      projectId,
      agentId: message.senderId,
      messageId: message.id,
      runId,
      questionId: null,
      createdAt,
    };

    let claimed: ReturnType<NotificationsStore["recordNotificationAndClaimDeliveries"]>;
    try {
      claimed = this.store.recordNotificationAndClaimDeliveries(recordInput);
    } catch (err) {
      this.logger.warn("notifications: failed to record agent message notification", {
        messageId: message.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (!claimed.created) return;
    if (claimed.notificationId) {
      this.emitAdmittedNotification({ id: claimed.notificationId, ...recordInput });
    }
    if (claimed.claimedDeliveries.length === 0) return;

    const basePayload = buildMessageWebhookBasePayload(message, agentName, createdAt);

    for (const item of claimed.claimedDeliveries) {
      this.spawnDelivery(item, { ...basePayload, delivery: item.deliveryId });
    }
  }

  onRunInputRequest(payload: unknown): void {
    if (!this.accepting || this.disposed || this.store.isClosed) return;
    const rec = asRecord(payload);
    const orgId = readString(rec, "orgId");
    const runId = readString(rec, "runId");
    const agentId = readString(rec, "agentId");
    const questionId = readString(rec, "questionId");
    if (!orgId || !runId || !agentId || !questionId) return;

    const conversationType = readConversationType(rec);
    const conversationId = readString(rec, "conversationId") || null;
    const question = typeof rec?.question === "string" ? rec.question : "";
    const options = Array.isArray(rec?.options) ? (rec.options as InputRequestOption[]) : [];
    const agentName = this.resolveAgentName(agentId, "Agent");
    const title = `${agentName} needs input`;
    const projectId =
      conversationType && conversationId
        ? this.resolveProjectId(conversationType, conversationId)
        : null;
    const createdAt = this.now();
    const dedupeKey = `input_request:${questionId}`;
    const body = normalizeSnippet(
      question,
      INBOX_BODY_LIMIT,
      "The agent is waiting for your response",
    );

    const recordInput = {
      orgId,
      dedupeKey,
      eventType: "agent.input.request" as const,
      title,
      body,
      conversationType,
      conversationId,
      projectId,
      agentId,
      messageId: null,
      runId,
      questionId,
      createdAt,
    };

    let claimed: ReturnType<NotificationsStore["recordNotificationAndClaimDeliveries"]>;
    try {
      claimed = this.store.recordNotificationAndClaimDeliveries(recordInput);
    } catch (err) {
      this.logger.warn("notifications: failed to record input_request notification", {
        questionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (!claimed.created) return;
    if (claimed.notificationId) {
      this.emitAdmittedNotification({ id: claimed.notificationId, ...recordInput });
    }
    if (claimed.claimedDeliveries.length === 0) return;

    const basePayload = buildInputRequestWebhookBasePayload({
      orgId,
      title,
      conversationType,
      conversationId,
      runId,
      agentId,
      questionId,
      question,
      options,
      createdAt,
    });

    for (const item of claimed.claimedDeliveries) {
      this.spawnDelivery(item, { ...basePayload, delivery: item.deliveryId });
    }
  }

  private emitAdmittedNotification(event: NotificationCreatedEventData): void {
    if (this.disposed || !this.accepting || !this.emitNotificationCreated) return;
    try {
      this.emitNotificationCreated(event);
    } catch (err) {
      this.logger.warn("notifications: failed to emit admitted notification event", {
        notificationId: event.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private spawnDelivery(claimed: ClaimedDelivery, payload: WebhookNotificationPayload): void {
    const provider = this.store.getProvider(claimed.channel.type);
    if (!provider) {
      this.safeFinishDelivery(
        claimed.deliveryId,
        "failed",
        null,
        `Unsupported provider: ${claimed.channel.type}`,
      );
      return;
    }

    this.pendingDeliveryIds.add(claimed.deliveryId);
    const task = (async () => {
      try {
        const result = await provider.deliver({
          channel: claimed.channel,
          payload,
          signal: this.shutdownAbort.signal,
          timeoutMs: this.webhookTimeoutMs,
        });
        this.safeFinishDelivery(claimed.deliveryId, "delivered", result.statusCode, "");
      } catch (err) {
        const statusCode = err instanceof WebhookDeliveryError ? err.statusCode : null;
        const message = sanitizeDeliveryErrorMessage(
          err instanceof Error ? err.message : String(err),
        );
        this.logger.warn("notifications: outbound delivery failed", {
          deliveryId: claimed.deliveryId,
          channelId: claimed.channel.id,
          statusCode,
          error: message,
        });
        this.safeFinishDelivery(claimed.deliveryId, "failed", statusCode, message);
      } finally {
        this.pendingDeliveryIds.delete(claimed.deliveryId);
      }
    })();

    this.inFlight.add(task);
    void task.finally(() => {
      this.inFlight.delete(task);
    });
  }

  private safeFinishDelivery(
    deliveryId: string,
    status: "delivered" | "failed",
    httpStatus: number | null,
    error: string,
  ): void {
    if (this.disposed || this.store.isClosed) return;
    try {
      this.store.finishDelivery({ deliveryId, status, httpStatus, error, now: this.now() });
    } catch {
      // ignore closed DB during teardown
    }
  }

  private markRemainingPendingAborted(): void {
    if (this.disposed || this.store.isClosed) return;
    for (const id of Array.from(this.pendingDeliveryIds)) {
      this.safeFinishDelivery(id, "failed", null, "aborted during plugin reload or shutdown");
      this.pendingDeliveryIds.delete(id);
    }
  }

  private async waitForInFlight(timeoutMs: number): Promise<boolean> {
    if (this.inFlight.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        Promise.allSettled(Array.from(this.inFlight)).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      return drained && this.inFlight.size === 0;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private resolveAgentName(agentId: string, fallback: string): string {
    try {
      return this.chat.getAgent?.(agentId)?.name.trim() || fallback;
    } catch {
      return fallback;
    }
  }

  private resolveProjectId(type: ConversationType, id: string): string | null {
    try {
      return this.chat.resolveConversationProject(type, id)?.id ?? null;
    } catch {
      return null;
    }
  }

  private isParentMessageSuppressed(orgId: string, replyToId: string): boolean {
    if (
      this.suppressedTriggerIds.has(replyToId) ||
      this.store.isSuppressedTrigger(orgId, replyToId)
    ) {
      return true;
    }
    try {
      const parent = this.chat.getMessage?.(replyToId);
      if (parent && parent.orgId === orgId && isNotificationSuppressed(parent.metadata)) {
        this.trackSuppressedTrigger(orgId, replyToId);
        return true;
      }
    } catch {
      // ignore lookup errors during teardown
    }
    return false;
  }

  private trackSuppressedTrigger(orgId: string, messageId: string): void {
    if (this.suppressedTriggerIds.size >= MAX_SUPPRESSED_TRIGGERS) {
      const oldest = this.suppressedTriggerIds.values().next().value;
      if (oldest !== undefined) this.suppressedTriggerIds.delete(oldest);
    }
    this.suppressedTriggerIds.add(messageId);
    try {
      this.store.recordSuppressedTrigger(orgId, messageId, this.now());
    } catch {
      // ignore closed DB during teardown
    }
  }
}
