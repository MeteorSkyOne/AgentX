import type { PluginEngine } from "@agentx/core";
import { type ConversationType, IdPrefix, type Message, newId } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";

export class QueuedPromptNotFoundError extends Error {
  constructor(queueId: string) {
    super(`Queued prompt "${queueId}" not found`);
    this.name = "QueuedPromptNotFoundError";
  }
}

export class QueuedPromptNotSteerableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "QueuedPromptNotSteerableError";
  }
}

export interface QueuedPrompt {
  queueId: string;
  key: string;
  message: Message;
  member: ResolvedConversationMember;
  createdAt: number;
  steering: boolean;
  canSteerNotified: boolean;
}

export interface QueuedPromptView {
  queueId: string;
  messageId: string;
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
  body: string;
  canSteer: boolean;
  createdAt: number;
}

export type QueueRemoveStatus = "dispatched" | "steered" | "canceled";

const MAX_DELIVERED_MESSAGE_IDS = 10_000;

/**
 * Manages per-(conversation, agent) FIFO prompt queues with in-flight steer locking,
 * scope validation, delivered-message retention, and ordered `queue.added`/`queue.removed` events.
 */
export class PromptQueueManager {
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly byId = new Map<string, QueuedPrompt>();
  private readonly deliveredMessageIds = new Set<string>();
  private readonly engine: PluginEngine;

  constructor(engine: PluginEngine) {
    this.engine = engine;
  }

  recordDeliveredMessage(messageId: string): void {
    if (!messageId) return;
    if (this.deliveredMessageIds.has(messageId)) return;
    this.deliveredMessageIds.add(messageId);
    if (this.deliveredMessageIds.size > MAX_DELIVERED_MESSAGE_IDS) {
      const oldest = this.deliveredMessageIds.values().next().value;
      if (oldest !== undefined) this.deliveredMessageIds.delete(oldest);
    }
  }

  isMessageDelivered(messageId: string): boolean {
    return this.deliveredMessageIds.has(messageId);
  }

  enqueue(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    canSteer: boolean,
  ): QueuedPrompt {
    const item: QueuedPrompt = {
      queueId: newId(IdPrefix.queue),
      key,
      message,
      member,
      createdAt: Date.now(),
      steering: false,
      canSteerNotified: canSteer,
    };
    const list = this.queues.get(key) ?? [];
    list.push(item);
    this.queues.set(key, list);
    this.byId.set(item.queueId, item);
    this.emitAdded(item, canSteer);
    return item;
  }

  /**
   * Re-emits idempotent `queue.added` updates for queued items on `key` whose `canSteer`
   * flipped from `false` to `true` once the runtime session became ready.
   */
  notifySteerReady(key: string, computeCanSteer: (item: QueuedPrompt) => boolean): void {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return;
    for (const item of list) {
      if (item.canSteerNotified) continue;
      if (computeCanSteer(item)) {
        item.canSteerNotified = true;
        this.emitAdded(item, true);
      }
    }
  }

  list(
    conversationType: ConversationType,
    conversationId: string,
    computeCanSteer: (item: QueuedPrompt) => boolean,
  ): QueuedPromptView[] {
    const out: QueuedPromptView[] = [];
    for (const items of this.queues.values()) {
      for (const item of items) {
        if (
          item.message.conversationType !== conversationType ||
          item.message.conversationId !== conversationId
        ) {
          continue;
        }
        out.push({
          queueId: item.queueId,
          messageId: item.message.id,
          agentId: item.member.agent.id,
          conversationType: item.message.conversationType,
          conversationId: item.message.conversationId,
          body: item.message.body,
          canSteer: computeCanSteer(item),
          createdAt: item.createdAt,
        });
      }
    }
    return out;
  }

  hasItems(key: string): boolean {
    const list = this.queues.get(key);
    return Boolean(list && list.length > 0);
  }

  /**
   * Pops the next non-steering head prompt for `key`. If the head item is currently
   * mid-`steer()`, returns `undefined` so later items never jump ahead of it.
   */
  dequeueNext(key: string): QueuedPrompt | undefined {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return undefined;
    const head = list[0];
    if (!head || head.steering) return undefined;
    list.shift();
    if (list.length === 0) this.queues.delete(key);
    this.byId.delete(head.queueId);
    this.emitRemoved(head, "dispatched");
    return head;
  }

