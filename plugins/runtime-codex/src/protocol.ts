import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ProcessItem,
  type RuntimeInput,
  renderRuntimePromptWithAttachments,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { normalizeCodexType, strField } from "./parsers.ts";

export * from "./parsers.ts";

export interface CodexRuntimeOptions {
  command?: string;
  prefixArgs?: string[];
  extraArgs?: string[];
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  initializeTimeoutMs?: number;
  steerTimeoutMs?: number;
  goalContinuationGraceMs?: number;
}

export function resolveCodexInstructionsFile(req: StartSessionRequest): string {
  if (req.systemPromptMode !== "replace") return "";
  const trimmed = req.systemPrompt.trim();
  if (!trimmed) return "";
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  const path = join(tmpdir(), `agentx-codex-instructions-${hash}.txt`);
  try {
    writeFileSync(path, trimmed, "utf8");
    return path;
  } catch {
    return "";
  }
}

export function buildCodexArgs(
  req: StartSessionRequest,
  options: CodexRuntimeOptions = {},
): string[] {
  const args: string[] = [...(options.prefixArgs ?? []), "app-server", "--listen", "stdio://"];
  const instructionsPath = resolveCodexInstructionsFile(req);
  if (instructionsPath) {
    args.push("-c", `model_instructions_file=${JSON.stringify(instructionsPath)}`);
  }
  if (options.extraArgs?.length) {
    args.push(...options.extraArgs);
  }
  return args;
}

export function computeCodexSignature(
  req: StartSessionRequest,
  options: CodexRuntimeOptions = {},
): string {
  const replacePrompt = req.systemPromptMode === "replace" ? req.systemPrompt.trim() : "";
  const payload = JSON.stringify({
    command: options.command ?? "codex",
    prefixArgs: options.prefixArgs ?? [],
    extraArgs: options.extraArgs ?? [],
    workspacePath: req.workspacePath,
    replacePrompt,
    env: Object.entries(req.env).sort(([a], [b]) => a.localeCompare(b)),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function buildCodexUserInput(input: RuntimeInput): Array<Record<string, unknown>> {
  const promptText = renderRuntimePromptWithAttachments(input);
  const items: Array<Record<string, unknown>> = [{ type: "text", text: promptText }];
  for (const att of input.attachments) {
    if (att.kind === "image" && att.localPath) {
      items.push({ type: "localImage", path: att.localPath });
    }
  }
  return items;
}

export function buildCodexThreadParams(req: StartSessionRequest): Record<string, unknown> {
  const params: Record<string, unknown> = { cwd: req.workspacePath };
  const model = req.model.trim();
  if (model) params.model = model;
  if (req.yoloMode) {
    params.approvalPolicy = "never";
    params.sandbox = "danger-full-access";
  }
  return params;
}

export function buildCodexThreadResumeParams(
  req: StartSessionRequest,
  threadId: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = { threadId, cwd: req.workspacePath };
  const model = req.model.trim();
  if (model) params.model = model;
  if (req.yoloMode) {
    params.approvalPolicy = "never";
    params.sandbox = "danger-full-access";
  }
  return params;
}

// Codex discovers the run directory itself. The agent may have a separate
// configuration directory, including its identity and persistent instructions.
function agentInstructions(req: StartSessionRequest): string {
  const dir = req.instructionWorkspacePath?.trim();
  if (!dir || resolve(dir) === resolve(req.workspacePath)) return "";
  for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
    try {
      const text = readFileSync(join(dir, name), "utf8").trim();
      if (text) return text;
    } catch {
      // Missing or unreadable overrides fall back to the next file, as in v1.
    }
  }
  return "";
}

export function buildCodexTurnParams(
  req: StartSessionRequest,
  threadId: string,
  serverModel: string,
  input: RuntimeInput,
): Record<string, unknown> {
  const mode = req.permissionMode.trim().toLowerCase() === "plan" ? "plan" : "default";
  const effectiveModel = req.model.trim() || serverModel.trim();
  let effort = req.effort.trim();
  if (mode === "plan" && !effort) effort = "medium";

  const sandboxPolicy =
    mode === "plan"
      ? { type: "readOnly" }
      : req.yoloMode
        ? { type: "dangerFullAccess" }
        : { type: "workspaceWrite" };

  const appended = resolveCodexInstructionsFile(req) ? "" : req.systemPrompt.trim();
  const developerInstructions =
    [appended, agentInstructions(req)].filter(Boolean).join("\n\n") || null;

  const turnParams: Record<string, unknown> = {
    threadId,
    input: buildCodexUserInput(input),
    sandboxPolicy,
  };
  // CollaborationMode.settings.model is required and must never be an empty string.
  if (effectiveModel) {
    turnParams.collaborationMode = {
      mode,
      settings: {
        model: effectiveModel,
        developer_instructions: developerInstructions,
        reasoning_effort: effort || null,
      },
    };
  }
  if (req.model.trim()) turnParams.model = req.model.trim();
  if (req.effort.trim()) turnParams.effort = req.effort.trim();
  if (req.yoloMode) turnParams.approvalPolicy = "never";
  return turnParams;
}

const ACCEPT_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);
const REVIEW_APPROVAL_METHODS = new Set(["execCommandApproval", "applyPatchApproval"]);

/**
 * Builds schema-compliant approval responses for Codex app-server requests.
 * When `allow` is false (foreign thread, stale turnId, or active cancellation),
 * explicitly declines or grants empty permissions so stale/foreign operations never run.
 */
export function buildCodexApprovalResponse(
  method: string,
  params: Record<string, unknown> | undefined,
  allow: boolean,
): Record<string, unknown> | null {
  if (ACCEPT_APPROVAL_METHODS.has(method)) {
    return { decision: allow ? "accept" : "decline" };
  }
  if (REVIEW_APPROVAL_METHODS.has(method)) {
    return {
      decision: allow ? "approved" : { denied: { rejection: "Inactive or foreign turn" } },
    };
  }
  if (method === "item/permissions/requestApproval") {
    if (!allow) return { permissions: {} };
    const requested = (params?.permissions as Record<string, unknown> | undefined) ?? {};
    return { permissions: requested, scope: "turn" };
  }
  return null;
}

export function isForeignCodexMessage(
  params: Record<string, unknown> | undefined,
  threadId: string,
  activeTurnId: string,
): boolean {
  const p = params ?? {};
  const msgThreadId = strField(p, "threadId") || strField(p, "conversationId");
  if (msgThreadId && threadId && msgThreadId !== threadId) {
    return true;
  }
  const turnObj = p.turn as Record<string, unknown> | undefined;
  const msgTurnId = strField(p, "turnId") || strField(turnObj, "id");
  if (msgTurnId && activeTurnId && msgTurnId !== activeTurnId) {
    return true;
  }
  return false;
}

export function isStaleCodexThreadError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("thread not found") ||
    lower.includes("no thread found") ||
    lower.includes("no rollout found")
  );
}

