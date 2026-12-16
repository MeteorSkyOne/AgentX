import type { ChatServiceContract, Logger, PluginContext } from "@agentx/plugin-sdk";
import type { ConversationType, Message, ProcessItem, RuntimeUsage } from "@agentx/protocol";
import { buildRunMetricRecord, extractRuntimeUsage, normalizeProvider } from "./calculator.ts";
import type { MetricsStore } from "./store.ts";
import { TurnTimer } from "./timer.ts";

const TRACKER_STALE_MS = 6 * 60 * 60 * 1000;
const TRACKER_SWEEP_THRESHOLD = 512;
const TRACKER_MAX_ENTRIES = 2048;

interface ActiveRunTracker {
  runId: string;
  orgId: string;
  projectId: string;
  channelId: string;
  threadId: string;
  conversationType: ConversationType;
  conversationId: string;
  agentId: string;
  agentName: string;
  provider: string;
  agentModel: string;
  startedAt: number;
  timer: TurnTimer;
  lastEventAt: number;
  missedStart: boolean;
  persistedAtReply: boolean;
  messageId: string;
  responseMessageId: string;
  usage?: RuntimeUsage;
}

interface ResolvedEventScope {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
}

export class MetricsCollector {
  private readonly chat: ChatServiceContract;
  private readonly store: MetricsStore;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly activeTrackers = new Map<string, ActiveRunTracker>();
  private stopped = false;

  constructor(params: {
    chat: ChatServiceContract;
    store: MetricsStore;
    logger: Logger;
    now?: () => number;
  }) {
    this.chat = params.chat;
    this.store = params.store;
    this.logger = params.logger;
    this.now = params.now ?? Date.now;
  }

  attach(ctx: PluginContext): () => void {
    this.stopped = false;
    ctx.events.on("run.started", (payload) => {
      this.onRunStarted(payload);
    });
    ctx.events.on("run.delta", (payload) => {
      this.onRunDelta(payload);
    });
    ctx.events.on("run.progress", (payload) => {
      this.onRunProgress(payload);
    });
    ctx.events.on("run.input_request", (payload) => {
      this.onRunInputRequest(payload);
    });
    ctx.events.on("run.input_resolved", (payload) => {
      this.onRunInputResolved(payload);
    });
    ctx.events.on("message.created", (payload) => {
      this.onMessageCreated(payload);
    });
    ctx.events.on("run.completed", (payload) => {
      this.onRunTerminal("completed", payload);
    });
    ctx.events.on("run.failed", (payload) => {
      this.onRunTerminal("failed", payload);
    });
    ctx.events.on("run.canceled", (payload) => {
      this.onRunTerminal("canceled", payload);
    });

    return () => {
      this.stopped = true;
      this.activeTrackers.clear();
    };
  }

  private onRunStarted(payload: unknown): void {
    if (this.stopped) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    const agentId = readString(rec, "agentId");
    const scope = extractScope(rec);
    if (!runId || !agentId || !scope) return;

    const tracker = this.createTracker({
      runId,
      agentId,
      scope,
      startedAt: this.now(),
      missedStart: false,
    });
    this.activeTrackers.set(runId, tracker);
    this.sweepIfNeeded();
  }

  private onRunDelta(payload: unknown): void {
    if (this.stopped) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    if (!runId) return;
    const tracker = this.activeTrackers.get(runId);
    if (!tracker) return;

    const ts = this.now();
    const text = readString(rec, "text");
    const thinking = readString(rec, "thinking");
    const clearText = rec?.clearText === true;
    const process = Array.isArray(rec?.process) ? (rec.process as ProcessItem[]) : [];

    if (text.length > 0 || thinking.length > 0 || process.length > 0) {
      tracker.lastEventAt = Math.max(tracker.lastEventAt, ts);
    }
    tracker.timer.observeDelta({ text, thinking, process, clearText }, ts);
  }

  private onRunProgress(payload: unknown): void {
    if (this.stopped) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    if (!runId) return;
    const tracker = this.activeTrackers.get(runId);
    if (!tracker) return;
    if (rec?.plan !== undefined && rec.plan !== null) {
      const ts = this.now();
      tracker.lastEventAt = Math.max(tracker.lastEventAt, ts);
      tracker.timer.observePlanAt(ts);
    }
  }

