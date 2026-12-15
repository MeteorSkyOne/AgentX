import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackgroundTask } from "@agentx/protocol";

export interface AgyTranscriptToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface AgyTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  thinking?: string;
  tool_calls?: AgyTranscriptToolCall[];
}

export interface AgyMessageFile {
  id?: string;
  sender?: string;
  priority?: string;
  timestamp?: string;
  content?: string;
  sourceMetadata?: {
    tool?: {
      toolCall?: {
        id?: string;
        name?: string;
        argumentsJson?: string;
      };
    };
  };
}

export type AgyMessageClassification =
  | { terminal: false }
  | { terminal: true; status: "completed" | "failed" | "stopped"; summary: string };

export const BG_TASK_STARTED_RE =
  /^Tool is running as a background task with task id:\s*(\S+)\s*$/m;
export const BG_TASK_DESC_RE = /^Task Description:\s*(.+?)\s*$/m;
export const BG_TASK_LOG_RE = /^Task logs are available at:\s*(\S+)\s*$/m;
export const BG_TASK_KILLED_RE = /^Task\s+"([^"]+)"\s+(?:killed|canceled|cancelled|stopped)/m;
export const BG_TASK_STATUS_RE = /^Task:\s*(\S+)\s*\nStatus:\s*(\S+)/m;
export const MSG_LOG_RE = /^Log:\s*(\S+)\s*$/m;
export const SUBAGENT_LEAD_TEXT = "Created the following subagent";

const SYS_MSG_HEADER_RE =
  /\[Message\]\s+timestamp=(\S+)\s+sender=(\S+)\s+priority=(\S+)\s+content=([\s\S]*)$/;
const EXIT_CODE_LINE_RE = /^Command exited with code (-?\d+)\./m;
const STILL_RUNNING_RE = /^Background command is still running after\b/m;
const TIMER_CANCELLED_EARLY_RE = /^Timer cancell?ed early:/im;
const TERMINATED_OR_CANCELED_RE = /^Command was terminated by signal or cancell?ed\./im;
const SINGLE_DURATION_LINE_RE = /^Duration:\s*\S+$/;
const TASK_STEP_ID_RE = /^task-(\d+)$/;

export function normalizeAgyTaskId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "user" || trimmed === "system") return "";
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
}

export function extractTaskStepNumber(taskId: string): string | null {
  const match = TASK_STEP_ID_RE.exec(taskId.trim());
  return match?.[1] ?? null;
}

export function fileUriToLocalPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.slice("file://".length);
    }
  }
  return trimmed;
}

export function parseAgyTimestampMs(raw: string | undefined, fallbackMs = Date.now()): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallbackMs;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

export function normalizeTranscriptToolArgs(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!args) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (typeof parsed === "string") {
            out[k] = parsed;
            continue;
          }
        } catch {
          // keep original string
        }
      }
    }
    out[k] = v;
  }
  return out;
}

export function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Extracts real `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` bodies while remaining immune to
 * unclosed literal `<SYSTEM_MESSAGE>` mentions in Antigravity's prose preamble
 * (e.g. `"The following is a <SYSTEM_MESSAGE> not actually sent by the user..."`).
 */
export function extractSystemMessageBlocks(text: string): string[] {
  const openTag = "<SYSTEM_MESSAGE>";
  const closeTag = "</SYSTEM_MESSAGE>";
  const out: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const closeIdx = text.indexOf(closeTag, cursor);
    if (closeIdx < 0) {
      const tailOpen = text.lastIndexOf(openTag);
      if (tailOpen >= cursor) {
        const inner = text.slice(tailOpen + openTag.length).trim();
        if (inner?.includes("[Message]")) {
          out.push(inner);
        }
      }
      break;
    }
    const openIdx = text.lastIndexOf(openTag, closeIdx - 1);
    if (openIdx >= cursor) {
      const inner = text.slice(openIdx + openTag.length, closeIdx).trim();
      if (inner) out.push(inner);
    }
    cursor = closeIdx + closeTag.length;
  }

  return out;
}

export function parseSystemMessageHeader(
  block: string,
): { timestamp: string; sender: string; priority: string; content: string } | null {
  const match = SYS_MSG_HEADER_RE.exec(block.trim());
  if (!match) return null;
  const timestamp = match[1] ?? "";
  const sender = match[2] ?? "";
  const priority = match[3] ?? "";
  const content = match[4] ?? "";
  if (!sender) return null;
  return { timestamp, sender, priority, content };
}

/**
 * Classifies an Antigravity task notification message (from `messages/*.json` or `<SYSTEM_MESSAGE>`).
 * Explicitly keeps recurring cron ticks and `NotificationTimeoutSeconds` progress heartbeats running.
 */
export function classifyAgyMessage(content: string): AgyMessageClassification {
  if (content.includes("Next scheduled fire time:")) {
    return { terminal: false };
  }
  if (STILL_RUNNING_RE.test(content)) {
    return { terminal: false };
  }
  if (content.includes("was canceled") || content.includes("was cancelled")) {
    return { terminal: true, status: "stopped", summary: "Task was canceled." };
  }
  if (/Timer cancell?ed early/i.test(content)) {
    return { terminal: true, status: "stopped", summary: "Timer cancelled early." };
  }
  const exitMatch = EXIT_CODE_LINE_RE.exec(content);
  if (exitMatch) {
    const code = exitMatch[1] ?? "0";
    if (code === "0") return { terminal: true, status: "completed", summary: "" };
    return { terminal: true, status: "failed", summary: `Command exited with code ${code}.` };
  }
  if (/terminated by (?:a )?signal/i.test(content)) {
    return { terminal: true, status: "failed", summary: "Command was terminated by a signal." };
  }
  if (content.includes("failed with error")) {
    return { terminal: true, status: "failed", summary: "" };
  }
  return { terminal: true, status: "completed", summary: "" };
}

