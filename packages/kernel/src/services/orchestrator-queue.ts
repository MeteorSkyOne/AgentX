import type { PluginEngine } from "@agentx/core";
import { type ConversationType, IdPrefix, type Message, newId } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import type { DispatchedAgentRunResult } from "./orchestrator-helpers.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";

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

export interface RunDispatchExtra {
  options?: TurnExecutionOptions;
  dispatchSignal?: AbortSignal;
  onSettled?: (result: DispatchedAgentRunResult) => void;
  allowSteer?: boolean;
}

export interface QueuedPrompt {
  queueId: string;
  key: string;
  message: Message;
  member: ResolvedConversationMember;
  options?: TurnExecutionOptions;
  dispatchSignal?: AbortSignal;
  onSettled?: (result: DispatchedAgentRunResult) => void;
  allowSteer: boolean;
  createdAt: number;
  steering: boolean;
  canSteerNotifiedRunId: string | null;
  deliveredBySibling: boolean;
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

/**
 * Manages per-(conversation, agent) FIFO prompt queues with in-flight steer locking,
 * scope validation, sibling-scoped delivered-message retention, and ordered `queue.added`/`queue.removed` events.
 */
export class PromptQueueManager {
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly byId = new Map<string, QueuedPrompt>();
  private readonly byMessageId = new Map<string, Set<QueuedPrompt>>();
  private readonly engine: PluginEngine;

  constructor(engine: PluginEngine) {
    this.engine = engine;
  }

  /**
   * Marks every still-queued sibling item referencing `messageId` as delivered so deleting
   * remaining sibling queue items will never erase the already-consumed user message from SQLite.
   * Lifecycle is bound to the queued siblings themselves (zero fixed-size eviction, zero leak).
   */
  recordDeliveredMessage(messageId: string): void {
    if (!messageId) return;
    const siblings = this.byMessageId.get(messageId);
    if (!siblings) return;
    for (const item of siblings) {
      item.deliveredBySibling = true;
    }
  }

  isMessageDelivered(messageId: string): boolean {
    const siblings = this.byMessageId.get(messageId);
    if (!siblings) return false;
    for (const item of siblings) {
      if (item.deliveredBySibling) return true;
    }
    return false;
  }

  enqueue(
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    canSteer: boolean,
    activeRunId?: string,
    extra?: RunDispatchExtra,
  ): QueuedPrompt {
    const item: QueuedPrompt = {
      queueId: newId(IdPrefix.queue),
      key,
      message,
      member,
      options: extra?.options,
      dispatchSignal: extra?.dispatchSignal,
      onSettled: extra?.onSettled,
      allowSteer: extra?.allowSteer ?? true,
      createdAt: Date.now(),
      steering: false,
      canSteerNotifiedRunId: canSteer && activeRunId ? activeRunId : null,
      deliveredBySibling: false,
    };
    const list = this.queues.get(key) ?? [];
    list.push(item);
    this.queues.set(key, list);
    this.byId.set(item.queueId, item);
    let msgSet = this.byMessageId.get(message.id);
    if (!msgSet) {
      msgSet = new Set<QueuedPrompt>();
      this.byMessageId.set(message.id, msgSet);
    }
    msgSet.add(item);
    this.emitAdded(item, canSteer);
    return item;
  }

