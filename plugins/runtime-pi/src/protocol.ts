import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  type AgentPlan,
  type RuntimeAttachment,
  type RuntimeInput,
  type RuntimeInputRequest,
  renderRuntimePromptWithAttachments,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import {
  arrVal,
  type PiRecord,
  splitModelThinking,
  strVal,
  thinkingLevelForEffort,
} from "./model.ts";

export interface PiRuntimeOptions {
  command?: string;
  prefixArgs?: string[];
  extraArgs?: string[];
  env?: Record<string, string>;
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  startupTimeoutMs?: number;
  statsTimeoutMs?: number;
  steerTimeoutMs?: number;
  sessionDir?: string;
  agentDir?: string;
  extensionDir?: string;
  appendSystemPrompt?: string;
  tools?: string[];
  excludeTools?: string[];
  projectTrust?: "approve" | "no-approve" | "";
  noExtensions?: boolean;
  noSkills?: boolean;
  noMcp?: boolean;
  offline?: boolean;
  subagentForeground?: boolean;
}

export interface PiModeState {
  plan: boolean;
  yolo: boolean;
}

const WORKSPACE_ENVELOPE_RE = /^piw:([0-9a-f]{8}):(.+)$/;
const LEGACY_WORKSPACE_SCOPED_RE = /^agentx-w([0-9a-f]{8})-/;

export function piWorkspaceTag(workspacePath: string): string {
  const normalized = workspacePath.trim() ? resolve(workspacePath.trim()) : "";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 8);
}

/**
 * Wraps any raw pi session ID (whether AgentX-generated or native UUID from `new_session`)
 * with the current workspace hash so persisted provider session IDs never leak across workspaces.
 */
export function encodePiProviderSessionId(rawSessionId: string, workspacePath?: string): string {
  const trimmed = rawSessionId.trim();
  if (!trimmed) return "";
  const match = WORKSPACE_ENVELOPE_RE.exec(trimmed);
  const raw = match?.[2]?.trim() ?? trimmed;
  if (!raw) return "";
  if (workspacePath === undefined) return raw;
  return `piw:${piWorkspaceTag(workspacePath)}:${raw}`;
}

/**
 * Validates a persisted provider session ID against `workspacePath` and returns the raw
 * pi session ID to pass to `--session-id`, or `""` when switching workspaces / invalid.
 */
export function usablePreviousPiSessionId(id: string | undefined, workspacePath?: string): string {
  const trimmed = (id ?? "").trim();
  if (!trimmed || trimmed.startsWith("pi:")) return "";
  const envMatch = WORKSPACE_ENVELOPE_RE.exec(trimmed);
  if (envMatch) {
    const tag = envMatch[1];
    const raw = envMatch[2]?.trim() ?? "";
    if (!raw) return "";
    if (workspacePath !== undefined && tag !== piWorkspaceTag(workspacePath)) {
      return "";
    }
    return raw;
  }
  if (workspacePath !== undefined) {
    const legacyMatch = LEGACY_WORKSPACE_SCOPED_RE.exec(trimmed);
    if (legacyMatch && legacyMatch[1] !== piWorkspaceTag(workspacePath)) {
      return "";
    }
  }
  return trimmed;
}

export function newPiSessionId(): string {
  return `agentx-${randomBytes(12).toString("hex")}`;
}

export function joinPiPrompts(...prompts: Array<string | undefined>): string {
  const parts: string[] = [];
  for (const p of prompts) {
    const trimmed = (p ?? "").trim();
    if (trimmed) parts.push(trimmed);
  }
  return parts.join("\n\n");
}

export function buildPiArgs(
  req: StartSessionRequest,
  sessionId: string,
  options: PiRuntimeOptions = {},
  extensionPath = "",
): string[] {
  const args: string[] = [...(options.prefixArgs ?? []), "--mode", "rpc"];

  const agentDir = options.agentDir?.trim();
  if (agentDir) args.push("--agent-dir", agentDir);

  const sessionDir = options.sessionDir?.trim();
  if (sessionDir) args.push("--session-dir", sessionDir);

  if (sessionId) args.push("--session-id", sessionId);

  const { model, thinking: modelThinking } = splitModelThinking(req.model);
  if (model) args.push("--model", model);

  const level = thinkingLevelForEffort(req.effort, modelThinking);
  if (level) args.push("--thinking", level);

  if (req.systemPromptMode === "replace" && req.systemPrompt.trim()) {
    args.push("--system-prompt", req.systemPrompt.trim());
  }
  const appended = joinPiPrompts(
    options.appendSystemPrompt,
    req.systemPromptMode !== "replace" ? req.systemPrompt : "",
  );
  if (appended) args.push("--append-system-prompt", appended);

  if (options.tools?.length) {
    args.push("--tools", options.tools.join(","));
  }
  const exclude = ["subagents_enable", ...(options.excludeTools ?? [])];
  args.push("--exclude-tools", exclude.join(","));

  if (options.projectTrust === "approve") args.push("--approve");
  else if (options.projectTrust === "no-approve") args.push("--no-approve");

  if (options.noExtensions) args.push("--no-extensions");
  if (extensionPath) args.push("-e", extensionPath);
  if (options.noSkills) args.push("--no-skills");
  if (options.noMcp) args.push("--no-mcp");
  if (options.offline) args.push("--offline");

  if (options.extraArgs?.length) {
    args.push(...options.extraArgs);
  }
  return args;
}

