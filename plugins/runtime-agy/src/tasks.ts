import { join } from "node:path";
import {
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  type BackgroundTaskOutput,
  isSafeBackgroundTaskId,
  readBoundedTaskOutputFile,
} from "@agentx/plugin-sdk";
import { type AgyRecord, firstNonEmpty, mapVal, strVal } from "./model.ts";
import {
  buildPendingToolMetas,
  EMPTY_TOOL_META,
  type InternalAgyTask,
  type PendingToolMeta,
  parseBackfillToolArgs,
  parseTerminalStatusWord,
  pruneAndFormatAgySnapshot,
  readBoundedStepHeader,
} from "./tasks-events.ts";
import {
  type AgyMessageFile,
  type AgyTranscriptStep,
  BG_TASK_DESC_RE,
  BG_TASK_KILLED_RE,
  BG_TASK_LOG_RE,
  BG_TASK_STARTED_RE,
  BG_TASK_STATUS_RE,
  classifyAgyMessage,
  classifyStepOutputFile,
  extractSpawnedSubagentIds,
  extractSystemMessageBlocks,
  extractTaskStepNumber,
  fileUriToLocalPath,
  isNoRunningTasksOutput,
  MSG_LOG_RE,
  normalizeAgyTaskId,
  parseAgyTimestampMs,
  parseSystemMessageHeader,
  SUBAGENT_LEAD_TEXT,
} from "./tasks-parse.ts";

const MAX_ENDED_TASKS = 20;

export interface AgyTaskRegistryOptions {
  sessionKey: string;
  agentId: string;
  appDataDir: string;
  report: (sessionKey: string, tasks: BackgroundTask[]) => void;
}

/**
 * Tracks Antigravity background tasks (`run_command`, `schedule`, `invoke_subagent`) from
 * brain transcript steps, message files, and step `output.txt` completion files.
 */
export class AgyTaskRegistry {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly appDataDir: string;
  private readonly reportFn: (sessionKey: string, tasks: BackgroundTask[]) => void;
  private sessionId = "";
  private readonly tasks = new Map<string, InternalAgyTask>();
  private readonly acpCallsByCmd = new Map<string, string>();
  private pendingTools: PendingToolMeta[] = [];
  private batchDepth = 0;
  private batchDirty = false;

  constructor(options: AgyTaskRegistryOptions) {
    this.sessionKey = options.sessionKey;
    this.agentId = options.agentId;
    this.appDataDir = options.appDataDir;
    this.reportFn = options.report;
  }

