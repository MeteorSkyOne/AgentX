import type { PluginEngine } from "@agentx/core";
import {
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  type BackgroundTaskOutput,
  BackgroundTaskTimeoutError,
  type ConversationType,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import { parseRunKey } from "./orchestrator-background.ts";
import { isAgentEnabled, runKey } from "./orchestrator-helpers.ts";
import type { RuntimeRegistry } from "./registries.ts";

export interface BackgroundTaskDeps {
  engine: PluginEngine;
  chat: ChatService;
  runtimes: RuntimeRegistry;
  isShuttingDown: () => boolean;
  isDbClosed: () => boolean;
}

interface StoredSessionTasks {
  runtimeKind: string;
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  agentId: string;
  tasks: BackgroundTask[];
}

const DEFAULT_TASK_OP_TIMEOUT_MS = 5_000;

function normalizeRunningTasks(
  agentId: string,
  tasks: readonly BackgroundTask[],
): BackgroundTask[] {
  const byId = new Map<string, BackgroundTask>();
  for (const task of tasks) {
    if (task.status !== "running") continue;
    const id = task.id.trim();
    if (!id) continue;
    byId.set(id, {
      id,
      agentId,
      kind: task.kind,
      description: task.description,
      command: task.command,
      toolCallId: task.toolCallId,
      status: "running",
      summary: task.summary,
      hasOutput: Boolean(task.hasOutput),
      startedAt: task.startedAt,
      endedAt: null,
    });
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
    return a.id.localeCompare(b.id);
  });
}

async function runBoundedTaskOp<T>(
  op: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const taskPromise = op(controller.signal);
    // Absorb late rejection if timeout fires first so uncooperative runtimes never cause unhandledRejection.
    taskPromise.catch(() => {});
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          controller.abort(new BackgroundTaskTimeoutError(`${label} timed out`));
          reject(new BackgroundTaskTimeoutError(`${label} timed out`));
        },
        Math.max(10, timeoutMs),
      );
      timer.unref?.();
    });
    const result = await Promise.race([taskPromise, timeoutPromise]);
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Tracks live background tasks (shell commands, monitors, subagents) reported by runtime plugins,
 * publishes scoped `background_tasks.updated` events, and mediates output reads and manual stops.
 */
export class BackgroundTaskCoordinator {
  private readonly tasksBySession = new Map<string, StoredSessionTasks>();

  report(
    deps: BackgroundTaskDeps,
    sessionKey: string,
    runtimeKind: string,
    rawTasks: readonly BackgroundTask[],
  ): void {
    if (deps.isShuttingDown() || deps.isDbClosed()) return;
    const parsed = parseRunKey(sessionKey);
    if (!parsed) return;

    const orgId = deps.chat.resolveConversationOrgId(
      parsed.conversationType,
      parsed.conversationId,
    );
    if (!orgId) {
      this.tasksBySession.delete(sessionKey);
      return;
    }

    const agent = deps.chat.getAgent(parsed.agentId);
    if (!agent || agent.orgId !== orgId || agent.kind !== runtimeKind) {
      return;
    }

    const existing = this.tasksBySession.get(sessionKey);
    const running = normalizeRunningTasks(parsed.agentId, rawTasks);

    if (running.length === 0) {
      if (!existing) return;
      this.tasksBySession.delete(sessionKey);
      this.publishUpdate(deps.engine, {
        orgId,
        conversationType: parsed.conversationType,
        conversationId: parsed.conversationId,
        agentId: parsed.agentId,
        tasks: [],
      });
      return;
    }

    // Do not register brand-new background tasks for an agent that is not an enabled member of
    // this conversation; updates to already-running tasks remain observable until stopped/ended.
    if (!existing) {
      const members = deps.chat.resolveConversationMembers(
        parsed.conversationType,
        parsed.conversationId,
      );
      const isMember = members.some(
        (m) => m.agent.id === parsed.agentId && isAgentEnabled(m.agent),
      );
      if (!isMember) return;
    }

    this.tasksBySession.set(sessionKey, {
      runtimeKind,
      orgId,
      conversationType: parsed.conversationType,
      conversationId: parsed.conversationId,
      agentId: parsed.agentId,
      tasks: running,
    });

    this.publishUpdate(deps.engine, {
      orgId,
      conversationType: parsed.conversationType,
      conversationId: parsed.conversationId,
      agentId: parsed.agentId,
      tasks: running,
    });
  }