  private onRunInputRequest(payload: unknown): void {
    if (this.stopped) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    if (!runId) return;
    const tracker = this.activeTrackers.get(runId);
    if (!tracker) return;
    const ts = this.now();
    tracker.lastEventAt = Math.max(tracker.lastEventAt, ts);
    tracker.timer.inputWaitStartedAt(ts, readString(rec, "questionId"));
  }

  private onRunInputResolved(payload: unknown): void {
    if (this.stopped) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    if (!runId) return;
    const tracker = this.activeTrackers.get(runId);
    if (!tracker) return;
    const ts = this.now();
    tracker.lastEventAt = Math.max(tracker.lastEventAt, ts);
    tracker.timer.inputWaitCompletedAt(ts, readString(rec, "questionId"));
  }

  private onMessageCreated(payload: unknown): void {
    if (this.stopped || this.store.isClosed) return;
    const rec = asRecord(payload);
    const message = rec?.message as Message | undefined;
    if (message?.senderType !== "agent") return;
    const meta = asRecord(message.metadata);
    const runId = readString(meta, "runId");
    if (!runId) return;

    const currentNow = this.now();
    let tracker = this.activeTrackers.get(runId);
    if (!tracker) {
      tracker = this.createTracker({
        runId,
        agentId: message.senderId,
        scope: {
          orgId: message.orgId,
          conversationType: message.conversationType,
          conversationId: message.conversationId,
        },
        startedAt: message.createdAt || currentNow,
        missedStart: true,
      });
      this.activeTrackers.set(runId, tracker);
      this.sweepIfNeeded();
    }

    tracker.responseMessageId = message.id;
    tracker.messageId = message.replyToId ?? "";
    const usage = extractRuntimeUsage(meta?.usage);
    if (usage) {
      tracker.usage = usage;
    }

    // Persist immediately once the agent reply lands so hot reloads between
    // message.created and run.completed never lose usage, cost, or timing,
    // and slow post-reply listeners never inflate model generation duration.
    const completedAt = resolveReplyCompletedAt(tracker, message.createdAt, currentNow);
    const hasPlan = meta?.plan !== undefined && meta.plan !== null;
    const observedGenerationMs = tracker.missedStart
      ? undefined
      : tracker.timer.observeCompleted(message.body, hasPlan, completedAt);

    const record = buildRunMetricRecord({
      runId: tracker.runId,
      orgId: tracker.orgId,
      projectId: tracker.projectId,
      channelId: tracker.channelId,
      threadId: tracker.threadId,
      conversationType: tracker.conversationType,
      conversationId: tracker.conversationId,
      messageId: tracker.messageId,
      responseMessageId: tracker.responseMessageId,
      agentId: tracker.agentId,
      agentName: tracker.agentName,
      provider: tracker.provider,
      agentModel: tracker.agentModel,
      status: readString(meta, "error") ? "failed" : "completed",
      startedAt: tracker.startedAt,
      firstTokenAt: tracker.timer.firstTokenAt,
      completedAt,
      createdAt: completedAt,
      observedGenerationMs,
      usage: tracker.usage,
      missedStart: tracker.missedStart,
    });

    if (this.persistRecord(record)) {
      tracker.persistedAtReply = true;
    }
  }

