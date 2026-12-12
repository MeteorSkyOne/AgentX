import type { PluginEngine } from "@agentx/core";
import type { ConversationType } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { executeAdoptedBackgroundTurn } from "./orchestrator-background-runner.ts";
import { type ActiveRun, isAgentEnabled, type PendingQuestion } from "./orchestrator-helpers.ts";
import type { RuntimeRegistry } from "./registries.ts";

export interface ParsedRunKey {
  conversationType: ConversationType;
  conversationId: string;
  agentId: string;
}

/**
 * Strictly parses a v2 runtime sessionKey (`channel:<id>:<agentId>` or `thread:<id>:<agentId>`).
 * Rejects empty segments, extra colons, or unknown conversation types.
 */
export function parseRunKey(sessionKey: string): ParsedRunKey | null {
  const parts = sessionKey.split(":");
  if (parts.length !== 3) return null;
  const [rawType, conversationId, agentId] = parts;
  if ((rawType !== "channel" && rawType !== "thread") || !conversationId || !agentId) {
    return null;
  }
  return { conversationType: rawType, conversationId, agentId };
}

interface PendingBackgroundEntry {
  conversationType: ConversationType;
  conversationId: string;
  agentId: string;
  controller: AbortController;
}

export interface BackgroundOfferDeps {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  activeRuns: Map<string, ActiveRun>;
  pendingQuestions: Map<string, PendingQuestion>;
  inFlightPromises: Set<Promise<void>>;
  shutdownSignal: AbortSignal;
  isShuttingDown: () => boolean;
  isDbClosed: () => boolean;
  isSlotBusy: (key: string) => boolean;
  onSteerReady: (key: string, runId: string) => void;
  onReleaseSlot: (key: string) => void;
  reserveTimeoutMs: number;
}

/**
 * Coordinates runtime-initiated background turns: synchronous slot reservation when idle,
 * event-driven wait with bounded timeout when winding down, post-slot member/workspace
 * re-resolution, zero-trace drop on lapsed claims, and cancellation isolation.
 */
export class BackgroundTurnCoordinator {
  private readonly reservedSlots = new Set<string>();
  private readonly activeKeys = new Set<string>();
  private readonly slotWaiters = new Map<string, () => void>();
  private readonly pendingEntries = new Map<string, PendingBackgroundEntry>();

  isSlotReserved(key: string): boolean {
    return this.reservedSlots.has(key);
  }

  releaseReservedSlot(key: string): void {
    this.reservedSlots.delete(key);
  }

  /**
   * Synchronously transfers slot ownership to a waiting background turn (which already holds
   * the runtime's claimed process turn) so it adopts promptly ahead of queued foreground prompts.
   */
  tryWakeNextWaiter(key: string): boolean {
    if (this.reservedSlots.has(key)) return true;
    const wake = this.slotWaiters.get(key);
    if (!wake) return false;
    this.slotWaiters.delete(key);
    this.reservedSlots.add(key);
    wake();
    return true;
  }

  cancelMatching(
    conversationType: ConversationType,
    conversationId: string,
    agentId?: string,
  ): void {
    for (const entry of this.pendingEntries.values()) {
      if (
        entry.conversationType === conversationType &&
        entry.conversationId === conversationId &&
        (!agentId || entry.agentId === agentId)
      ) {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new Error("Canceled by user"));
        }
      }
    }
  }

  abortAll(): void {
    for (const entry of this.pendingEntries.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error("Orchestrator shutting down"));
      }
    }
  }

  tryOffer(deps: BackgroundOfferDeps, sessionKey: string, runtimeKind: string): boolean {
    if (deps.isShuttingDown() || deps.isDbClosed()) return false;
    const parsed = parseRunKey(sessionKey);
    if (!parsed) return false;
    if (this.activeKeys.has(sessionKey)) return false;

    const orgId = deps.chat.resolveConversationOrgId(
      parsed.conversationType,
      parsed.conversationId,
    );
    if (!orgId) return false;

    const initialMember = resolveMatchingMember(
      deps.chat,
      parsed.conversationType,
      parsed.conversationId,
      parsed.agentId,
      runtimeKind,
    );
    if (!initialMember) return false;

    this.activeKeys.add(sessionKey);
    const controller = new AbortController();
    const onShutdown = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("Orchestrator shutting down"));
      }
    };
    if (deps.shutdownSignal.aborted) {
      onShutdown();
    } else {
      deps.shutdownSignal.addEventListener("abort", onShutdown, { once: true });
    }
    this.pendingEntries.set(sessionKey, { ...parsed, controller });

    let claimedImmediately = false;
    if (!deps.isSlotBusy(sessionKey) && !this.reservedSlots.has(sessionKey)) {
      this.reservedSlots.add(sessionKey);
      claimedImmediately = true;
    }

    const task = this.runBackgroundLifecycle(
      deps,
      sessionKey,
      parsed,
      runtimeKind,
      controller.signal,
      claimedImmediately,
    )
      .catch((err: unknown) => {
        console.error("Background turn failed unexpectedly", {
          sessionKey,
          runtimeKind,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        deps.shutdownSignal.removeEventListener("abort", onShutdown);
        this.pendingEntries.delete(sessionKey);
        this.activeKeys.delete(sessionKey);
        deps.inFlightPromises.delete(task);
      });

    deps.inFlightPromises.add(task);
    return true;
  }

  private async runBackgroundLifecycle(
    deps: BackgroundOfferDeps,
    key: string,
    parsed: ParsedRunKey,
    runtimeKind: string,
    signal: AbortSignal,
    claimedImmediately: boolean,
  ): Promise<void> {
    let ownsSlot = claimedImmediately;
    if (!ownsSlot) {
      ownsSlot = await this.waitForSlot(key, signal, deps.reserveTimeoutMs);
    }
    if (!ownsSlot) return;

    try {
      if (deps.isShuttingDown() || deps.isDbClosed() || signal.aborted) return;
      const orgId = deps.chat.resolveConversationOrgId(
        parsed.conversationType,
        parsed.conversationId,
      );
      if (!orgId) return;

      const freshMember = resolveMatchingMember(
        deps.chat,
        parsed.conversationType,
        parsed.conversationId,
        parsed.agentId,
        runtimeKind,
      );
      if (!freshMember) return;

      await executeAdoptedBackgroundTurn({
        deps,
        key,
        scope: {
          orgId,
          conversationType: parsed.conversationType,
          conversationId: parsed.conversationId,
        },
        member: freshMember,
        signal,
      });
    } finally {
      this.releaseReservedSlot(key);
      deps.onReleaseSlot(key);
    }
  }

  private waitForSlot(key: string, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCancel);
        if (this.slotWaiters.get(key) === wake) {
          this.slotWaiters.delete(key);
        }
      };
      const wake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(true);
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      };
      const timer = setTimeout(onCancel, Math.max(10, timeoutMs));
      timer.unref?.();
      this.slotWaiters.set(key, wake);
      signal.addEventListener("abort", onCancel, { once: true });
    });
  }
}

function resolveMatchingMember(
  chat: ChatService,
  conversationType: ConversationType,
  conversationId: string,
  agentId: string,
  runtimeKind: string,
): ResolvedConversationMember | null {
  const members = chat.resolveConversationMembers(conversationType, conversationId);
  const found = members.find(
    (m) => m.agent.id === agentId && isAgentEnabled(m.agent) && m.agent.kind === runtimeKind,
  );
  return found ?? null;
}
