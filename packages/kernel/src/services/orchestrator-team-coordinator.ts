import type { PluginEngine } from "@agentx/core";
import type { ConversationType, Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { isAgentEnabled, runKey, type SendMessageInput } from "./orchestrator-helpers.ts";
import type { TurnExecutionOptions } from "./orchestrator-runner.ts";
import {
  runTeamCollaborationSession,
  type TeamStepRequest,
  type TeamTurnResult,
} from "./orchestrator-team.ts";
import {
  formatDiscussMessageBody,
  normalizeTeamBudget,
  resolveDiscussTargets,
} from "./orchestrator-team-protocol.ts";

/**
 * Coordinates per-conversation serialized Team sessions and synchronous per-agent run-slot
 * reservation so Team steps never overwrite active normal runs or collide with in-flight steers.
 */
export class TeamCoordinator {
  private readonly convChains = new Map<string, Promise<void>>();
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly reservedSlots = new Set<string>();
  private readonly slotWaiters = new Map<string, Array<() => void>>();

  isSlotReserved(key: string): boolean {
    return this.reservedSlots.has(key);
  }

  releaseReservedSlot(key: string): void {
    this.reservedSlots.delete(key);
  }

  /**
   * Synchronously reserves `key` for the first waiting Team step and wakes it.
   * Returns true if a waiter claimed the slot (caller must NOT dispatch queued normal runs).
   */
  tryWakeNextWaiter(key: string): boolean {
    if (this.reservedSlots.has(key)) return true;
    const list = this.slotWaiters.get(key);
    if (!list || list.length === 0) return false;
    const next = list.shift();
    if (list.length === 0) this.slotWaiters.delete(key);
    if (!next) return false;
    this.reservedSlots.add(key);
    next();
    return true;
  }

  /**
   * Acquires exclusive reservation of `key` in `reservedSlots`.
   * When this returns `true`, the caller OWNS the reservation in `reservedSlots` and MUST call
   * `releaseReservedSlot(key)` in a `finally` block (even if `signal` aborts right after wake).
   */
  async acquireSlot(key: string, isBusy: () => boolean, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (!isBusy() && !this.reservedSlots.has(key)) {
      this.reservedSlots.add(key);
      return true;
    }

    let claimed = false;
    await new Promise<void>((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        claimed = true;
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const list = this.slotWaiters.get(key);
        if (list) {
          const idx = list.indexOf(wake);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.slotWaiters.delete(key);
        }
        resolve();
      };
      const list = this.slotWaiters.get(key) ?? [];
      list.push(wake);
      this.slotWaiters.set(key, list);
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    return claimed;
  }

  enqueueConversationTeam(
    conversationType: ConversationType,
    conversationId: string,
    shutdownSignal: AbortSignal,
    run: (teamSignal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const convKey = `${conversationType}:${conversationId}`;
    const controller = new AbortController();
    const onShutdown = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("Orchestrator shutting down"));
      }
    };
    if (shutdownSignal.aborted) {
      onShutdown();
    } else {
      shutdownSignal.addEventListener("abort", onShutdown, { once: true });
    }

    let set = this.activeControllers.get(convKey);
    if (!set) {
      set = new Set<AbortController>();
      this.activeControllers.set(convKey, set);
    }
    set.add(controller);

    const prev = this.convChains.get(convKey) ?? Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(async () => {
        if (controller.signal.aborted) return;
        await run(controller.signal);
      })
      .finally(() => {
        shutdownSignal.removeEventListener("abort", onShutdown);
        const currentSet = this.activeControllers.get(convKey);
        if (currentSet) {
          currentSet.delete(controller);
          if (currentSet.size === 0) this.activeControllers.delete(convKey);
        }
        if (this.convChains.get(convKey) === task) {
          this.convChains.delete(convKey);
        }
      });

    this.convChains.set(convKey, task);
    return task;
  }

  abortConversation(conversationType: ConversationType, conversationId: string): void {
    const convKey = `${conversationType}:${conversationId}`;
    const set = this.activeControllers.get(convKey);
    if (!set) return;
    for (const ctrl of set) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error("Team canceled by user"));
      }
    }
  }

  abortAll(): void {
    for (const set of this.activeControllers.values()) {
      for (const ctrl of set) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(new Error("Orchestrator shutting down"));
        }
      }
    }
  }
}