  /** Clears all running tasks owned by `runtimeKind` (called on plugin unload/reload). */
  clearRuntime(deps: BackgroundTaskDeps, runtimeKind: string): void {
    for (const [key, entry] of Array.from(this.tasksBySession.entries())) {
      if (entry.runtimeKind !== runtimeKind) continue;
      this.tasksBySession.delete(key);
      if (!deps.isDbClosed()) {
        this.publishUpdate(deps.engine, {
          orgId: entry.orgId,
          conversationType: entry.conversationType,
          conversationId: entry.conversationId,
          agentId: entry.agentId,
          tasks: [],
        });
      }
    }
  }

  clearAll(): void {
    this.tasksBySession.clear();
  }

  list(conversationType: ConversationType, conversationId: string): BackgroundTask[] {
    const out: BackgroundTask[] = [];
    for (const entry of this.tasksBySession.values()) {
      if (entry.conversationType === conversationType && entry.conversationId === conversationId) {
        out.push(...entry.tasks);
      }
    }
    return out.sort((a, b) => {
      if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
      if (a.agentId !== b.agentId) return a.agentId.localeCompare(b.agentId);
      return a.id.localeCompare(b.id);
    });
  }

  async readOutput(
    deps: BackgroundTaskDeps,
    conversationType: ConversationType,
    conversationId: string,
    agentId: string,
    taskId: string,
    timeoutMs = DEFAULT_TASK_OP_TIMEOUT_MS,
  ): Promise<BackgroundTaskOutput> {
    if (deps.isShuttingDown() || deps.isDbClosed()) {
      throw new BackgroundTaskNotFoundError();
    }
    const key = runKey(conversationType, conversationId, agentId);
    const entry = this.tasksBySession.get(key);
    const task = entry?.tasks.find((t) => t.id === taskId);
    if (!entry || !task?.hasOutput) {
      throw new BackgroundTaskNotFoundError();
    }
    const provider = deps.runtimes.get(entry.runtimeKind);
    const readOutput = provider?.readBackgroundTaskOutput;
    if (!provider || !readOutput) {
      throw new BackgroundTaskNotFoundError();
    }
    return runBoundedTaskOp(
      (signal) => readOutput.call(provider, key, taskId, signal),
      timeoutMs,
      "Read background task output",
    );
  }

  async stop(
    deps: BackgroundTaskDeps,
    conversationType: ConversationType,
    conversationId: string,
    agentId: string,
    taskId: string,
    timeoutMs = DEFAULT_TASK_OP_TIMEOUT_MS,
  ): Promise<void> {
    if (deps.isShuttingDown() || deps.isDbClosed()) {
      throw new BackgroundTaskNotFoundError();
    }
    const key = runKey(conversationType, conversationId, agentId);
    const entry = this.tasksBySession.get(key);
    const task = entry?.tasks.find((t) => t.id === taskId && t.status === "running");
    if (!entry || !task) {
      throw new BackgroundTaskNotFoundError("No running background task");
    }
    const provider = deps.runtimes.get(entry.runtimeKind);
    const stopTask = provider?.stopBackgroundTask;
    if (!provider || !stopTask) {
      throw new BackgroundTaskNotFoundError("No running background task");
    }
    await runBoundedTaskOp(
      (signal) => stopTask.call(provider, key, taskId, signal),
      timeoutMs,
      "Stop background task",
    );
  }

  private publishUpdate(
    engine: PluginEngine,
    payload: {
      orgId: string;
      conversationType: ConversationType;
      conversationId: string;
      agentId: string;
      tasks: BackgroundTask[];
    },
  ): void {
    void engine.events.emit("background_tasks.updated", payload);
  }
}
