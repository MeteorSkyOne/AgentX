import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import {
  type RuntimeInput,
  renderRuntimePromptWithAttachments,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";

export {
  isClaudeStaleSessionError,
  type ParsedClaudeLine,
  parseClaudeStreamLine,
} from "./stream-parse.ts";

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
    fastMode: req.fastMode,
    yoloMode: req.yoloMode,
    env: sortedEnv,
  });
  return createHash("sha256").update(payload).digest("hex");
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export function encodeClaudeUserMessage(prompt: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: prompt },
  })}\n`;
}

export function encodeClaudeUserPrompt(input: RuntimeInput): string {
  const rendered = renderRuntimePromptWithAttachments(input);
  const imageAttachments = input.attachments.filter((att) => att.kind === "image");
  if (imageAttachments.length === 0) {
    return encodeClaudeUserMessage(rendered);
  }
  const content: Array<Record<string, unknown>> = [{ type: "text", text: rendered }];
  for (const att of imageAttachments) {
    const localPath = att.localPath.trim();
    if (!localPath) {
      throw new Error(`image attachment "${att.id}" has no local path`);
    }
    const data = readFileSync(localPath);
    const mediaType =
      att.contentType.trim() || IMAGE_MIME_BY_EXT[extname(localPath).toLowerCase()] || "image/png";
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: mediaType,
        data: data.toString("base64"),
      },
    });
  }
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content },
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

export function encodeClaudeSetPermissionModeRequest(requestId: string, mode: string): string {
  return `${JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "set_permission_mode", mode },
  })}\n`;
}

export function encodeClaudeAskUserResponse(
  requestId: string,
  questionKey: string,
  answer: string,
  originalInput: Record<string, unknown>,
): string {
  const updatedInput = {
    ...originalInput,
    answers: { [questionKey]: answer },
  };
  return `${JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: { behavior: "allow", updatedInput },
    },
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
