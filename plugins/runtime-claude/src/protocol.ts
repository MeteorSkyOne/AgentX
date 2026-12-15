import { createHash } from "node:crypto";
import type {
  ContextUsage,
  ProcessItem,
  RuntimeEvent,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { extractClaudeAssistantContextUsage } from "./context.ts";

export interface ClaudeRuntimeOptions {
  command?: string;
  prefixArgs?: string[];
  permissionMode?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  appendSystemPrompt?: string;
  thinkingDisplay?: string;
  extraArgs?: string[];
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  backgroundTurnClaimTimeoutMs?: number;
}

export interface ParsedClaudeLine {
  sessionId?: string;
  controlRequestId?: string;
  controlToolName?: string;
  controlToolInput?: Record<string, unknown>;
  assistantContext?: ContextUsage;
  rawResult?: Record<string, unknown>;
  event?: RuntimeEvent;
}

export function buildClaudeArgs(
  req: StartSessionRequest,
  opts: ClaudeRuntimeOptions = {},
): string[] {
  const args: string[] = [
    ...(opts.prefixArgs ?? []),
    "--print",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--permission-prompt-tool",
    "stdio",
    "--verbose",
  ];

  const model = req.model.trim();
  if (model && !req.fastMode) {
    args.push("--model", model);
  }
  const effort = req.effort.trim();
  if (effort) {
    args.push("--effort", effort);
  }
  if (req.fastMode) {
    args.push("--settings", '{"fastMode":true}');
  }
  if (opts.thinkingDisplay?.trim()) {
    args.push("--thinking-display", opts.thinkingDisplay.trim());
  }

  const requestedMode = req.permissionMode.trim();
  const mode =
    requestedMode.toLowerCase() === "plan"
      ? "plan"
      : req.yoloMode
        ? "bypassPermissions"
        : requestedMode || opts.permissionMode?.trim() || "";
  if (mode) {
    args.push("--permission-mode", mode);
  }

  if (opts.allowedTools && opts.allowedTools.length > 0) {
    args.push("--allowedTools", opts.allowedTools.join(","));
  }
  if (opts.disallowedTools && opts.disallowedTools.length > 0) {
    args.push("--disallowedTools", opts.disallowedTools.join(","));
  }

  const promptText = req.systemPrompt.trim();
  if (req.systemPromptMode === "replace" && promptText) {
    args.push("--system-prompt", promptText);
  } else {
    const combined = [opts.appendSystemPrompt?.trim(), promptText].filter(Boolean).join("\n\n");
    if (combined) {
      args.push("--append-system-prompt", combined);
    }
  }

  const prev = req.freshContext ? "" : req.previousSessionId?.trim();
  if (prev && !prev.startsWith("claude:")) {
    args.push("--resume", prev);
  }

  if (opts.extraArgs && opts.extraArgs.length > 0) {
    args.push(...opts.extraArgs);
  }
  return args;
}

export function computeClaudeSignature(req: StartSessionRequest): string {
  const sortedEnv = Object.entries(req.env).sort(([a], [b]) => a.localeCompare(b));
  const payload = JSON.stringify({
    workspacePath: req.workspacePath,
    model: req.model,
    effort: req.effort,
    systemPrompt: req.systemPrompt,
    systemPromptMode: req.systemPromptMode,
    permissionMode: req.permissionMode,
    fastMode: req.fastMode,
    yoloMode: req.yoloMode,
    env: sortedEnv,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function encodeClaudeUserMessage(prompt: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: prompt },
  })}\n`;
}

export function encodeClaudeInterruptRequest(requestId: string): string {
  return `${JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "interrupt" },
  })}\n`;
}

export function encodeClaudeStopTaskRequest(requestId: string, taskId: string): string {
  return `${JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "stop_task", task_id: taskId },
  })}\n`;
}

export function encodeClaudeControlResponse(
  requestId: string,
  answer: string,
  updatedInput: Record<string, unknown>,
): string {
  const normalized = answer.trim().toLowerCase();
  const allow =
    normalized === "allow" ||
    normalized === "yes" ||
    normalized === "y" ||
    normalized === "approve" ||
    normalized === "approved";

  const responsePayload = allow
    ? { behavior: "allow", updatedInput }
    : { behavior: "deny", message: answer || "Denied by user" };

  return `${JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: responsePayload,
    },
  })}\n`;
}

export function parseClaudeStreamLine(line: string): ParsedClaudeLine | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = typeof obj.type === "string" ? obj.type : "";
  const sessionId =
    typeof obj.session_id === "string" && obj.session_id ? obj.session_id : undefined;

  if (type === "system") {
    return sessionId ? { sessionId } : null;
  }

  if (type === "assistant") {
    const message = asRecord(obj.message);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    let text = "";
    let thinking = "";
    const process: ProcessItem[] = [];

    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        text += block.text;
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinking += block.thinking;
      } else if (block.type === "tool_use") {
        process.push({
          type: "tool_use",
          toolCallId: typeof block.id === "string" ? block.id : undefined,
          toolName: typeof block.name === "string" ? block.name : "tool",
          input: block.input,
          status: "running",
        });
      }
    }

    return {
      sessionId,
      assistantContext: extractClaudeAssistantContextUsage(obj),
      event: {
        type: "delta",
        text,
        thinking: thinking || undefined,
        process: process.length > 0 ? process : undefined,
      },
    };
  }

  if (type === "control_request") {
    const requestId = typeof obj.request_id === "string" ? obj.request_id : `ctrl_${Date.now()}`;
    const req = asRecord(obj.request);
    const toolName = typeof req?.tool_name === "string" ? req.tool_name : "tool";
    const toolInput = asRecord(req?.input) ?? {};
    return {
      sessionId,
      controlRequestId: requestId,
      controlToolName: toolName,
      controlToolInput: toolInput,
      event: {
        type: "input_request",
        request: {
          questionId: requestId,
          question: `Allow Claude to use ${toolName}?`,
          options: [
            { label: "allow", description: "Allow tool execution" },
            { label: "deny", description: "Deny tool execution" },
          ],
        },
      },
    };
  }

  if (type === "result") {
    const isError = Boolean(obj.is_error) || obj.subtype === "error";
    const errorsList = Array.isArray(obj.errors)
      ? obj.errors.filter((e): e is string => typeof e === "string").join("; ")
      : "";
    const resultText =
      typeof obj.result === "string" && obj.result ? obj.result : errorsList || undefined;
    if (isError) {
      const errorMsg = resultText || "Claude turn failed";
      return {
        sessionId,
        event: {
          type: "failed",
          error: errorMsg,
          staleSession: isClaudeStaleSessionError(errorMsg) || undefined,
        },
      };
    }
    const usageObj = asRecord(obj.usage);
    return {
      sessionId,
      rawResult: obj,
      event: {
        type: "completed",
        text: resultText,
        usage: {
          inputTokens: asNumber(usageObj?.input_tokens),
          outputTokens: asNumber(usageObj?.output_tokens),
          cacheReadInputTokens: asNumber(usageObj?.cache_read_input_tokens),
          cacheCreationInputTokens: asNumber(usageObj?.cache_creation_input_tokens),
          totalCostUsd: asNumber(obj.total_cost_usd),
          durationMs: asNumber(obj.duration_ms),
          durationApiMs: asNumber(obj.duration_api_ms),
        },
      },
    };
  }

  return sessionId ? { sessionId } : null;
}

const STALE_SESSION_PATTERNS = [/no conversation found with session id/i];

export function isClaudeStaleSessionError(message: string): boolean {
  return STALE_SESSION_PATTERNS.some((re) => re.test(message));
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
