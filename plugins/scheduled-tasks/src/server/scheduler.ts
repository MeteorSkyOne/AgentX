import type { ChatServiceContract, OrchestratorServiceContract } from "@agentx/plugin-sdk";
import type { ScheduledTask, ScheduledTaskRun, ScheduledTaskTrigger } from "../schema.ts";
import { nextCronRunMs } from "./cron.ts";
import { ScheduledTaskError } from "./errors.ts";
import { executeAgentOrForumTask } from "./executor.ts";
import { executeShellCommand } from "./shell.ts";
import type { ScheduledTaskStore } from "./store.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface SchedulerEngineOptions {
  store: ScheduledTaskStore;
  chat: ChatServiceContract;
  orchestrator?: OrchestratorServiceContract;
  shellEnabled: boolean;
  now?: () => number;
  shellKillGraceMs?: number;
}

interface ActiveExecution {
  runId: string;
  abort: AbortController;
  promise: Promise<void>;
}

export class ScheduledTaskScheduler {
  private readonly store: ScheduledTaskStore;
  private readonly chat: ChatServiceContract;
  private readonly orchestrator?: OrchestratorServiceContract;
  private readonly shellEnabled: boolean;
  private readonly now: () => number;
  private readonly shellKillGraceMs?: number;

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timerGenerations = new Map<string, number>();
  private readonly activeRuns = new Map<string, ActiveExecution>();
  private readonly allPromises = new Set<Promise<void>>();
  private readonly shutdownAbort = new AbortController();
  private quiesced = false;
  private stopped = false;