  beginSteer(
    conversationType: ConversationType,
    conversationId: string,
    queueId: string,
  ): QueuedPrompt {
    const item = this.byId.get(queueId.trim());
    if (
      !item ||
      item.message.conversationType !== conversationType ||
      item.message.conversationId !== conversationId
    ) {
      throw new QueuedPromptNotFoundError(queueId);
    }
    if (item.steering) {
      throw new QueuedPromptNotSteerableError(
        `Queued prompt "${queueId}" is already being steered`,
      );
    }
    item.steering = true;
    return item;
  }

  abortSteer(queueId: string): void {
    const item = this.byId.get(queueId);
    if (item) item.steering = false;
  }

  completeSteer(queueId: string): boolean {
    return this.removeById(queueId, "steered") !== undefined;
  }

  removeUncertainSteer(queueId: string): boolean {
    return this.removeById(queueId, "canceled") !== undefined;
  }

  deleteById(
    conversationType: ConversationType,
    conversationId: string,
    queueId: string,
  ): QueuedPrompt {
    const item = this.byId.get(queueId.trim());
    if (
      !item ||
      item.message.conversationType !== conversationType ||
      item.message.conversationId !== conversationId
    ) {
      throw new QueuedPromptNotFoundError(queueId);
    }
    if (item.steering) {
      throw new QueuedPromptNotSteerableError(
        `Queued prompt "${queueId}" cannot be deleted while steering`,
      );
    }
    const removed = this.removeById(item.queueId, "canceled");
    if (!removed) throw new QueuedPromptNotFoundError(queueId);
    return removed;
  }

  clearKey(key: string, status: QueueRemoveStatus): number {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return 0;
    const kept: QueuedPrompt[] = [];
    const removed: QueuedPrompt[] = [];
    for (const item of list) {
      if (item.steering) {
        kept.push(item);
      } else {
        this.byId.delete(item.queueId);
        removed.push(item);
      }
    }
    if (kept.length === 0) {
      this.queues.delete(key);
    } else {
      this.queues.set(key, kept);
    }
    for (const item of removed) {
      this.emitRemoved(item, status);
    }
    return removed.length;
  }

  clearAll(status: QueueRemoveStatus): number {
    const removed: QueuedPrompt[] = [];
    for (const [key, list] of Array.from(this.queues.entries())) {
      this.queues.delete(key);
      for (const item of list) {
        this.byId.delete(item.queueId);
        removed.push(item);
      }
    }
    for (const item of removed) {
      this.emitRemoved(item, status);
    }
    return removed.length;
  }

  hasMessageReference(messageId: string): boolean {
    for (const item of this.byId.values()) {
      if (item.message.id === messageId) return true;
    }
    return false;
  }

  private removeById(queueId: string, status: QueueRemoveStatus): QueuedPrompt | undefined {
    const item = this.byId.get(queueId);
    if (!item) return undefined;
    this.byId.delete(queueId);
    const list = this.queues.get(item.key);
    if (list) {
      const idx = list.findIndex((c) => c.queueId === queueId);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this.queues.delete(item.key);
    }
    this.emitRemoved(item, status);
    return item;
  }

  private emitAdded(item: QueuedPrompt, canSteer: boolean): void {
    void this.engine.events.emit("queue.added", {
      orgId: item.message.orgId,
      conversationType: item.message.conversationType,
      conversationId: item.message.conversationId,
      queueId: item.queueId,
      messageId: item.message.id,
      agentId: item.member.agent.id,
      body: item.message.body,
      canSteer,
      createdAt: item.createdAt,
    });
  }

  private emitRemoved(item: QueuedPrompt, status: QueueRemoveStatus): void {
    void this.engine.events.emit("queue.removed", {
      orgId: item.message.orgId,
      conversationType: item.message.conversationType,
      conversationId: item.message.conversationId,
      queueId: item.queueId,
      status,
    });
  }
}