/**
 * Classifies `.system_generated/steps/<N>/output.txt` written by Antigravity when a background
 * step terminates (including conditional timers cancelled early without emitting a message file).
 * Inspects only the structured header before `\n\nCommand output:` so command stdout cannot spoof state.
 */
export function classifyStepOutputFile(
  rawContent: string,
  kind: BackgroundTask["kind"],
  isRecurring: boolean,
): AgyMessageClassification {
  const bodyMarker = rawContent.indexOf("\n\nCommand output:");
  const header = (bodyMarker >= 0 ? rawContent.slice(0, bodyMarker) : rawContent.slice(0, 1024))
    .replace(/\r\n/g, "\n")
    .trim();
  if (!header) return { terminal: false };

  if (header.includes("Next scheduled fire time:")) {
    return { terminal: false };
  }
  if (TIMER_CANCELLED_EARLY_RE.test(header)) {
    return { terminal: true, status: "stopped", summary: "Timer cancelled early." };
  }
  if (TERMINATED_OR_CANCELED_RE.test(header)) {
    return { terminal: true, status: "stopped", summary: "Task was canceled." };
  }
  const exitMatch = EXIT_CODE_LINE_RE.exec(header);
  if (exitMatch) {
    const code = exitMatch[1] ?? "0";
    if (code === "0") return { terminal: true, status: "completed", summary: "" };
    return { terminal: true, status: "failed", summary: `Command exited with code ${code}.` };
  }
  if (/terminated by (?:a )?signal/i.test(header)) {
    return { terminal: true, status: "failed", summary: "Command was terminated by a signal." };
  }
  if (/failed with error/i.test(header)) {
    return { terminal: true, status: "failed", summary: "" };
  }
  if (kind === "monitor" && !isRecurring) {
    const lines = header.split("\n").map((l) => l.trim());
    if (lines.length === 1 && SINGLE_DURATION_LINE_RE.test(lines[0] ?? "")) {
      return { terminal: true, status: "completed", summary: "" };
    }
  }
  return { terminal: false };
}

export function isNoRunningTasksOutput(content: string): boolean {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let idx = 0;
  while (idx < lines.length) {
    const trimmed = (lines[idx] ?? "").trim();
    if (trimmed.startsWith("Created At: ") || trimmed.startsWith("Completed At: ")) {
      idx += 1;
      continue;
    }
    break;
  }
  return lines.slice(idx).join("\n").trim() === "No background tasks are currently running.";
}

export function extractSpawnedSubagentIds(content: string): string[] {
  const lead = content.indexOf(SUBAGENT_LEAD_TEXT);
  if (lead < 0) return [];
  const rest = content.slice(lead);
  const openObj = rest.indexOf("{");
  const openArr = rest.indexOf("[");
  const start =
    openObj >= 0 && openArr >= 0 ? Math.min(openObj, openArr) : Math.max(openObj, openArr);
  if (start < 0) return [];

  const candidate = rest.slice(start).trim();
  const parsed = tryParseLeadingJson(candidate);
  if (!parsed || typeof parsed !== "object") return [];

  const ids: string[] = [];
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const convId = (item as Record<string, unknown>).conversationId;
    if (typeof convId === "string" && convId.trim()) {
      ids.push(convId.trim());
    }
  }
  return ids;
}

function tryParseLeadingJson(text: string): unknown {
  const openChar = text[0];
  const closeChar = openChar === "{" ? "}" : openChar === "[" ? "]" : "";
  if (!closeChar) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(0, i + 1)) as unknown;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function flagValue(args: readonly string[], names: readonly string[]): string {
  let found = "";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    for (const name of names) {
      if (arg.startsWith(`${name}=`)) {
        found = arg.slice(name.length + 1).trim();
      } else if (arg === name && i + 1 < args.length) {
        found = (args[i + 1] ?? "").trim();
        i += 1;
      }
    }
  }
  return found;
}

export function resolveAgyAppDataDir(
  env: Record<string, string | undefined>,
  extraArgs: readonly string[],
  explicitDir?: string,
): string {
  const explicit = (explicitDir ?? "").trim();
  if (explicit) return resolve(explicit);

  const home = (env.HOME ?? process.env.HOME ?? homedir()).trim();
  const geminiFlag = flagValue(extraArgs, ["--gemini-dir", "--gemini_dir"]) || ".gemini";
  const geminiDir = isAbsolute(geminiFlag) ? geminiFlag : join(home, geminiFlag);
  const appDataFlag =
    flagValue(extraArgs, ["--app-data-dir", "--app_data_dir"]) || "antigravity-cli";
  const appDataDir = isAbsolute(appDataFlag) ? appDataFlag : join(geminiDir, appDataFlag);
  return resolve(appDataDir);
}