  runBatch(fn: () => void): void {
    this.batchDepth += 1;
    try {
      fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.reportFn(this.sessionKey, this.snapshot());
      }
    }
  }

  setSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.pendingTools = [];
  }

  closeSession(): void {
    this.pendingTools = [];
    this.acpCallsByCmd.clear();
    this.markAllStopped("Session closed.");
  }

  processExited(): void {
    this.markAllStopped("The agent process exited.");
  }

  hasRunning(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "running") return true;
    }
    return false;
  }

  runningIds(): string[] {
    return this.snapshot()
      .filter((t) => t.status === "running")
      .map((t) => t.id);
  }

  getRunningTaskInfo(taskId: string): { kind: BackgroundTask["kind"]; commandLine: string } | null {
    const task = this.tasks.get(taskId);
    if (task?.status !== "running") return null;
    return { kind: task.kind, commandLine: task.command ?? "" };
  }

  runningShellCommands(): string[] {
    const cmds: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.kind === "shell" && task.command?.trim()) {
        cmds.push(task.command.trim());
      }
    }
    return cmds;
  }

  markStopped(taskId: string, summary: string): void {
    if (this.endTask(taskId, "stopped", summary, "", Date.now())) {
      this.markDirtyOrEmit();
    }
  }

  markAllStopped(summary: string, endedAt = Date.now()): void {
    let changed = false;
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === "running") {
        changed = this.endTask(id, "stopped", summary, "", endedAt) || changed;
      }
    }
    if (changed) this.markDirtyOrEmit();
  }

  observeAcpToolUpdate(update: AgyRecord | undefined): void {
    if (!update) return;
    const callId = firstNonEmpty(strVal(update, "toolCallId"), strVal(update, "id"));
    const name = firstNonEmpty(strVal(update, "name"), strVal(update, "toolName"));
    const args = mapVal(update, "args") ?? mapVal(update, "rawInput");
    const cmdLine = firstNonEmpty(strVal(args, "CommandLine"), strVal(args, "command")).trim();
    if (callId && name === "run_command" && cmdLine) {
      this.acpCallsByCmd.set(cmdLine, callId);
    }
  }

  observeStep(step: AgyTranscriptStep): void {
    if (this.applyStep(step)) this.markDirtyOrEmit();
  }

  observeMessageFile(msg: AgyMessageFile): void {
    const toolCall = msg.sourceMetadata?.tool?.toolCall;
    const changed = this.applyMessage(
      msg.sender ?? "",
      msg.content ?? "",
      msg.timestamp,
      toolCall?.id ?? "",
      toolCall?.argumentsJson ?? "",
    );
    if (changed) this.markDirtyOrEmit();
  }

  /**
   * Reconciles running `task-<N>` entries against `.system_generated/steps/<N>/output.txt`.
   * Closes early-cancelled conditional `schedule` timers (which emit no message file) and
   * any completed/killed task whose step output header is already written.
   */
  reconcileStepOutputs(): void {
    if (!this.appDataDir || !this.sessionId || !isSafeBackgroundTaskId(this.sessionId)) return;
    const stepsRoot = join(this.appDataDir, "brain", this.sessionId, ".system_generated", "steps");
    let changed = false;
    for (const task of this.tasks.values()) {
      if (task.status !== "running") continue;
      const stepNum = extractTaskStepNumber(task.id);
      if (!stepNum) continue;
      const header = readBoundedStepHeader(join(stepsRoot, stepNum, "output.txt"));
      if (!header) continue;
      const result = classifyStepOutputFile(header.content, task.kind, task.isRecurring);
      if (result.terminal) {
        changed =
          this.endTask(task.id, result.status, result.summary, "", header.mtimeMs) || changed;
      }
    }
    if (changed) this.markDirtyOrEmit();
  }

  snapshot(): BackgroundTask[] {
    return pruneAndFormatAgySnapshot(this.tasks, this.agentId, MAX_ENDED_TASKS, (t) =>
      this.resolveOutputFile(t),
    );
  }

  async readOutput(taskId: string): Promise<BackgroundTaskOutput> {
    const task = this.tasks.get(taskId);
    if (!task) throw new BackgroundTaskNotFoundError();
    const outputFile = this.resolveOutputFile(task);
    const tasksRoot = this.allowedTasksDir();
    if (!outputFile || !tasksRoot) throw new BackgroundTaskNotFoundError();
    return readBoundedTaskOutputFile(outputFile, { allowedRoots: [tasksRoot] });
  }

  private allowedTasksDir(): string {
    if (!this.appDataDir || !this.sessionId || !isSafeBackgroundTaskId(this.sessionId)) return "";
    return join(this.appDataDir, "brain", this.sessionId, ".system_generated", "tasks");
  }

  private resolveOutputFile(task: InternalAgyTask): string {
    if (task.outputFile) return task.outputFile;
    const tasksDir = this.allowedTasksDir();
    if (!tasksDir || task.kind !== "shell" || !isSafeBackgroundTaskId(task.id)) return "";
    return join(tasksDir, `${task.id}.log`);
  }

  private markDirtyOrEmit(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.reportFn(this.sessionKey, this.snapshot());
  }

  private applyStep(step: AgyTranscriptStep): boolean {
    const stepTime = parseAgyTimestampMs(step.created_at);
    const content = step.content ?? "";

    if (step.type === "PLANNER_RESPONSE") {
      this.pendingTools = buildPendingToolMetas(step.tool_calls, this.acpCallsByCmd);
      return content.includes("<SYSTEM_MESSAGE>")
        ? this.applySystemMessageText(content, stepTime)
        : false;
    }
    if (step.type === "GENERIC") {
      const meta = this.pendingTools.shift() ?? EMPTY_TOOL_META;
      return this.applyGenericStep(content, meta, stepTime);
    }
    if (step.type === "SYSTEM_MESSAGE") {
      return this.applySystemMessageText(content, stepTime);
    }
    return false;
  }

  private applyGenericStep(content: string, meta: PendingToolMeta, stepTime: number): boolean {
    let changed = false;
    const startedMatch = BG_TASK_STARTED_RE.exec(content);
    if (startedMatch?.[1]) {
      const taskId = normalizeAgyTaskId(startedMatch[1]);
      const kind: BackgroundTask["kind"] = meta.kind ?? "shell";
      const cmdLine =
        meta.commandLine ||
        (kind === "shell" ? (BG_TASK_DESC_RE.exec(content)?.[1]?.trim() ?? "") : "");
      const logMatch = BG_TASK_LOG_RE.exec(content);
      let outputFile = logMatch?.[1] ? fileUriToLocalPath(logMatch[1]) : "";
      if (!outputFile && kind === "shell" && isSafeBackgroundTaskId(taskId)) {
        const tasksDir = this.allowedTasksDir();
        if (tasksDir) outputFile = join(tasksDir, `${taskId}.log`);
      }
      const callId = meta.toolCallId || (cmdLine ? (this.acpCallsByCmd.get(cmdLine) ?? "") : "");
      changed =
        this.startTask(
          taskId,
          kind,
          meta.description || cmdLine,
          callId,
          outputFile,
          cmdLine,
          stepTime,
          meta.isRecurring,
        ) || changed;
    }

    if (content.includes(SUBAGENT_LEAD_TEXT)) {
      for (const subId of extractSpawnedSubagentIds(content)) {
        const desc = meta.description || `Subagent ${subId.slice(0, 8)}`;
        changed =
          this.startTask(subId, "agent", desc, meta.toolCallId, "", "", stepTime, false) || changed;
      }
    }

    const killedMatch = BG_TASK_KILLED_RE.exec(content);
    if (killedMatch?.[1]) {
      changed =
        this.endTask(
          normalizeAgyTaskId(killedMatch[1]),
          "stopped",
          "Task was canceled.",
          "",
          stepTime,
        ) || changed;
    }

    const statusMatch = BG_TASK_STATUS_RE.exec(content);
    const terminalStatus = statusMatch?.[2] ? parseTerminalStatusWord(statusMatch[2]) : null;
    if (statusMatch?.[1] && terminalStatus) {
      changed =
        this.endTask(normalizeAgyTaskId(statusMatch[1]), terminalStatus, "", "", stepTime) ||
        changed;
    }

    if (isNoRunningTasksOutput(content)) {
      for (const [id, task] of this.tasks.entries()) {
        if (task.status === "running") {
          changed = this.endTask(id, "stopped", "", "", stepTime) || changed;
        }
      }
    }

    if (content.includes("<SYSTEM_MESSAGE>")) {
      changed = this.applySystemMessageText(content, stepTime) || changed;
    }
    return changed;
  }

  private applySystemMessageText(content: string, fallbackTime: number): boolean {
    const blocks = extractSystemMessageBlocks(content);
    const list = blocks.length > 0 ? blocks : [content];
    let changed = false;
    for (const block of list) {
      const parsed = parseSystemMessageHeader(block);
      if (!parsed) continue;
      const endedAt = parseAgyTimestampMs(parsed.timestamp, fallbackTime);
      changed =
        this.applyMessage(parsed.sender, parsed.content, new Date(endedAt).toISOString(), "", "") ||
        changed;
    }
    return changed;
  }

  private applyMessage(
    sender: string,
    content: string,
    timestamp: string | undefined,
    toolCallId: string,
    argsJson: string,
  ): boolean {
    const endedAt = parseAgyTimestampMs(timestamp);
    if (
      sender === "system" &&
      content.includes("All your subagents and background tasks have been stopped")
    ) {
      let changed = false;
      for (const [id, task] of this.tasks.entries()) {
        if (task.status === "running") {
          changed =
            this.endTask(id, "stopped", "Stopped due to server restart.", "", endedAt) || changed;
        }
      }
      return changed;
    }

    const taskId = normalizeAgyTaskId(sender);
    if (!taskId) return false;
    const classification = classifyAgyMessage(content);
    if (!classification.terminal) return false;

    if (!this.tasks.has(taskId) && taskId.startsWith("task-")) {
      const { cmdLine, desc } = parseBackfillToolArgs(argsJson);
      if (desc || toolCallId) {
        this.startTask(taskId, "shell", desc, toolCallId, "", cmdLine, endedAt, false);
      }
    }

    const logMatch = MSG_LOG_RE.exec(content);
    const outputFile = logMatch?.[1] ? fileUriToLocalPath(logMatch[1]) : "";
    return this.endTask(taskId, classification.status, classification.summary, outputFile, endedAt);
  }

  private startTask(
    taskId: string,
    kind: BackgroundTask["kind"],
    description: string,
    toolCallId: string,
    outputFile: string,
    commandLine: string,
    startedAt: number,
    isRecurring: boolean,
  ): boolean {
    if (!taskId) return false;
    let task = this.tasks.get(taskId);
    const created = !task;
    if (!task) {
      task = {
        id: taskId,
        agentId: this.agentId,
        kind,
        status: "running",
        startedAt: startedAt || Date.now(),
        endedAt: null,
        isRecurring,
      };
      this.tasks.set(taskId, task);
    }
    let changed = created;
    if (!task.description && description) {
      task.description = description;
      changed = true;
    }
    if (!task.command && commandLine) {
      task.command = commandLine;
      changed = true;
    }
    if (!task.toolCallId && toolCallId) {
      task.toolCallId = toolCallId;
      changed = true;
    }
    if (!task.outputFile && outputFile) {
      task.outputFile = outputFile;
      changed = true;
    }
    if (isRecurring) task.isRecurring = true;
    return changed;
  }

  private endTask(
    taskId: string,
    status: "completed" | "failed" | "stopped",
    summary: string,
    outputFile: string,
    endedAt: number,
  ): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    let changed = false;
    if (task.status === "running") {
      task.status = status;
      task.endedAt = endedAt || Date.now();
      changed = true;
    }
    if (summary && !task.summary) {
      task.summary = summary;
      changed = true;
    }
    if (outputFile && !task.outputFile) {
      task.outputFile = outputFile;
      changed = true;
    }
    return changed;
  }
}
