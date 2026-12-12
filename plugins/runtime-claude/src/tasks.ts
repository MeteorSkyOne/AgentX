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

const TASK_REGISTRY_KEY = "claude.taskRegistry";
const MAX_ENDED_TASKS = 20;
const OUTPUT_FILE_RE = /Output is being written to:\s*(\S+)/;

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "killed",
  "cancelled",
  "canceled",
  "error",
  "timeout",
]);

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

export function isClaudeTerminalTaskStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status.toLowerCase());
}

function normalizeTerminalStatus(status: string): BackgroundTask["status"] {
  const lower = status.toLowerCase();
  if (lower === "completed") return "completed";
  if (lower === "failed" || lower === "error" || lower === "timeout") return "failed";
  return "stopped";
}

/**
 * Mirrors where Claude Code writes per-project background task output files:
 * `<CLAUDE_CODE_TMPDIR|TMPDIR|/tmp>/claude-<uid>/<workspace with non-alnum replaced by '-'>`.
 */
export function claudeTaskOutputBase(workspacePath: string, env?: Record<string, string>): string {
  const trimmed = workspacePath.trim();
  if (!trimmed) return "";
  const tmp =
    env?.CLAUDE_CODE_TMPDIR?.trim() ||
    env?.TMPDIR?.trim() ||
    process.env.CLAUDE_CODE_TMPDIR?.trim() ||
    process.env.TMPDIR?.trim() ||
    "/tmp";
  const sanitized = trimmed.replace(/[^a-zA-Z0-9]/g, "-");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmp, `claude-${uid}`, sanitized);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function str(obj: Record<string, unknown> | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" ? v : "";
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const item of content) {
      const rec = asRecord(item);
      if (rec && typeof rec.text === "string") out += rec.text;
    }
    return out;
  }
  return "";
}

/**
 * Tracks all background tasks (shell commands, monitors, subagents) of a single persistent
 * Claude Code process across active and idle stdout lines.
 */
export class ClaudeTaskRegistry {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly outputBase: string;
  private readonly reportFn: (sessionKey: string, tasks: BackgroundTask[]) => void;
  private sessionId = "";
  private readonly tasks = new Map<string, InternalClaudeTask>();
  private readonly toolNames = new Map<string, string>();
  private readonly toolCommands = new Map<string, string>();
  private readonly toolOutputs = new Map<string, string>();

  constructor(options: ClaudeTaskRegistryOptions) {
    this.sessionKey = options.sessionKey;
    this.agentId = options.agentId;
    this.outputBase = claudeTaskOutputBase(options.workspacePath, options.env);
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

  markStopped(taskId: string, summary: string): void {
    if (this.endTask(taskId, "stopped", summary, "")) {
      this.emitSnapshot();
    }
  }

  processExited(): void {
    let changed = false;
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === "running") {
        changed = this.endTask(id, "stopped", "The agent process exited.", "") || changed;
      }
    }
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
      const outputFile = this.resolveOutputFile(task);
      out.push({
        id: task.id,
        agentId: this.agentId,
        kind: task.kind,
        description: task.description,
        command: task.command,
        toolCallId: task.toolCallId,
        status: task.status,
        summary: task.summary,
        hasOutput: Boolean(outputFile),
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
    if (!task) {
      throw new BackgroundTaskNotFoundError();
    }
    const outputFile = this.resolveOutputFile(task);
    if (!outputFile) {
      throw new BackgroundTaskNotFoundError();
    }
    return readBoundedTaskOutputFile(outputFile, {
      allowedRoots: this.outputBase ? [this.outputBase] : [],
    });
  }

  private emitSnapshot(): void {
    this.reportFn(this.sessionKey, this.snapshot());
  }

  private applyPayload(payload: Record<string, unknown>): boolean {
    const sid = str(payload, "session_id").trim();
    if (sid) this.sessionId = sid;

    const type = str(payload, "type");
    if (type === "system") {
      return this.applySystem(payload);
    }
    if (type === "assistant" || type === "user") {
      const message = asRecord(payload.message);
      const content = Array.isArray(message?.content) ? message.content : [];
      let changed = false;
      for (const item of content) {
        const block = asRecord(item);
        const blockType = str(block, "type");
        if (blockType === "tool_use") {
          const id = str(block, "id");
          if (id) {
            const name = str(block, "name");
            if (name) this.toolNames.set(id, name);
            const input = asRecord(block?.input);
            const cmd = str(input, "command").trim();
            if (cmd) this.toolCommands.set(id, cmd);
          }
        } else if (blockType === "tool_result") {
          const toolUseId = str(block, "tool_use_id");
          const match = extractToolResultText(block?.content).match(OUTPUT_FILE_RE);
          if (toolUseId && match?.[1]) {
            this.toolOutputs.set(toolUseId, match[1]);
            for (const task of this.tasks.values()) {
              if (task.toolCallId === toolUseId && !task.outputFile) {
                task.outputFile = match[1];
                changed = true;
              }
            }
          }
        }
      }
      return changed;
    }
    return false;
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
          ) || changed;
      }
      // Reconcile dropped live non-agent tasks as completed (foreground subagents are not listed).
      for (const [taskId, task] of this.tasks.entries()) {
        if (!live.has(taskId) && task.status === "running" && task.kind !== "agent") {
          changed = this.endTask(taskId, "completed", "", "") || changed;
        }
      }
      return changed;
    }
    if (subtype === "task_updated") {
      const patch = asRecord(payload.patch);
      const status = str(patch, "status");
      if (status && isClaudeTerminalTaskStatus(status)) {
        return this.endTask(str(payload, "task_id"), status, "", "");
      }
      return false;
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
      return false;
    }
    return false;
  }

  private startTask(
    rawTaskId: string,
    taskType: string,
    description: string,
    command: string,
    toolUseId: string,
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
    const toolOut = task.toolCallId ? this.toolOutputs.get(task.toolCallId) : undefined;
    if (!task.outputFile && toolOut) {
      task.outputFile = toolOut;
      changed = true;
    }
    if (!task.outputFile) {
      const resolvedOut = this.resolveOutputFile(task);
      if (resolvedOut) {
        task.outputFile = resolvedOut;
        changed = true;
      }
    }
    return changed;
  }

  private endTask(taskId: string, rawStatus: string, summary: string, outputFile: string): boolean {
    const task = this.tasks.get(taskId.trim());
    if (!task) return false;
    let changed = false;
    if (task.status === "running") {
      task.status = normalizeTerminalStatus(rawStatus);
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
    return changed;
  }

  private resolveKind(taskType: string, toolUseId: string): BackgroundTask["kind"] {
    if (taskType === "local_agent" || taskType === "remote_agent") return "agent";
    if (taskType === "local_bash") {
      return this.toolNames.get(toolUseId) === "Monitor" ? "monitor" : "shell";
    }
    return this.toolNames.get(toolUseId) === "Monitor" ? "monitor" : "shell";
  }

  private resolveOutputFile(task: InternalClaudeTask): string {
    if (task.outputFile) return task.outputFile;
    if (task.toolCallId) {
      const fromTool = this.toolOutputs.get(task.toolCallId);
      if (fromTool) return fromTool;
    }
    if (
      !this.outputBase ||
      !this.sessionId ||
      task.kind === "agent" ||
      !isSafeBackgroundTaskId(this.sessionId) ||
      !isSafeBackgroundTaskId(task.id)
    ) {
      return "";
    }
    const candidate = join(this.outputBase, this.sessionId, "tasks", `${task.id}.output`);
    return isPathWithinAllowedRoots(candidate, [this.outputBase]) ? candidate : "";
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
