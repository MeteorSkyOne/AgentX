import type { PluginEngine } from "@agentx/core";
import { type ConversationType, IdPrefix, type Message, newId } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import type { ActiveRun } from "./orchestrator-helpers.ts";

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
 * scope validation, and ordered `queue.added` / `queue.removed` event emission.
 */
export class PromptQueueManager {
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly byId = new Map<string, QueuedPrompt>();
  private readonly engine: PluginEngine;

  constructor(engine: PluginEngine) {
    this.engine = engine;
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
    };
    const list = this.queues.get(key) ?? [];
    list.push(item);
    this.queues.set(key, list);
    this.byId.set(item.queueId, item);

    void this.engine.events.emit("queue.added", {
      orgId: message.orgId,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      queueId: item.queueId,
      messageId: message.id,
      agentId: member.agent.id,
      body: message.body,
      canSteer,
      createdAt: item.createdAt,
    });
    return item;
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

  /**
   * Synchronously claims an item for steering so concurrent steer/delete/dequeue operations
   * cannot race with the in-flight runtime steer RPC.
   */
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

  /**
   * Clears queued items for `key` (e.g. after active run failed), preserving any item currently
   * mid-`steer()` so its in-flight RPC can settle cleanly.
   */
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

  /** Clears every queued prompt across all conversations (used on quiesce/shutdown). */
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

export function isQueuedPromptSteerable(
  item: QueuedPrompt,
  activeRun: ActiveRun | undefined,
  shuttingDown: boolean,
): boolean {
  if (shuttingDown || item.steering || item.message.attachments.length > 0) return false;
  const session = activeRun?.session;
  if (
    !activeRun ||
    !session?.steer ||
    activeRun.abortController.signal.aborted ||
    activeRun.terminalEmitted ||
    !session.isAlive()
  ) {
    return false;
  }
  return session.canSteer ? session.canSteer() : true;
}

export async function performSteerQueuedPrompt(params: {
  engine: PluginEngine;
  queue: PromptQueueManager;
  activeRuns: Map<string, ActiveRun>;
  isShuttingDown: () => boolean;
  onSettled: (key: string) => void;
  conversationType: ConversationType;
  conversationId: string;
  queueId: string;
}): Promise<void> {
  const {
    engine,
    queue,
    activeRuns,
    isShuttingDown,
    onSettled,
    conversationType,
    conversationId,
    queueId,
  } = params;

  if (isShuttingDown()) {
    throw new Error("Orchestrator is shutting down; refusing steer");
  }
  const item = queue.beginSteer(conversationType, conversationId, queueId);
  const key = item.key;

  try {
    if (item.message.attachments.length > 0) {
      throw new QueuedPromptNotSteerableError("Queued prompts with attachments cannot be steered");
    }
    const activeRun = activeRuns.get(key);
    const session = activeRun?.session;
    if (
      !activeRun ||
      !session?.steer ||
      activeRun.abortController.signal.aborted ||
      activeRun.terminalEmitted ||
      !session.isAlive() ||
      (session.canSteer && !session.canSteer())
    ) {
      throw new QueuedPromptNotSteerableError(
        `Active run for agent "${item.member.agent.handle}" is not currently steerable`,
      );
    }

    const targetRunId = activeRun.runId;
    const promptCtx = await engine.hooks.run("prompt.beforeBuild", {
      orgId: item.message.orgId,
      conversationType: item.message.conversationType,
      conversationId: item.message.conversationId,
      agentId: item.member.agent.id,
      prompt: item.message.body,
      systemPrompt: item.member.agent.systemPrompt,
    });

    const currentRun = activeRuns.get(key);
    if (
      isShuttingDown() ||
      !currentRun ||
      currentRun.runId !== targetRunId ||
      currentRun.session !== session ||
      currentRun.abortController.signal.aborted ||
      currentRun.terminalEmitted ||
      !session.isAlive() ||
      (session.canSteer && !session.canSteer())
    ) {
      throw new QueuedPromptNotSteerableError("Active run ended before steer could be delivered");
    }

    await session.steer({ prompt: promptCtx.prompt, attachments: [] });
    queue.completeSteer(item.queueId);
    onSettled(key);
  } catch (err) {
    queue.abortSteer(item.queueId);
    onSettled(key);
    throw err;
  }
}

export async function performDeleteQueuedPrompt(params: {
  engine: PluginEngine;
  chat: ChatService;
  queue: PromptQueueManager;
  activeRuns: Map<string, ActiveRun>;
  isDbClosed: () => boolean;
  conversationType: ConversationType;
  conversationId: string;
  queueId: string;
}): Promise<void> {
  const { engine, chat, queue, activeRuns, isDbClosed, conversationType, conversationId, queueId } =
    params;
  const removed = queue.deleteById(conversationType, conversationId, queueId);
  if (isDbClosed()) return;

  const msgId = removed.message.id;
  const stillQueued = queue.hasMessageReference(msgId);
  let stillActive = false;
  for (const run of activeRuns.values()) {
    if (run.messageId === msgId) {
      stillActive = true;
      break;
    }
  }
  if (!stillQueued && !stillActive && !chat.hasRepliesToMessage(msgId)) {
    chat.deleteMessage(msgId);
    await engine.events.emit("message.deleted", {
      orgId: removed.message.orgId,
      conversationType: removed.message.conversationType,
      conversationId: removed.message.conversationId,
      messageId: msgId,
    });
  }
}
