import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BackgroundTask } from "@agentx/plugin-sdk";

const MAX_CLAUDE_PROJECT_DIR_LEN = 200;
const OUTPUT_FILE_RE = /Output is being written to:\s*(\S+)/;
const TRAILING_PUNCT_RE = /[.,;:!?)}\]]+$/;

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

export function isClaudeTerminalTaskStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status.toLowerCase());
}

export function normalizeClaudeTerminalStatus(status: string): BackgroundTask["status"] {
  const lower = status.toLowerCase();
  if (lower === "completed") return "completed";
  if (lower === "failed" || lower === "error" || lower === "timeout") return "failed";
  return "stopped";
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

export function str(obj: Record<string, unknown> | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" ? v : "";
}

export function extractToolResultText(content: unknown): string {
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
 * Mirrors Claude Code's per-workspace directory sanitization:
 * - Replaces every non-alphanumeric character with `-`.
 * - For sanitized paths longer than 200 chars, truncates to 200 chars and appends
 *   `-<base36(abs(javaStringHash(rawPath)))>` (verified against Claude Code CLI 2.1.346).
 */
export function claudeSanitizeWorkspacePath(workspacePath: string): string {
  const sanitized = workspacePath.replace(/[^a-zA-Z0-9]/g, "-");
  if (sanitized.length <= MAX_CLAUDE_PROJECT_DIR_LEN) {
    return sanitized;
  }
  let h = 0;
  for (let i = 0; i < workspacePath.length; i++) {
    h = ((h << 5) - h + workspacePath.charCodeAt(i)) | 0;
  }
  return `${sanitized.slice(0, MAX_CLAUDE_PROJECT_DIR_LEN)}-${Math.abs(h).toString(36)}`;
}

function resolveClaudeTmpDir(env?: Record<string, string>): string {
  // Match ProcessPool's exact child-process env merge: `{ ...process.env, ...req.env }`.
  const merged = env ? { ...process.env, ...env } : process.env;
  return merged.CLAUDE_CODE_TMPDIR?.trim() || merged.TMPDIR?.trim() || "/tmp";
}

/**
 * Returns the canonical Claude Code task output base directory for a single workspace path:
 * `<CLAUDE_CODE_TMPDIR|TMPDIR|/tmp>/claude-<uid>/<sanitized workspace>`.
 */
export function claudeTaskOutputBase(workspacePath: string, env?: Record<string, string>): string {
  const trimmed = workspacePath.trim();
  if (!trimmed) return "";
  const tmp = resolveClaudeTmpDir(env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmp, `claude-${uid}`, claudeSanitizeWorkspacePath(trimmed));
}

/**
 * Returns the strict set of allowed Claude Code task output base directories for `workspacePath`,
 * prioritizing its resolved `realpath` (matching Claude Code's cwd resolution) alongside the
 * configured path. Never widens to the shared `claude-<uid>` parent directory.
 */
export function claudeTaskOutputBases(
  workspacePath: string,
  env?: Record<string, string>,
): string[] {
  const trimmed = workspacePath.trim();
  if (!trimmed) return [];
  const tmp = resolveClaudeTmpDir(env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const uidDir = join(tmp, `claude-${uid}`);

  const candidates = new Set<string>();
  try {
    candidates.add(realpathSync(trimmed));
  } catch {
    // Workspace may not exist yet on disk.
  }
  candidates.add(resolve(trimmed));
  candidates.add(trimmed);

  const roots = new Set<string>();
  for (const ws of candidates) {
    roots.add(join(uidDir, claudeSanitizeWorkspacePath(ws)));
  }
  return Array.from(roots);
}

/**
 * Extracts a task output file path from Claude's `tool_result` text, stripping any trailing
 * sentence punctuation (e.g. `"Output is being written to: .../t.output. You will be notified"`).
 */
export function extractTaskOutputPathFromText(text: string): string {
  const match = text.match(OUTPUT_FILE_RE);
  if (!match?.[1]) return "";
  return match[1].replace(TRAILING_PUNCT_RE, "");
}