export function computePiSignature(
  req: StartSessionRequest,
  options: PiRuntimeOptions = {},
  extensionPath = "",
): string {
  const mergedEnv = { ...(options.env ?? {}), ...req.env };
  const payload = JSON.stringify({
    command: options.command ?? "pi",
    prefixArgs: options.prefixArgs ?? [],
    extraArgs: options.extraArgs ?? [],
    workspacePath: req.workspacePath,
    sessionDir: options.sessionDir ?? "",
    agentDir: options.agentDir ?? "",
    extensionPath,
    systemPromptMode: req.systemPromptMode,
    systemPrompt: req.systemPrompt.trim(),
    appendSystemPrompt: (options.appendSystemPrompt ?? "").trim(),
    tools: options.tools ?? [],
    excludeTools: options.excludeTools ?? [],
    projectTrust: options.projectTrust ?? "",
    noExtensions: Boolean(options.noExtensions),
    noSkills: Boolean(options.noSkills),
    noMcp: Boolean(options.noMcp),
    offline: Boolean(options.offline),
    env: Object.entries(mergedEnv).sort(([a], [b]) => a.localeCompare(b)),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function renderPiPrompt(input: RuntimeInput): string {
  if (input.attachments.length > 0 && input.prompt.trim() === "") {
    return renderRuntimePromptWithAttachments(input);
  }
  const nonImage = input.attachments.filter((att) => att.kind !== "image");
  return renderRuntimePromptWithAttachments({ ...input, attachments: nonImage });
}

export function parseCompactPrompt(prompt: string): { isCompact: boolean; instructions: string } {
  const trimmed = prompt.trim();
  const lower = trimmed.toLowerCase();
  if (lower !== "/compact" && !lower.startsWith("/compact ")) {
    return { isCompact: false, instructions: "" };
  }
  return { isCompact: true, instructions: trimmed.slice("/compact".length).trim() };
}

export function formatModeCommand(mode: PiModeState): string {
  return `/agentx-mode plan=${mode.plan ? "on" : "off"} yolo=${mode.yolo ? "on" : "off"}`;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export function buildPiImageContents(attachments: RuntimeAttachment[]): PiRecord[] {
  const images: PiRecord[] = [];
  for (const att of attachments) {
    if (att.kind !== "image" || !att.localPath) continue;
    try {
      const data = readFileSync(att.localPath);
      const mimeType =
        att.contentType.trim() || MIME_BY_EXT[extname(att.localPath).toLowerCase()] || "image/png";
      images.push({
        type: "image",
        data: data.toString("base64"),
        mimeType,
      });
    } catch {
      // Skip unreadable attachments rather than failing the whole turn
    }
  }
  return images;
}

export const DIALOG_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

export function parseExtensionUIQuestion(
  rec: PiRecord,
  questionId: string,
): { request: RuntimeInputRequest; requestId: string; method: string } | null {
  const method = strVal(rec, "method");
  if (!DIALOG_UI_METHODS.has(method)) return null;
  const requestId = strVal(rec, "id");

  let question = strVal(rec, "title").trim();
  const msg = strVal(rec, "message").trim();
  if (msg) {
    question = question ? `${question}\n\n${msg}` : msg;
  }
  if (!question) question = "The agent is requesting input";

  const options: RuntimeInputRequest["options"] = [];
  if (method === "select") {
    for (const raw of arrVal(rec, "options")) {
      if (typeof raw === "string" && raw) options.push({ label: raw });
    }
  } else if (method === "confirm") {
    options.push({ label: "Yes" }, { label: "No" });
  } else if (method === "input") {
    const placeholder = strVal(rec, "placeholder");
    if (placeholder) question += `\n\n(${placeholder})`;
  } else if (method === "editor") {
    const prefill = strVal(rec, "prefill");
    if (prefill) question += `\n\nCurrent text:\n${prefill}`;
  }

  return {
    request: { questionId, question, options },
    requestId,
    method,
  };
}

const AFFIRMATIVE_ANSWERS = new Set(["yes", "y", "true", "ok", "confirm", "allow"]);

export function buildExtensionUIResponse(
  requestId: string,
  method: string,
  answer: string,
): PiRecord {
  const trimmed = answer.trim();
  if (method === "confirm") {
    return {
      type: "extension_ui_response",
      id: requestId,
      confirmed: AFFIRMATIVE_ANSWERS.has(trimmed.toLowerCase()),
    };
  }
  if (!trimmed) {
    return { type: "extension_ui_response", id: requestId, cancelled: true };
  }
  return { type: "extension_ui_response", id: requestId, value: trimmed };
}

export function buildCancelledExtensionUIResponse(requestId: string): PiRecord {
  return { type: "extension_ui_response", id: requestId, cancelled: true };
}

export function planStateFromArgs(args: PiRecord | undefined): AgentPlan | undefined {
  if (!args) return undefined;
  const steps: AgentPlan["steps"] = [];
  for (const raw of arrVal(args, "plan")) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as PiRecord;
    const step = strVal(item, "step").trim();
    if (!step) continue;
    const norm = strVal(item, "status").trim().replaceAll("-", "_").toLowerCase();
    const status: AgentPlan["steps"][number]["status"] =
      norm === "completed" || norm === "done"
        ? "completed"
        : norm === "in_progress" || norm === "inprogress" || norm === "running"
          ? "in_progress"
          : "pending";
    steps.push({ step, status });
  }
  return {
    explanation: strVal(args, "explanation").trim(),
    steps,
  };
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const block = raw as PiRecord;
    if (strVal(block, "type") !== "text") continue;
    const text = strVal(block, "text");
    if (text) parts.push(text);
  }
  return parts.join("\n");
}