export function isAgentMessageItem(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false;
  const t = normalizeCodexType(strField(item, "type"));
  return t === "agentmessage" || t === "agent_message" || t === "message";
}

export function completedAgentMessageText(item: Record<string, unknown> | undefined): string {
  if (!isAgentMessageItem(item) || !item) return "";
  for (const key of ["text", "message"]) {
    const text = strField(item, key);
    if (text) return text;
  }
  const content = item.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const part = raw as Record<string, unknown>;
    const t = normalizeCodexType(strField(part, "type"));
    if (t !== "output_text" && t !== "text") continue;
    const text = strField(part, "text");
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

const TOOL_ITEM_TYPES = new Set([
  "function_call",
  "functioncall",
  "command_execution",
  "commandexecution",
  "file_change",
  "filechange",
  "mcp_tool_call",
  "mcptoolcall",
  "web_search",
  "websearch",
  "file_search",
  "filesearch",
  "dynamic_tool_call",
  "dynamictoolcall",
  "tool_call",
  "toolcall",
]);

export function itemToProcessItem(
  item: Record<string, unknown> | undefined,
  status: "started" | "completed",
): ProcessItem | null {
  if (!item) return null;
  const itemType = normalizeCodexType(strField(item, "type"));
  if (TOOL_ITEM_TYPES.has(itemType)) {
    const toolName = strField(item, "name") || strField(item, "toolName") || strField(item, "type");
    return {
      type: "tool_call",
      toolName,
      toolCallId: strField(item, "id") || undefined,
      status,
      input: item.input,
      output: status === "completed" ? item.output : undefined,
      raw: item,
    };
  }
  if (itemType === "collabagenttoolcall") {
    if (normalizeCodexType(strField(item, "tool")) !== "spawnagent") return null;
    const toolCallId = strField(item, "id") || undefined;
    if (status === "completed") {
      const rawStatus = normalizeCodexType(strField(item, "status"));
      return {
        type: "tool_result",
        toolName: "Agent",
        toolCallId,
        status: rawStatus === "failed" ? "error" : rawStatus || "completed",
        raw: item,
      };
    }
    const prompt = strField(item, "prompt");
    return {
      type: "tool_call",
      toolName: "Agent",
      toolCallId,
      status: "started",
      input: prompt ? { description: prompt } : undefined,
      raw: item,
    };
  }
  if (itemType === "reasoning") {
    let text = strField(item, "text");
    if (!text && Array.isArray(item.summary) && item.summary.length > 0) {
      const first = item.summary[0] as Record<string, unknown> | undefined;
      text = strField(first, "text");
    }
    if (!text) return null;
    return { type: "thinking", text, raw: item };
  }
  return null;
}
