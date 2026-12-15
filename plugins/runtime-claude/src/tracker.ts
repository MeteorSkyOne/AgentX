import type { ProcessItem, RuntimeUsage } from "@agentx/plugin-sdk";

function asRec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function str(rec: Record<string, unknown> | undefined, key: string): string {
  const v = rec?.[key];
  return typeof v === "string" ? v : "";
}

const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "killed",
  "cancelled",
  "canceled",
  "error",
  "timeout",
]);

export function isClaudeTerminalStatus(status: string): boolean {
  return TERMINAL_TASK_STATUSES.has(status.trim().toLowerCase());
}

interface TrackedBgTask {
  toolUseId: string;
  announced: boolean;
  background: boolean;
  detached: boolean;
}

export interface BgTaskSignal {
  taskId: string;
  toolUseId: string;
  status: string;
}

export interface BgTrackOutcome {
  drained: boolean;
  started: BgTaskSignal[];
  finished: BgTaskSignal[];
}

export class ClaudeBackgroundTracker {
  private readonly tasks = new Map<string, TrackedBgTask>();
  private readonly toolToTask = new Map<string, string>();
  private awaitingFinalResult = false;
  private hasSeenAny = false;

  get seen(): boolean {
    return this.hasSeenAny;
  }

  get waiting(): boolean {
    return this.holdingCount() > 0 || this.awaitingFinalResult;
  }

  get pendingCount(): number {
    return this.holdingCount();
  }

  taskIdForToolCall(toolCallId: string): string | undefined {
    return this.toolToTask.get(toolCallId);
  }

  noteResult(): void {
    this.awaitingFinalResult = false;
  }

  trackSystemMessage(payload: Record<string, unknown>): BgTrackOutcome {
    const outcome: BgTrackOutcome = { drained: false, started: [], finished: [] };
    const subtype = str(payload, "subtype");

    if (subtype === "task_started") {
      const bg = payload.is_backgrounded === true;
      const sig = this.add(
        str(payload, "task_id"),
        str(payload, "tool_use_id"),
        str(payload, "task_type"),
        bg,
      );
      if (sig) outcome.started.push(sig);
      return outcome;
    }

    if (subtype === "background_tasks_changed") {
      const rawTasks = Array.isArray(payload.tasks) ? payload.tasks : [];
      const live = new Set<string>();
      for (const raw of rawTasks) {
        const task = asRec(raw);
        const taskId = str(task, "task_id").trim();
        if (!taskId || isClaudeTerminalStatus(str(task, "status"))) continue;
        live.add(taskId);
        const sig = this.add(taskId, str(task, "tool_use_id"), str(task, "task_type"), true);
        if (sig) outcome.started.push(sig);
      }
      for (const [taskId, task] of Array.from(this.tasks.entries())) {
        if (live.has(taskId) || !task.background) continue;
        const { signal, drained } = this.finish(taskId, "completed", "");
        outcome.finished.push(signal);
        if (drained) outcome.drained = true;
      }
      return outcome;
    }

    if (subtype === "task_notification") {
      const status = str(payload, "status");
      if (isClaudeTerminalStatus(status)) {
        const taskId = str(payload, "task_id").trim();
        if (this.tasks.has(taskId)) {
          const { signal, drained } = this.finish(taskId, status, str(payload, "tool_use_id"));
          outcome.finished.push(signal);
          outcome.drained = drained;
        }
      }
      return outcome;
    }

    if (subtype === "task_updated") {
      const patch = asRec(payload.patch);
      const taskId = str(payload, "task_id").trim();
      if (patch?.is_backgrounded === true) {
        const task = this.tasks.get(taskId);
        if (task) task.background = true;
      }
      const status = str(patch, "status");
      if (isClaudeTerminalStatus(status) && this.tasks.has(taskId)) {
        const { signal, drained } = this.finish(taskId, status, "");
        outcome.finished.push(signal);
        outcome.drained = drained;
      }
    }

    return outcome;
  }

  private add(
    rawTaskId: string,
    toolUseId: string,
    taskType: string,
    background: boolean,
  ): BgTaskSignal | null {
    const taskId = rawTaskId.trim();
    if (!taskId) return null;
    this.hasSeenAny = true;
    let task = this.tasks.get(taskId);
    if (!task) {
      task = { toolUseId: "", announced: false, background: false, detached: false };
      this.tasks.set(taskId, task);
    }
    if (taskType === "local_bash") task.detached = true;
    if (background) task.background = true;
    if (!task.toolUseId && toolUseId) {
      task.toolUseId = toolUseId;
      this.toolToTask.set(toolUseId, taskId);
    }
    if (!task.toolUseId || task.announced || task.detached) return null;
    task.announced = true;
    return { taskId, toolUseId: task.toolUseId, status: "" };
  }

  private finish(
    taskId: string,
    status: string,
    fallbackToolUseId: string,
  ): { signal: BgTaskSignal; drained: boolean } {
    const task = this.tasks.get(taskId);
    let toolUseId = fallbackToolUseId;
    if (task?.detached) {
      toolUseId = "";
    } else if (task?.toolUseId) {
      toolUseId = task.toolUseId;
    }
    this.tasks.delete(taskId);
    if (toolUseId) {
      this.toolToTask.delete(toolUseId);
    }
    const signal: BgTaskSignal = { taskId, toolUseId, status };
    if (this.holdingCount() > 0) {
      return { signal, drained: false };
    }
    this.awaitingFinalResult = true;
    return { signal, drained: true };
  }

  private holdingCount(): number {
    let n = 0;
    for (const task of this.tasks.values()) {
      if (!task.detached) n += 1;
    }
    return n;
  }
}

export function subagentSignalItems(outcome: BgTrackOutcome): ProcessItem[] {
  const items: ProcessItem[] = [];
  for (const s of outcome.started) {
    if (!s.toolUseId) continue;
    items.push({ type: "subagent_started", toolCallId: s.toolUseId });
  }
  for (const s of outcome.finished) {
    if (!s.toolUseId) continue;
    items.push({ type: "subagent_completed", toolCallId: s.toolUseId, status: s.status });
  }
  return items;
}

function addOptNum(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

export function mergeClaudeUsage(
  a: RuntimeUsage | undefined,
  b: RuntimeUsage | undefined,
): RuntimeUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const merged: RuntimeUsage = {
    ...b,
    model: b.model || a.model,
    context: b.context ?? a.context,
    inputTokens: addOptNum(a.inputTokens, b.inputTokens),
    cachedInputTokens: addOptNum(a.cachedInputTokens, b.cachedInputTokens),
    cacheCreationInputTokens: addOptNum(a.cacheCreationInputTokens, b.cacheCreationInputTokens),
    cacheReadInputTokens: addOptNum(a.cacheReadInputTokens, b.cacheReadInputTokens),
    outputTokens: addOptNum(a.outputTokens, b.outputTokens),
    reasoningOutputTokens: addOptNum(a.reasoningOutputTokens, b.reasoningOutputTokens),
    totalTokens: addOptNum(a.totalTokens, b.totalTokens),
    durationMs: addOptNum(a.durationMs, b.durationMs),
    durationApiMs: addOptNum(a.durationApiMs, b.durationApiMs),
    totalCostUsd: addOptNum(a.totalCostUsd, b.totalCostUsd),
    generationDurationMs: addOptNum(a.generationDurationMs, b.generationDurationMs),
  };
  if (
    a.firstTokenAt !== undefined &&
    (merged.firstTokenAt === undefined || a.firstTokenAt < merged.firstTokenAt)
  ) {
    merged.firstTokenAt = a.firstTokenAt;
  }
  return merged;
}
