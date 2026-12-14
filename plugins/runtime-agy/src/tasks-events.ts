import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { BackgroundTask } from "@agentx/protocol";
import {
  type AgyTranscriptToolCall,
  normalizeTranscriptToolArgs,
  stringArg,
} from "./tasks-parse.ts";

const STEP_OUTPUT_HEADER_MAX_BYTES = 4096;

export interface PendingToolMeta {
  toolCallId: string;
  name: string;
  description: string;
  commandLine: string;
  kind?: BackgroundTask["kind"];
  isRecurring: boolean;
}

export const EMPTY_TOOL_META: PendingToolMeta = {
  toolCallId: "",
  name: "",
  description: "",
  commandLine: "",
  isRecurring: false,
};

export function buildPendingToolMetas(
  toolCalls: readonly AgyTranscriptToolCall[] | undefined,
  acpCallsByCmd: ReadonlyMap<string, string>,
): PendingToolMeta[] {
  const out: PendingToolMeta[] = [];
  for (const tc of toolCalls ?? []) {
    const args = normalizeTranscriptToolArgs(tc.args);
    const name = (tc.name ?? "").trim();
    const meta: PendingToolMeta = {
      toolCallId: (tc.id ?? "").trim(),
      name,
      description: "",
      commandLine: "",
      isRecurring: false,
    };
    if (name === "run_command") {
      meta.commandLine = stringArg(args, "CommandLine");
      meta.description = stringArg(args, "toolSummary") || meta.commandLine;
      meta.kind = "shell";
      if (!meta.toolCallId && meta.commandLine) {
        meta.toolCallId = acpCallsByCmd.get(meta.commandLine) ?? "";
      }
    } else if (name === "schedule") {
      const prompt = stringArg(args, "Prompt");
      const cronExpr = stringArg(args, "CronExpression");
      meta.description = prompt || cronExpr || "Scheduled task";
      meta.kind = "monitor";
      meta.isRecurring = Boolean(cronExpr);
    } else if (name === "invoke_subagent") {
      const role = stringArg(args, "Role");
      const typeName = stringArg(args, "TypeName");
      meta.description =
        role && typeName ? `${role} (${typeName})` : role || typeName || "Subagent";
      meta.kind = "agent";
    }
    out.push(meta);
  }
  return out;
}

export function readBoundedStepHeader(
  filePath: string,
): { content: string; mtimeMs: number } | null {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const toRead = Math.min(st.size, STEP_OUTPUT_HEADER_MAX_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const n = readSync(fd, buf, 0, toRead, 0);
    if (n <= 0) return null;
    return { content: buf.subarray(0, n).toString("utf8"), mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function parseBackfillToolArgs(argsJson: string): { cmdLine: string; desc: string } {
  if (!argsJson) return { cmdLine: "", desc: "" };
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    const cmdLine = stringArg(parsed, "CommandLine");
    const desc = stringArg(parsed, "toolSummary") || cmdLine;
    return { cmdLine, desc };
  } catch {
    return { cmdLine: "", desc: "" };
  }
}

export function parseTerminalStatusWord(raw: string): "completed" | "failed" | "stopped" | null {
  const st = raw.trim().toUpperCase();
  if (st === "DONE" || st === "COMPLETED") return "completed";
  if (st === "FAILED" || st === "ERROR") return "failed";
  if (st === "KILLED" || st === "CANCELED" || st === "CANCELLED" || st === "STOPPED") {
    return "stopped";
  }
  return null;
}

export interface InternalAgyTask {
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
  isRecurring: boolean;
}

export function pruneAndFormatAgySnapshot(
  tasks: Map<string, InternalAgyTask>,
  agentId: string,
  maxEnded: number,
  resolveOutputFile: (task: InternalAgyTask) => string,
): BackgroundTask[] {
  const ended: InternalAgyTask[] = [];
  for (const task of tasks.values()) {
    if (task.status !== "running") ended.push(task);
  }
  if (ended.length > maxEnded) {
    ended.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (const stale of ended.slice(maxEnded)) {
      tasks.delete(stale.id);
    }
  }
  const out: BackgroundTask[] = [];
  for (const task of tasks.values()) {
    out.push({
      id: task.id,
      agentId,
      kind: task.kind,
      description: task.description,
      command: task.command,
      toolCallId: task.toolCallId,
      status: task.status,
      summary: task.summary,
      hasOutput: Boolean(resolveOutputFile(task)),
      startedAt: task.startedAt,
      endedAt: task.endedAt,
    });
  }
  return out.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}
