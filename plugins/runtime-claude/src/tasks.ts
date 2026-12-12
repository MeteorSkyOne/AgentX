import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  type BackgroundTaskOutput,
  isPathWithinAllowedRoots,
  isSafeBackgroundTaskId,
  type ManagedProcess,
  readBoundedTaskOutputFile,
} from "@agentx/plugin-sdk";
import {
  asRecord,
  claudeSanitizeWorkspacePath,
  claudeTaskOutputBase,
  claudeTaskOutputBases,
  extractTaskOutputPathFromText,
  extractToolResultText,
  isClaudeTerminalTaskStatus,
  normalizeClaudeTerminalStatus,
  str,
} from "./task-paths.ts";
import { PendingStopTracker } from "./task-stops.ts";

export {
  claudeSanitizeWorkspacePath,
  claudeTaskOutputBase,
  claudeTaskOutputBases,
  extractTaskOutputPathFromText,
  isClaudeTerminalTaskStatus,
};

const TASK_REGISTRY_KEY = "claude.taskRegistry";
const MAX_ENDED_TASKS = 20;

interface InternalClaudeTask {
  id: string;
  agentId: string;
  kind: BackgroundTask["kind"];
  description?: string;
  command?: string;
  toolCallId?: string;
  status: BackgroundTask["status"];
  summary?: string;
  outputFile?: string;
  startedAt: number;
  endedAt: number | null;
}

export interface ClaudeTaskRegistryOptions {
  sessionKey: string;
  agentId: string;
  workspacePath: string;
  env?: Record<string, string>;
  report: (sessionKey: string, tasks: BackgroundTask[]) => void;
}

/**
 * Tracks all background tasks (shell commands, monitors, subagents) of a single persistent
 * Claude Code process across active and idle stdout lines, and correlates `stop_task` requests.
 */
export class ClaudeTaskRegistry {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly outputBases: readonly string[];
  private readonly reportFn: (sessionKey: string, tasks: BackgroundTask[]) => void;
  private sessionId = "";
  private readonly tasks = new Map<string, InternalClaudeTask>();
  private readonly toolNames = new Map<string, string>();
  private readonly toolCommands = new Map<string, string>();
  private readonly toolOutputs = new Map<string, string>();
  private readonly stops = new PendingStopTracker();

  constructor(options: ClaudeTaskRegistryOptions) {
    this.sessionKey = options.sessionKey;
    this.agentId = options.agentId;
    this.outputBases = claudeTaskOutputBases(options.workspacePath, options.env);
    this.reportFn = options.report;
  }

  observeLine(rawLine: string): void {
    let payload: Record<string, unknown> | undefined;
    try {
      payload = asRecord(JSON.parse(rawLine));
    } catch {
      return;
    }
    if (!payload) return;
    if (this.applyPayload(payload)) {
      this.emitSnapshot();
    }
  }

  hasRunningTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    return Boolean(task && task.status === "running");
  }

  beginStop(requestId: string, taskId: string, signal?: AbortSignal): Promise<void> {
    return this.stops.begin(requestId, taskId, signal);
  }

  cancelPendingStop(requestId: string): void {
    this.stops.cancel(requestId);
  }

  processExited(): void {
    let changed = false;
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === "running") {
        changed = this.endTask(id, "stopped", "The agent process exited.", "") || changed;
      }
    }
    this.stops.resolveAllAndClear();
    if (changed) {
      this.emitSnapshot();
    }
  }

  snapshot(): BackgroundTask[] {
    const ended: InternalClaudeTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "running") ended.push(task);
    }
    if (ended.length > MAX_ENDED_TASKS) {
      ended.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
      for (const stale of ended.slice(MAX_ENDED_TASKS)) {
        this.tasks.delete(stale.id);
      }
    }

    const out: BackgroundTask[] = [];
    for (const task of this.tasks.values()) {
      if (!task.command && task.toolCallId) {
        const cmd = this.toolCommands.get(task.toolCallId);
        if (cmd) task.command = cmd;
      }
      out.push({
        id: task.id,
        agentId: this.agentId,
        kind: task.kind,
        description: task.description,
        command: task.command,
        toolCallId: task.toolCallId,
        status: task.status,
        summary: task.summary,
        hasOutput: Boolean(this.resolveOutputFile(task)),
        startedAt: task.startedAt,
        endedAt: task.endedAt,
      });
    }
    return out.sort((a, b) => {
      if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
      return a.id.localeCompare(b.id);
    });
  }

  async readOutput(taskId: string): Promise<BackgroundTaskOutput> {
    const task = this.tasks.get(taskId);
    if (!task) throw new BackgroundTaskNotFoundError();
    const outputFile = this.resolveOutputFile(task);
    if (!outputFile) throw new BackgroundTaskNotFoundError();
    return readBoundedTaskOutputFile(outputFile, { allowedRoots: this.outputBases });
  }

  private emitSnapshot(): void {
    this.reportFn(this.sessionKey, this.snapshot());
  }

  private applyPayload(payload: Record<string, unknown>): boolean {
    const sid = str(payload, "session_id").trim();
    if (sid) this.sessionId = sid;

    const type = str(payload, "type");
    if (type === "control_response") {
      const outcome = this.stops.handleControlResponse(payload);
      if (outcome.kind !== "confirmed") return false;
      const changed = outcome.taskId
        ? this.endTask(outcome.taskId, "stopped", "Stopped by user.", "")
        : false;
      outcome.resolve();
      return changed;
    }
    if (type === "system") return this.applySystem(payload);
    if (type !== "assistant" && type !== "user") return false;

    const structuredToolRes = asRecord(payload.tool_use_result);
    const structuredOutPath = (
      str(structuredToolRes, "backgroundOutputPath") ||
      str(structuredToolRes, "outputFile") ||
      str(structuredToolRes, "output_file")
    ).trim();

    const message = asRecord(payload.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    let toolResultCount = 0;
    for (const item of content) {
      if (str(asRecord(item), "type") === "tool_result") toolResultCount++;
    }

    let changed = false;
    for (const item of content) {
      const block = asRecord(item);
      const blockType = str(block, "type");
      if (blockType === "tool_use") {
        const id = str(block, "id");
        if (id) {
          const name = str(block, "name");
          if (name) this.toolNames.set(id, name);
          const cmd = str(asRecord(block?.input), "command").trim();
          if (cmd) this.toolCommands.set(id, cmd);
        }
      } else if (blockType === "tool_result") {
        const toolUseId = str(block, "tool_use_id");
        const fromText = extractTaskOutputPathFromText(extractToolResultText(block?.content));
        const outPath = (toolResultCount === 1 ? structuredOutPath : "") || fromText;
        if (toolUseId && outPath) {
          this.toolOutputs.set(toolUseId, outPath);
          for (const task of this.tasks.values()) {
            if (task.toolCallId === toolUseId && task.outputFile !== outPath) {
              task.outputFile = outPath;
              changed = true;
            }
          }
        }
      }
    }
    return changed;
  }

  private applySystem(payload: Record<string, unknown>): boolean {
    const subtype = str(payload, "subtype");
    if (subtype === "task_started") {
      return this.startTask(
        str(payload, "task_id"),
        str(payload, "task_type"),
        str(payload, "description"),
        str(payload, "command"),
        str(payload, "tool_use_id"),
        str(payload, "output_file"),
      );
    }
    if (subtype === "background_tasks_changed") {
      const items = Array.isArray(payload.tasks) ? payload.tasks : [];
      const live = new Set<string>();
      let changed = false;
      for (const raw of items) {
        const task = asRecord(raw);
        const taskId = str(task, "task_id").trim();
        const status = str(task, "status");
        if (!taskId) continue;
        if (status && isClaudeTerminalTaskStatus(status)) {
          changed = this.endTask(taskId, status, "", "") || changed;
          continue;
        }
        live.add(taskId);
        changed =
          this.startTask(
            taskId,
            str(task, "task_type"),
            str(task, "description"),
            str(task, "command"),
            str(task, "tool_use_id"),
            str(task, "output_file"),
          ) || changed;
      }
      for (const [taskId, task] of this.tasks.entries()) {
        if (!live.has(taskId) && task.status === "running" && task.kind !== "agent") {
          changed = this.endTask(taskId, "completed", "", "") || changed;
        }
      }
      return changed;
    }
    if (subtype === "task_updated") {
      const patch = asRecord(payload.patch);
      const taskId = str(payload, "task_id").trim();
      const status = str(patch, "status");
      const outFile = str(patch, "output_file").trim();
      let changed = false;
      if (outFile && taskId) {
        const existing = this.tasks.get(taskId);
        if (existing && existing.outputFile !== outFile) {
          existing.outputFile = outFile;
          changed = true;
        }
      }
      if (status && isClaudeTerminalTaskStatus(status)) {
        return this.endTask(taskId, status, "", outFile) || changed;
      }
      return changed;
    }
    if (subtype === "task_notification") {
      const status = str(payload, "status");
      if (status && isClaudeTerminalTaskStatus(status)) {
        return this.endTask(
          str(payload, "task_id"),
          status,
          str(payload, "summary"),
          str(payload, "output_file"),
        );
      }
    }
    return false;
  }

  private startTask(
    rawTaskId: string,
    taskType: string,
    description: string,
    command: string,
    toolUseId: string,
    outputFile: string,
  ): boolean {
    const taskId = rawTaskId.trim();
    if (!taskId) return false;
    let task = this.tasks.get(taskId);
    const created = !task;
    if (!task) {
      task = {
        id: taskId,
        agentId: this.agentId,
        kind: this.resolveKind(taskType, toolUseId),
        status: "running",
        startedAt: Date.now(),
        endedAt: null,
      };
      this.tasks.set(taskId, task);
    }

    let changed = created;
    if (!task.toolCallId && toolUseId) {
      task.toolCallId = toolUseId;
      changed = true;
    }
    if (!task.description && description) {
      task.description = description;
      changed = true;
    }
    const resolvedCmd =
      command.trim() || (task.toolCallId ? (this.toolCommands.get(task.toolCallId) ?? "") : "");
    if (!task.command && resolvedCmd) {
      task.command = resolvedCmd;
      changed = true;
    }
    const nextKind = this.resolveKind(taskType, task.toolCallId ?? "");
    if (taskType && task.kind !== nextKind) {
      task.kind = nextKind;
      changed = true;
    }
    const explicitOut =
      outputFile.trim() || (task.toolCallId ? (this.toolOutputs.get(task.toolCallId) ?? "") : "");
    if (explicitOut && task.outputFile !== explicitOut) {
      task.outputFile = explicitOut;
      changed = true;
    }
    return changed;
  }

  private endTask(taskId: string, rawStatus: string, summary: string, outputFile: string): boolean {
    const trimmedId = taskId.trim();
    const task = this.tasks.get(trimmedId);
    if (!task) return false;
    let changed = false;
    if (task.status === "running") {
      task.status = normalizeClaudeTerminalStatus(rawStatus);
      task.endedAt = Date.now();
      changed = true;
    }
    if (summary && task.summary !== summary) {
      task.summary = summary;
      changed = true;
    }
    if (outputFile && task.outputFile !== outputFile) {
      task.outputFile = outputFile;
      changed = true;
    }
    this.stops.resolveForTask(trimmedId);
    return changed;
  }

  private resolveKind(taskType: string, toolUseId: string): BackgroundTask["kind"] {
    if (taskType === "local_agent" || taskType === "remote_agent") return "agent";
    return this.toolNames.get(toolUseId) === "Monitor" ? "monitor" : "shell";
  }

  private resolveOutputFile(task: InternalClaudeTask): string {
    if (task.outputFile) return task.outputFile;
    if (task.toolCallId) {
      const fromTool = this.toolOutputs.get(task.toolCallId);
      if (fromTool) return fromTool;
    }
    if (
      this.outputBases.length === 0 ||
      !this.sessionId ||
      task.kind === "agent" ||
      !isSafeBackgroundTaskId(this.sessionId) ||
      !isSafeBackgroundTaskId(task.id)
    ) {
      return "";
    }
    let fallback = "";
    for (const base of this.outputBases) {
      const candidate = join(base, this.sessionId, "tasks", `${task.id}.output`);
      if (!isPathWithinAllowedRoots(candidate, this.outputBases)) continue;
      if (existsSync(candidate)) return candidate;
      if (!fallback) fallback = candidate;
    }
    return fallback;
  }
}

export function getExistingClaudeTaskRegistry(
  managed: ManagedProcess,
): ClaudeTaskRegistry | undefined {
  return managed.userData.get(TASK_REGISTRY_KEY) as ClaudeTaskRegistry | undefined;
}

export function getOrAttachClaudeTaskRegistry(
  managed: ManagedProcess,
  options: ClaudeTaskRegistryOptions,
): { registry: ClaudeTaskRegistry; attached: boolean } {
  const existing = getExistingClaudeTaskRegistry(managed);
  if (existing) return { registry: existing, attached: false };
  const registry = new ClaudeTaskRegistry(options);
  managed.userData.set(TASK_REGISTRY_KEY, registry);
  return { registry, attached: true };
}
