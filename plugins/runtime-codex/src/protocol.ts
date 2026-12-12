import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentGoal,
  AgentPlan,
  ContextUsage,
  ProcessItem,
  RuntimeInput,
  RuntimeInputRequest,
  RuntimeUsage,
  StartSessionRequest,
} from "@agentx/plugin-sdk";

export interface CodexRuntimeOptions {
  command?: string;
  prefixArgs?: string[];
  extraArgs?: string[];
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  initializeTimeoutMs?: number;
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
  const promptText = input.context
    ? `${input.context}\n\nCurrent user message:\n${input.prompt}`
    : input.prompt;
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

export function buildCodexTurnParams(
  req: StartSessionRequest,
  threadId: string,
  serverModel: string,
  input: RuntimeInput,
): Record<string, unknown> {
  const mode = req.permissionMode.trim().toLowerCase() === "plan" ? "plan" : "default";
  const model = req.model.trim() || serverModel.trim();
  let effort = req.effort.trim();
  if (mode === "plan" && !effort) effort = "medium";

  const sandboxPolicy =
    mode === "plan"
      ? { type: "readOnly" }
      : req.yoloMode
        ? { type: "dangerFullAccess" }
        : { type: "workspaceWrite" };

  let developerInstructions: string | null = null;
  if (req.systemPromptMode !== "replace" && req.systemPrompt.trim()) {
    developerInstructions = req.systemPrompt.trim();
  } else if (req.systemPromptMode === "replace" && !resolveCodexInstructionsFile(req)) {
    const fallback = req.systemPrompt.trim();
    if (fallback) developerInstructions = fallback;
  }

  const turnParams: Record<string, unknown> = {
    threadId,
    input: buildCodexUserInput(input),
    sandboxPolicy,
    collaborationMode: {
      mode,
      settings: {
        model,
        developer_instructions: developerInstructions,
        reasoning_effort: effort || null,
      },
    },
  };
  if (req.model.trim()) turnParams.model = req.model.trim();
  if (req.effort.trim()) turnParams.effort = req.effort.trim();
  if (req.yoloMode) turnParams.approvalPolicy = "never";
  return turnParams;
}

export function isStaleCodexThreadError(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("thread not found") || lower.includes("no thread found");
}

function normalizeType(value: string): string {
  return value.trim().replaceAll("-", "_").toLowerCase();
}

export function strField(obj: Record<string, unknown> | undefined, key: string): string {
  const val = obj?.[key];
  return typeof val === "string" ? val : "";
}

function numField(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const val = obj?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function isAgentMessageItem(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false;
  const t = normalizeType(strField(item, "type"));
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
    const t = normalizeType(strField(part, "type"));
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
  const itemType = normalizeType(strField(item, "type"));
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
    if (normalizeType(strField(item, "tool")) !== "spawnagent") return null;
    const toolCallId = strField(item, "id") || undefined;
    if (status === "completed") {
      const rawStatus = normalizeType(strField(item, "status"));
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

export function parsePlanUpdate(params: Record<string, unknown>): AgentPlan {
  const rawSteps = Array.isArray(params.plan) ? params.plan : [];
  const steps: AgentPlan["steps"] = [];
  for (const raw of rawSteps) {
    if (typeof raw !== "object" || raw === null) continue;
    const stepObj = raw as Record<string, unknown>;
    const step = strField(stepObj, "step").trim();
    if (!step) continue;
    const norm = normalizeType(strField(stepObj, "status"));
    const status =
      norm === "completed" || norm === "done"
        ? "completed"
        : norm === "in_progress" || norm === "inprogress" || norm === "running"
          ? "in_progress"
          : "pending";
    steps.push({ step, status });
  }
  return {
    explanation: strField(params, "explanation").trim(),
    steps,
  };
}

export function parseGoalState(goal: Record<string, unknown> | undefined): AgentGoal | null {
  if (!goal) return null;
  const objective = strField(goal, "objective").trim();
  if (!objective) return null;
  const raw = normalizeType(strField(goal, "status"));
  const status: AgentGoal["status"] =
    raw === "complete" || raw === "completed" || raw === "done"
      ? "complete"
      : raw === "paused"
        ? "paused"
        : raw === "blocked" || raw === "failed" || raw === "error"
          ? "blocked"
          : raw === "usage_limited"
            ? "usage_limited"
            : raw === "budget_limited"
              ? "budget_limited"
              : raw === "cleared" || raw === "canceled" || raw === "cancelled"
                ? "cleared"
                : "active";
  return {
    objective,
    status,
    tokensUsed: numField(goal, "tokensUsed"),
    tokenBudget: numField(goal, "tokenBudget"),
    timeUsedSeconds: numField(goal, "timeUsedSeconds"),
  };
}

function parseContextUsage(
  usage: Record<string, unknown>,
  model: string,
  source: string,
): ContextUsage | undefined {
  const last =
    (usage.last as Record<string, unknown> | undefined) ??
    (usage.total as Record<string, unknown> | undefined) ??
    (usage.totalTokenUsage as Record<string, unknown> | undefined);
  if (!last) return undefined;
  const totalTokens = numField(last, "totalTokens");
  const windowTokens =
    numField(usage, "modelContextWindow") ?? numField(last, "modelContextWindow");
  let usedPercent = numField(usage, "usedPercent") ?? numField(last, "usedPercent");
  if (
    usedPercent === undefined &&
    totalTokens !== undefined &&
    windowTokens !== undefined &&
    windowTokens > 0
  ) {
    usedPercent = (totalTokens / windowTokens) * 100;
  }
  return {
    totalTokens,
    inputTokens: numField(last, "inputTokens"),
    cachedInputTokens: numField(last, "cachedInputTokens"),
    outputTokens: numField(last, "outputTokens"),
    reasoningOutputTokens: numField(last, "reasoningOutputTokens"),
    contextWindowTokens: windowTokens,
    usedPercent,
    model: model || strField(usage, "model") || undefined,
    source,
  };
}

export function parseTurnUsage(params: Record<string, unknown>): RuntimeUsage | undefined {
  const turn = params.turn as Record<string, unknown> | undefined;
  const usage = turn?.tokenUsage as Record<string, unknown> | undefined;
  const last = usage?.last as Record<string, unknown> | undefined;
  if (!turn || !usage || !last) return undefined;
  const model = strField(turn, "model");
  return {
    model: model || undefined,
    inputTokens: numField(last, "inputTokens"),
    outputTokens: numField(last, "outputTokens"),
    cachedInputTokens: numField(last, "cachedInputTokens"),
    reasoningOutputTokens: numField(last, "reasoningOutputTokens"),
    totalTokens: numField(last, "totalTokens"),
    context: parseContextUsage(usage, model, "turn.completed"),
  };
}

export function parseUserInputRequest(
  params: Record<string, unknown>,
  questionId: string,
): { request: RuntimeInputRequest; questionRefId: string } {
  let question = "";
  let questionRefId = "";
  const options: RuntimeInputRequest["options"] = [];

  if (Array.isArray(params.questions) && params.questions.length > 0) {
    const first = params.questions[0] as Record<string, unknown> | undefined;
    if (first) {
      question = strField(first, "question");
      questionRefId = strField(first, "id");
      if (Array.isArray(first.options)) {
        for (const rawOpt of first.options) {
          if (typeof rawOpt !== "object" || rawOpt === null) continue;
          const opt = rawOpt as Record<string, unknown>;
          const label = strField(opt, "label");
          if (label) {
            options.push({
              label,
              description: strField(opt, "description") || undefined,
            });
          }
        }
      }
    }
  }

  if (!question) {
    question =
      strField(params, "question") || strField(params, "prompt") || "The agent is requesting input";
  }

  return {
    request: { questionId, question, options },
    questionRefId: questionRefId || "q0",
  };
}

export function extractNotificationError(params: Record<string, unknown>): string {
  const nested = params.error as Record<string, unknown> | undefined;
  const msg =
    strField(params, "message") ||
    strField(nested, "message") ||
    (typeof params.error === "string" ? params.error : "") ||
    "codex app-server error";
  return msg.length > 4000 ? `${msg.slice(0, 4000)}...(truncated)` : msg;
}
