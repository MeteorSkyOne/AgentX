import type { PluginEngine } from "@agentx/core";
import type {
  AgentRuntimeProvider,
  BackgroundTurnOfferOptions,
  ConversationType,
} from "@agentx/protocol";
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
  isSlotPreparing: (key: string) => boolean;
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
  /** Tracks unadopted pending offers per key (at most one); cleared as soon as adoption succeeds. */
  private readonly pendingOffers = new Map<string, PendingBackgroundEntry>();
  /** Tracks all active background lifecycles (pending + adopted) for cancel/shutdown isolation. */
  private readonly allEntries = new Set<PendingBackgroundEntry>();
  private readonly slotWaiters = new Map<string, () => void>();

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
    for (const entry of this.allEntries) {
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
    for (const entry of this.allEntries) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error("Orchestrator shutting down"));
      }
    }
  }

  tryOffer(
    deps: BackgroundOfferDeps,
    sessionKey: string,
    runtimeKind: string,
    options?: BackgroundTurnOfferOptions,
  ): boolean {
    if (deps.isShuttingDown() || deps.isDbClosed()) return false;
    const parsed = parseRunKey(sessionKey);
    if (!parsed) return false;
    // Reject duplicate offers while an unadopted claim is already pending for this key.
    if (this.pendingOffers.has(sessionKey)) return false;
    // Never wait behind a foreground/team run that has not yet acquired the runtime's process lock
    // unless the runtime already detached a completed turn (holding no process lock).
    if (!options?.detached && deps.isSlotPreparing(sessionKey)) return false;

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
    const entry: PendingBackgroundEntry = { ...parsed, controller };
    this.pendingOffers.set(sessionKey, entry);
    this.allEntries.add(entry);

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
      entry,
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
        if (this.pendingOffers.get(sessionKey) === entry) {
          this.pendingOffers.delete(sessionKey);
        }
        this.allEntries.delete(entry);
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
    entry: PendingBackgroundEntry,
    claimedImmediately: boolean,
  ): Promise<void> {
    const signal = entry.controller.signal;
    let ownsSlot = claimedImmediately;
    let adopted = false;
    if (!ownsSlot) {
      ownsSlot = await this.waitForSlot(key, signal, deps.reserveTimeoutMs);
    }

    try {
      if (!ownsSlot || deps.isShuttingDown() || deps.isDbClosed() || signal.aborted) return;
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
        onAdopting: () => {
          if (this.pendingOffers.get(key) === entry) {
            this.pendingOffers.delete(key);
          }
        },
        onAdopted: () => {
          adopted = true;
          if (this.pendingOffers.get(key) === entry) {
            this.pendingOffers.delete(key);
          }
        },
      });
    } finally {
      if (this.pendingOffers.get(key) === entry) {
        this.pendingOffers.delete(key);
      }
      try {
        if (!adopted) {
          // Notify the runtime safely (guarded against sync throw, rejection, and hangs).
          await runBoundedAbandon(deps.runtimes.get(runtimeKind), key, 1_000);
        }
      } finally {
        if (ownsSlot) {
          this.releaseReservedSlot(key);
          deps.onReleaseSlot(key);
        }
      }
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

async function runBoundedAbandon(
  provider: AgentRuntimeProvider | undefined,
  sessionKey: string,
  timeoutMs: number,
): Promise<void> {
  if (!provider?.abandonBackgroundTurn) return;
  let result: void | Promise<void>;
  try {
    result = provider.abandonBackgroundTurn(sessionKey);
  } catch {
    return;
  }
  if (!result || typeof (result as Promise<void>).then !== "function") return;
  const safePromise = result.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      safePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(10, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