export async function launchDiscussTeam(deps: {
  engine: PluginEngine;
  chat: ChatService;
  teamCoordinator: TeamCoordinator;
  inFlightPromises: Set<Promise<void>>;
  shutdownSignal: AbortSignal;
  isShuttingDown: () => boolean;
  isSlotBusy: (key: string) => boolean;
  onBeforeStart: (key: string, messageId: string) => void;
  onReleaseSlot: (key: string) => void;
  executeRun: (
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options: TurnExecutionOptions,
    signal: AbortSignal,
  ) => Promise<TeamTurnResult>;
  input: SendMessageInput;
  targetHandles: string[];
  prompt: string;
  startsOnNewLine?: boolean;
}): Promise<Message> {
  const {
    engine,
    chat,
    teamCoordinator,
    inFlightPromises,
    shutdownSignal,
    isShuttingDown,
    isSlotBusy,
    onBeforeStart,
    onReleaseSlot,
    executeRun,
    input,
    targetHandles,
    prompt,
    startsOnNewLine,
  } = deps;
  const executeStep = (req: TeamStepRequest) =>
    executeSerializedTeamStep({
      teamCoordinator,
      isBusy: isSlotBusy,
      isShuttingDown,
      onBeforeStart,
      onReleaseSlot,
      executeRun,
      req,
    });

  const members = chat
    .resolveConversationMembers(input.conversationType, input.conversationId)
    .filter((m: ResolvedConversationMember) => isAgentEnabled(m.agent));
  const roster = resolveDiscussTargets(members, targetHandles, prompt);
  const channel = chat.resolveConversationChannel(input.conversationType, input.conversationId);
  const budget = normalizeTeamBudget(channel?.settings);

  const message = chat.createMessage({
    orgId: input.orgId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    senderType: "user",
    senderId: input.senderId,
    body: formatDiscussMessageBody(roster, prompt, startsOnNewLine),
    replyToId: input.replyToId ?? null,
  });
  if (input.beforeMessageEmit) {
    try {
      await input.beforeMessageEmit(message);
    } catch (err) {
      try {
        chat.deleteMessage(message.id);
      } catch {
        // Preserve original error from beforeMessageEmit.
      }
      throw err;
    }
  }
  await engine.events.emit("message.created", {
    orgId: message.orgId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
    message,
  });

  const allowedAgentIds = new Set(roster.map((m) => m.agent.id));
  const resolveFreshParticipant = (agentId: string): ResolvedConversationMember | null => {
    if (!allowedAgentIds.has(agentId)) return null;
    const current = chat.resolveConversationMembers(input.conversationType, input.conversationId);
    return current.find((m) => m.agent.id === agentId && isAgentEnabled(m.agent)) ?? null;
  };

  const teamTask = teamCoordinator
    .enqueueConversationTeam(
      input.conversationType,
      input.conversationId,
      shutdownSignal,
      (teamSignal) =>
        runTeamCollaborationSession(
          { engine, isShuttingDown, resolveMember: resolveFreshParticipant, executeStep },
          { rootMessage: message, roster, budget, signal: teamSignal },
        ),
    )
    .catch((err: unknown) => {
      console.error("Team collaboration session failed", {
        conversationType: input.conversationType,
        conversationId: input.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  const tracked = teamTask.finally(() => {
    inFlightPromises.delete(tracked);
  });
  inFlightPromises.add(tracked);
  return message;
}

export async function executeSerializedTeamStep(deps: {
  teamCoordinator: TeamCoordinator;
  isBusy: (key: string) => boolean;
  isShuttingDown: () => boolean;
  onBeforeStart: (key: string, messageId: string) => void;
  onReleaseSlot: (key: string) => void;
  executeRun: (
    key: string,
    message: Message,
    member: ResolvedConversationMember,
    options: TurnExecutionOptions,
    signal: AbortSignal,
  ) => Promise<TeamTurnResult>;
  req: TeamStepRequest;
}): Promise<TeamTurnResult> {
  const { teamCoordinator, isBusy, isShuttingDown, onBeforeStart, onReleaseSlot, executeRun, req } =
    deps;
  const key = runKey(
    req.rootMessage.conversationType,
    req.rootMessage.conversationId,
    req.member.agent.id,
  );
  const acquired = await teamCoordinator.acquireSlot(key, () => isBusy(key), req.signal);
  if (!acquired) {
    return { status: "canceled", body: "" };
  }

  try {
    if (isShuttingDown() || req.signal.aborted) {
      return { status: "canceled", body: "" };
    }
    if (req.isLeaderActive && !req.isLeaderActive()) {
      return { status: "skipped_leader_removed", body: "" };
    }
    const freshMember = req.resolveMember();
    if (!freshMember) {
      return { status: "skipped_removed", body: "" };
    }
    onBeforeStart(key, req.rootMessage.id);
    return await executeRun(
      key,
      req.rootMessage,
      freshMember,
      {
        promptOverride: req.prompt,
        runtimeContext: req.runtimeContext,
        team: req.team,
        isTeam: true,
        resolveCompletionTeam: req.resolveCompletionTeam,
      },
      req.signal,
    );
  } finally {
    teamCoordinator.releaseReservedSlot(key);
    onReleaseSlot(key);
  }
}