  /**
   * Re-emits idempotent `queue.added` updates for queued items on `key` whose `canSteer`
   * flipped to `true` for the current `activeRunId` once the runtime session became ready.
   */
  notifySteerReady(
    key: string,
    activeRunId: string,
    computeCanSteer: (item: QueuedPrompt) => boolean,
  ): void {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return;
    for (const item of list) {
      if (item.canSteerNotifiedRunId === activeRunId) continue;
      if (computeCanSteer(item)) {
        item.canSteerNotifiedRunId = activeRunId;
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
   * Pops the next eligible queued prompt for `key`, re-resolving current conversation membership,
   * enabled status, and workspace binding on each candidate. Canceled or no-longer-eligible items
   * are settled immediately without starting any runtime or touching sessions.
   */
  dequeueNextEligible(
    key: string,
    resolveFreshMember: (
      conversationType: ConversationType,
      conversationId: string,
      agentId: string,
    ) => ResolvedConversationMember | undefined,
  ): { item: QueuedPrompt; member: ResolvedConversationMember } | undefined {
    while (true) {
      const next = this.dequeueNext(key);
      if (!next) return undefined;
      if (next.dispatchSignal?.aborted) {
        const reason =
          next.dispatchSignal.reason instanceof Error
            ? next.dispatchSignal.reason.message
            : "Run canceled";
        next.onSettled?.({ agentId: next.member.agent.id, status: "canceled", error: reason });
        continue;
      }
      const freshMember = resolveFreshMember(
        next.message.conversationType,
        next.message.conversationId,
        next.member.agent.id,
      );
      if (!freshMember) {
        next.onSettled?.({
          agentId: next.member.agent.id,
          status: "failed",
          error: `Target agent "${next.member.agent.handle}" is no longer an enabled member of the conversation`,
        });
        continue;
      }
      return { item: next, member: freshMember };
    }
  }

  /**
   * Pops the next head prompt for `key`. If ANY item on `key` is currently mid-`steer()`,
   * returns `undefined` so no prompt starts before an in-flight steer (and any process recycle) settles.
   */
  dequeueNext(key: string): QueuedPrompt | undefined {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return undefined;
    if (list.some((item) => item.steering)) return undefined;
    const head = list[0];
    if (!head) return undefined;
    list.shift();
    if (list.length === 0) this.queues.delete(key);
    this.untrackItem(head);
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
    const removed = this.removeById(queueId, "steered");
    if (!removed) return false;
    removed.onSettled?.({ agentId: removed.member.agent.id, status: "completed" });
    return true;
  }

  removeUncertainSteer(queueId: string): boolean {
    const removed = this.removeById(queueId, "canceled");
    if (!removed) return false;
    removed.onSettled?.({
      agentId: removed.member.agent.id,
      status: "canceled",
      error: "Steer outcome uncertain",
    });
    return true;
  }

  cancelById(queueId: string, reason: string): boolean {
    const item = this.byId.get(queueId);
    if (!item || item.steering) return false;
    const removed = this.removeById(queueId, "canceled");
    if (!removed) return false;
    removed.onSettled?.({
      agentId: removed.member.agent.id,
      status: "canceled",
      error: reason,
    });
    return true;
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
    removed.onSettled?.({
      agentId: removed.member.agent.id,
      status: "canceled",
      error: "Queued prompt deleted",
    });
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
        this.untrackItem(item);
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
      item.onSettled?.({
        agentId: item.member.agent.id,
        status: "canceled",
        error: "Queued prompt canceled",
      });
    }
    return removed.length;
  }

  clearAll(status: QueueRemoveStatus): number {
    const removed: QueuedPrompt[] = [];
    for (const [key, list] of Array.from(this.queues.entries())) {
      this.queues.delete(key);
      for (const item of list) {
        this.untrackItem(item);
        removed.push(item);
      }
    }
    for (const item of removed) {
      this.emitRemoved(item, status);
      item.onSettled?.({
        agentId: item.member.agent.id,
        status: "canceled",
        error: "Queued prompt canceled",
      });
    }
    return removed.length;
  }

  isQueuedFor(key: string, messageId: string): boolean {
    for (const item of this.byMessageId.get(messageId) ?? []) {
      if (item.key === key) return true;
    }
    return false;
  }

  syncMessage(
    id: string,
    updated: Message | undefined,
    canSteer: (item: QueuedPrompt) => boolean,
  ): void {
    for (const item of this.byMessageId.get(id) ?? []) {
      if (!updated) {
        this.cancelById(item.queueId, "Message deleted");
      } else {
        item.message = updated;
        this.emitAdded(item, canSteer(item));
      }
    }
  }

  hasMessageReference(messageId: string): boolean {
    const set = this.byMessageId.get(messageId);
    return Boolean(set && set.size > 0);
  }

  private untrackItem(item: QueuedPrompt): void {
    this.byId.delete(item.queueId);
    const set = this.byMessageId.get(item.message.id);
    if (set) {
      set.delete(item);
      if (set.size === 0) this.byMessageId.delete(item.message.id);
    }
  }

  private removeById(queueId: string, status: QueueRemoveStatus): QueuedPrompt | undefined {
    const item = this.byId.get(queueId);
    if (!item) return undefined;
    this.untrackItem(item);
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