  constructor(options: SchedulerEngineOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.orchestrator = options.orchestrator;
    this.shellEnabled = options.shellEnabled;
    this.now = options.now ?? (() => Date.now());
    this.shellKillGraceMs = options.shellKillGraceMs;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  get activeRunCount(): number {
    return this.activeRuns.size;
  }

  start(): void {
    if (this.stopped || this.quiesced) return;
    const nowMs = this.now();
    this.store.recoverStaleRunningRuns(nowMs);
    for (const task of this.store.listEnabled()) {
      this.upsertSchedule(task);
    }
  }

  quiesce(): void {
    this.quiesced = true;
    this.clearAllTimers();
  }

  async drain(timeoutMs = 2_000): Promise<void> {
    this.quiesced = true;
    this.clearAllTimers();
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("Scheduled tasks plugin draining"));
    }
    for (const active of this.activeRuns.values()) {
      active.abort.abort(new Error("Scheduled tasks plugin draining"));
    }
    if (this.allPromises.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.allPromises)),
      Bun.sleep(Math.max(10, timeoutMs)),
    ]);
  }

  disposeSync(): void {
    this.stopped = true;
    this.quiesced = true;
    this.clearAllTimers();
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("Scheduled tasks plugin stopped"));
    }
    for (const active of this.activeRuns.values()) {
      active.abort.abort(new Error("Scheduled tasks plugin stopped"));
    }
  }

  private clearAllTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  removeTask(taskId: string): void {
    this.clearTaskTimer(taskId);
    this.timerGenerations.delete(taskId);
    const active = this.activeRuns.get(taskId);
    if (active) {
      active.abort.abort(new Error("Scheduled task deleted"));
    }
  }

  private clearTaskTimer(taskId: string): number {
    const existing = this.timers.get(taskId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(taskId);
    }
    const nextGen = (this.timerGenerations.get(taskId) ?? 0) + 1;
    this.timerGenerations.set(taskId, nextGen);
    return nextGen;
  }

  upsertSchedule(task: ScheduledTask): void {
    const gen = this.clearTaskTimer(task.id);
    if (this.stopped || this.quiesced || this.store.isClosed) return;
    if (!task.enabled) {
      if (task.nextRunAt !== null) {
        this.store.updateNextRunAt(task.id, null);
      }
      return;
    }

    const nowMs = this.now();
    let targetMs: number;
    try {
      targetMs =
        task.nextRunAt !== null && task.nextRunAt > nowMs
          ? task.nextRunAt
          : nextCronRunMs(task.schedule, task.timezone, nowMs);
    } catch {
      this.store.updateNextRunAt(task.id, null);
      return;
    }

    if (task.nextRunAt !== targetMs) {
      this.store.updateNextRunAt(task.id, targetMs);
    }
    this.armTimer(task.id, targetMs, gen);
  }

  private armTimer(taskId: string, targetMs: number, gen: number): void {
    if (this.stopped || this.quiesced) return;
    if (this.timerGenerations.get(taskId) !== gen) return;
    const remaining = targetMs - this.now();
    const delay = Math.min(Math.max(1, remaining), MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      if (this.timers.get(taskId) === timer) {
        this.timers.delete(taskId);
      }
      if (this.stopped || this.quiesced || this.store.isClosed) return;
      if (this.timerGenerations.get(taskId) !== gen) return;

      const currentNow = this.now();
      if (currentNow < targetMs) {
        this.armTimer(taskId, targetMs, gen);
        return;
      }

      const fresh = this.store.getTask(taskId);
      if (!fresh?.enabled) return;

      let nextAfterTick: number | null = null;
      try {
        nextAfterTick = nextCronRunMs(
          fresh.schedule,
          fresh.timezone,
          Math.max(currentNow, targetMs),
        );
      } catch {
        nextAfterTick = null;
      }
      if (nextAfterTick !== null) {
        this.store.updateNextRunAt(fresh.id, nextAfterTick);
        this.armTimer(fresh.id, nextAfterTick, gen);
      }

      this.triggerTaskExecution(fresh, "scheduled", targetMs);
    }, delay);
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  triggerManualRun(taskId: string): ScheduledTaskRun {
    if (this.stopped || this.quiesced || this.store.isClosed) {
      throw new ScheduledTaskError(
        503,
        "scheduler_stopping",
        "Scheduled tasks service is stopping",
      );
    }
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
    }
    if (task.kind === "shell_command" && !this.shellEnabled) {
      throw new ScheduledTaskError(
        403,
        "shell_tasks_disabled",
        "Scheduled shell command tasks are disabled",
      );
    }
    return this.triggerTaskExecution(task, "manual", null);
  }

  triggerScheduledTick(taskId: string, scheduledFor: number): ScheduledTaskRun | null {
    if (this.stopped || this.quiesced || this.store.isClosed) return null;
    const task = this.store.getTask(taskId);
    if (!task?.enabled) return null;
    return this.triggerTaskExecution(task, "scheduled", scheduledFor);
  }

  async waitForActiveRuns(timeoutMs = 5_000): Promise<void> {
    if (this.allPromises.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.allPromises)),
      Bun.sleep(Math.max(10, timeoutMs)),
    ]);
  }

  private computeNextRunOrNull(task: ScheduledTask, afterMs: number): number | null {
    if (!task.enabled) return null;
    try {
      return nextCronRunMs(task.schedule, task.timezone, afterMs);
    } catch {
      return null;
    }
  }

  private triggerTaskExecution(
    task: ScheduledTask,
    trigger: ScheduledTaskTrigger,
    scheduledFor: number | null,
  ): ScheduledTaskRun {
    const startedAt = this.now();
    const nextRunAt = this.computeNextRunOrNull(task, startedAt);

    if (this.activeRuns.has(task.id)) {
      return this.store.createRunAndUpdateTask(
        {
          taskId: task.id,
          orgId: task.orgId,
          projectId: task.projectId,
          kind: task.kind,
          trigger,
          scheduledFor,
          startedAt,
          finishedAt: startedAt,
          status: "skipped",
          error: "previous run still active",
        },
        nextRunAt,
      );
    }

    const run = this.store.createRunAndUpdateTask(
      {
        taskId: task.id,
        orgId: task.orgId,
        projectId: task.projectId,
        kind: task.kind,
        trigger,
        scheduledFor,
        startedAt,
        finishedAt: null,
        status: "running",
        error: "",
      },
      nextRunAt,
    );

    const abort = new AbortController();
    const onShutdown = () => abort.abort(this.shutdownAbort.signal.reason);
    if (this.shutdownAbort.signal.aborted) {
      abort.abort(this.shutdownAbort.signal.reason);
    } else {
      this.shutdownAbort.signal.addEventListener("abort", onShutdown, { once: true });
    }

    let executionPromise!: Promise<void>;
    executionPromise = this.executeRun(task, run, abort.signal).finally(() => {
      this.shutdownAbort.signal.removeEventListener("abort", onShutdown);
      const current = this.activeRuns.get(task.id);
      if (current?.runId === run.id) {
        this.activeRuns.delete(task.id);
      }
      this.allPromises.delete(executionPromise);
    });

    this.activeRuns.set(task.id, { runId: run.id, abort, promise: executionPromise });
    this.allPromises.add(executionPromise);
    return run;
  }

  private async executeRun(
    task: ScheduledTask,
    run: ScheduledTaskRun,
    signal: AbortSignal,
  ): Promise<void> {
    let status: "completed" | "failed" = "failed";
    let error = "";
    let exitCode: number | null = null;
    let stdout = "";
    let stderr = "";
    let outputTruncated = false;
    let messageId: string | null = null;
    let threadId: string | null = null;

    try {
      if (task.kind === "shell_command") {
        if (!this.shellEnabled) {
          error = "scheduled shell tasks are disabled";
        } else {
          const ws = task.workspaceId ? this.chat.getWorkspace(task.workspaceId) : null;
          if (!ws || ws.orgId !== task.orgId) {
            error = "target workspace not found or out of organization scope";
          } else {
            const res = await executeShellCommand({
              command: task.command,
              workspacePath: ws.path,
              timeoutSeconds: task.timeoutSeconds,
              signal,
              killGraceMs: this.shellKillGraceMs,
            });
            status = res.status;
            exitCode = res.exitCode;
            stdout = res.stdout;
            stderr = res.stderr;
            outputTruncated = res.outputTruncated;
            error = res.error;
          }
        }
      } else {
        const outcome = await executeAgentOrForumTask({
          chat: this.chat,
          orchestrator: this.orchestrator,
          task,
          run,
          signal,
          nowMs: this.now(),
          onRecordArtifacts: (patch) => {
            if (this.stopped || this.store.isClosed) return;
            try {
              this.store.recordRunArtifacts(run.id, patch);
            } catch {
              // Guard against concurrent shutdown/DB close
            }
          },
        });
        status = outcome.status;
        messageId = outcome.messageId;
        threadId = outcome.threadId;
        error = outcome.error;
      }
    } catch (err) {
      status = "failed";
      error = err instanceof Error ? err.message : String(err);
    }

    if (this.stopped || this.store.isClosed) return;
    try {
      const latestTask = this.store.getTask(task.id);
      if (!latestTask) return;
      const finishedAt = this.now();
      const nextRunAt = this.computeNextRunOrNull(latestTask, finishedAt);
      this.store.finishRunAndUpdateTask(
        {
          id: run.id,
          taskId: task.id,
          status,
          error,
          exitCode,
          stdout,
          stderr,
          outputTruncated,
          messageId,
          threadId,
          finishedAt,
        },
        nextRunAt,
      );
    } catch {
      // Guard against concurrent shutdown/DB close
    }
  }
}