  private onRunTerminal(status: "completed" | "failed" | "canceled", payload: unknown): void {
    if (this.stopped || this.store.isClosed) return;
    const rec = asRecord(payload);
    const runId = readString(rec, "runId");
    if (!runId) return;

    let tracker = this.activeTrackers.get(runId);
    this.activeTrackers.delete(runId);

    if (status === "completed") {
      const responseMessageId = readString(rec, "messageId");
      if (tracker?.persistedAtReply) {
        return;
      }
      if (!tracker) {
        const existing = this.store.getByRunId(runId);
        if (existing) {
          if (responseMessageId && !existing.responseMessageId) {
            this.persistRecord({ ...existing, responseMessageId });
          }
          return;
        }
      }
    }

    const completedAt = this.now();
    if (!tracker) {
      const agentId = readString(rec, "agentId");
      const scope = extractScope(rec);
      if (!agentId || !scope) return;
      tracker = this.createTracker({
        runId,
        agentId,
        scope,
        startedAt: completedAt,
        missedStart: true,
      });
    }

    if (status === "completed") {
      const messageId = readString(rec, "messageId");
      if (messageId && !tracker.responseMessageId) {
        tracker.responseMessageId = messageId;
      }
    }

    const observedGenerationMs = tracker.missedStart
      ? undefined
      : tracker.timer.finishAt(completedAt);

    const record = buildRunMetricRecord({
      runId: tracker.runId,
      orgId: tracker.orgId,
      projectId: tracker.projectId,
      channelId: tracker.channelId,
      threadId: tracker.threadId,
      conversationType: tracker.conversationType,
      conversationId: tracker.conversationId,
      messageId: tracker.messageId,
      responseMessageId: tracker.responseMessageId,
      agentId: tracker.agentId,
      agentName: tracker.agentName,
      provider: tracker.provider,
      agentModel: tracker.agentModel,
      status,
      startedAt: tracker.startedAt,
      firstTokenAt: tracker.timer.firstTokenAt,
      completedAt,
      createdAt: completedAt,
      observedGenerationMs,
      usage: tracker.usage,
      missedStart: tracker.missedStart,
    });

    this.persistRecord(record);
  }

  private persistRecord(record: ReturnType<typeof buildRunMetricRecord>): boolean {
    try {
      this.store.recordRun(record);
      return true;
    } catch (err) {
      this.logger.warn("Failed to persist agent run metric", {
        runId: record.runId,
        agentId: record.agentId,
        status: record.status,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private createTracker(params: {
    runId: string;
    agentId: string;
    scope: ResolvedEventScope;
    startedAt: number;
    missedStart: boolean;
  }): ActiveRunTracker {
    const { runId, agentId, scope, startedAt, missedStart } = params;
    let projectId = "";
    let channelId = "";
    let threadId = "";

    if (scope.conversationType === "thread") {
      threadId = scope.conversationId;
      const thread = this.chat.getThread(scope.conversationId);
      if (thread) {
        projectId = thread.projectId;
        channelId = thread.channelId;
      }
    } else {
      channelId = scope.conversationId;
      const channel = this.chat.getChannel(scope.conversationId);
      if (channel) {
        projectId = channel.projectId;
      }
    }

    const agent = this.chat.getAgent?.(agentId) ?? null;
    return {
      runId,
      orgId: scope.orgId,
      projectId,
      channelId,
      threadId,
      conversationType: scope.conversationType,
      conversationId: scope.conversationId,
      agentId,
      agentName: agent?.name ?? agentId,
      provider: normalizeProvider(agent?.kind ?? ""),
      agentModel: agent?.model ?? "",
      startedAt,
      timer: new TurnTimer(startedAt),
      lastEventAt: startedAt,
      missedStart,
      persistedAtReply: false,
      messageId: "",
      responseMessageId: "",
    };
  }

  private sweepIfNeeded(): void {
    if (this.activeTrackers.size < TRACKER_SWEEP_THRESHOLD) return;
    const cutoff = this.now() - TRACKER_STALE_MS;
    for (const [id, tracker] of this.activeTrackers.entries()) {
      if (tracker.startedAt < cutoff) {
        this.activeTrackers.delete(id);
      }
    }
    while (this.activeTrackers.size > TRACKER_MAX_ENTRIES) {
      const oldest = this.activeTrackers.keys().next().value;
      if (oldest === undefined) break;
      this.activeTrackers.delete(oldest);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(rec: Record<string, unknown> | null, key: string): string {
  if (!rec) return "";
  const val = rec[key];
  return typeof val === "string" ? val : "";
}

function resolveReplyCompletedAt(
  tracker: ActiveRunTracker,
  messageCreatedAt: number,
  currentNow: number,
): number {
  if (
    Number.isFinite(messageCreatedAt) &&
    messageCreatedAt >= tracker.lastEventAt &&
    messageCreatedAt <= currentNow
  ) {
    return messageCreatedAt;
  }
  return currentNow;
}

function extractScope(rec: Record<string, unknown> | null): ResolvedEventScope | null {
  if (!rec) return null;
  const orgId = readString(rec, "orgId");
  const convType = readString(rec, "conversationType");
  const conversationId = readString(rec, "conversationId");
  if (!orgId || !conversationId) return null;
  if (convType !== "channel" && convType !== "thread") return null;
  return { orgId, conversationType: convType, conversationId };
}
