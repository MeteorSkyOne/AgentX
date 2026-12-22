import type {
  ContextUsage,
  InputRequestOption,
  ProcessItem,
  RuntimeEvent,
} from "@agentx/plugin-sdk";
import { extractClaudeAssistantContextUsage } from "./context.ts";

export interface ClaudeTextBlock {
  text: string;
  processOffset: number;
}

export interface ParsedClaudeLine {
  textBlocks?: ClaudeTextBlock[];
  sessionId?: string;
  parentToolUseId?: string;
  rawPayload?: Record<string, unknown>;
  controlRequestId?: string;
  controlToolName?: string;
  controlQuestionKey?: string;
  controlToolInput?: Record<string, unknown>;
  assistantContext?: ContextUsage;
  rawResult?: Record<string, unknown>;
  event?: RuntimeEvent;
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

function parseAskUserQuestionInput(input: Record<string, unknown>): {
  questionKey: string;
  displayQuestion: string;
  options: InputRequestOption[];
} {
  const extractOptions = (src: Record<string, unknown>): InputRequestOption[] => {
    if (!Array.isArray(src.options)) return [];
    const opts: InputRequestOption[] = [];
    for (const raw of src.options) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const label = typeof rec.label === "string" ? rec.label : "";
      if (!label) continue;
      const description = typeof rec.description === "string" ? rec.description : undefined;
      opts.push({ label, ...(description ? { description } : {}) });
    }
    return opts;
  };

  if (Array.isArray(input.questions) && input.questions.length > 0) {
    const q = asRecord(input.questions[0]);
    if (q) {
      const rawQuestion = typeof q.question === "string" ? q.question : "";
      const multiSelect = q.multiSelect === true;
      const displayQuestion =
        rawQuestion && multiSelect && !rawQuestion.toLowerCase().includes("select")
          ? `${rawQuestion} (multiple choices allowed)`
          : rawQuestion;
      return {
        questionKey: rawQuestion,
        displayQuestion,
        options: extractOptions(q),
      };
    }
  }
  const flatQuestion = typeof input.question === "string" ? input.question : "";
  return {
    questionKey: flatQuestion,
    displayQuestion: flatQuestion,
    options: extractOptions(input),
  };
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
  const parentToolUseId =
    typeof obj.parent_tool_use_id === "string" && obj.parent_tool_use_id
      ? obj.parent_tool_use_id
      : undefined;

  if (type === "system") {
    return { sessionId, rawPayload: obj };
  }

  if (type === "assistant" || type === "user") {
    const isAssistant = type === "assistant";
    const message = asRecord(obj.message);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    const textBlocks: ClaudeTextBlock[] = [];
    let thinking = "";
    const process: ProcessItem[] = [];

    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (isAssistant && block.type === "text" && typeof block.text === "string") {
        textBlocks.push({ text: block.text, processOffset: process.length });
      } else if (block.type === "thinking") {
        const thought =
          typeof block.thinking === "string"
            ? block.thinking
            : typeof block.text === "string"
              ? block.text
              : "";
        if (thought) thinking += thought;
      } else if (block.type === "tool_use") {
        process.push({
          type: "tool_call",
          text: typeof block.text === "string" ? block.text : undefined,
          toolCallId: typeof block.id === "string" ? block.id : undefined,
          toolName: typeof block.name === "string" ? block.name : "tool",
          status: typeof block.status === "string" ? block.status : "running",
          input: block.input,
          raw: block,
        });
      } else if (block.type === "tool_result") {
        const callId =
          typeof block.tool_use_id === "string" && block.tool_use_id
            ? block.tool_use_id
            : typeof block.tool_call_id === "string" && block.tool_call_id
              ? block.tool_call_id
              : typeof block.id === "string"
                ? block.id
                : undefined;
        const status =
          block.is_error === true
            ? "error"
            : typeof block.status === "string"
              ? block.status
              : undefined;
        const output = block.content ?? block.result ?? block.output;
        process.push({
          type: "tool_result",
          text: typeof block.text === "string" ? block.text : undefined,
          toolCallId: callId,
          status,
          output,
          raw: block,
        });
      }
    }

    const text = textBlocks.map((block) => block.text).join("\n\n");
    const assistantContext = isAssistant ? extractClaudeAssistantContextUsage(obj) : undefined;
    if (!text && !thinking && process.length === 0 && !assistantContext) {
      return { sessionId, rawPayload: obj };
    }

    return {
      sessionId,
      parentToolUseId,
      textBlocks,
      rawPayload: obj,
      assistantContext,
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
    const toolCallId = typeof req?.tool_use_id === "string" ? req.tool_use_id : undefined;
    const toolInput = asRecord(req?.input) ?? {};
    if (toolName === "AskUserQuestion") {
      const { questionKey, displayQuestion, options } = parseAskUserQuestionInput(toolInput);
      return {
        sessionId,
        rawPayload: obj,
        controlRequestId: requestId,
        controlToolName: toolName,
        controlQuestionKey: questionKey,
        controlToolInput: toolInput,
        event: {
          type: "input_request",
          request: {
            questionId: requestId,
            question: displayQuestion || "The agent is requesting input",
            ...(toolCallId ? { toolCallId } : {}),
            options,
          },
        },
      };
    }
    return {
      sessionId,
      rawPayload: obj,
      controlRequestId: requestId,
      controlToolName: toolName,
      controlToolInput: toolInput,
      event: {
        type: "input_request",
        request: {
          questionId: requestId,
          question: `Allow Claude to use ${toolName}?`,
          ...(toolCallId ? { toolCallId } : {}),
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
        rawPayload: obj,
        event: {
          type: "failed",
          error: errorMsg,
          staleSession: isClaudeStaleSessionError(errorMsg) || undefined,
        },
      };
    }
    const usageObj = asRecord(obj.usage) ?? extractClaudeModelUsageFallback(obj);
    const inputTokens = asNumber(usageObj?.input_tokens ?? usageObj?.inputTokens);
    const outputTokens = asNumber(usageObj?.output_tokens ?? usageObj?.outputTokens);
    const rawTotalTokens = asNumber(usageObj?.total_tokens ?? usageObj?.totalTokens);
    const totalTokens =
      rawTotalTokens ??
      (inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined);
    const model =
      typeof obj.model === "string" && obj.model.trim()
        ? obj.model.trim()
        : typeof obj.model_id === "string" && obj.model_id.trim()
          ? obj.model_id.trim()
          : undefined;
    return {
      sessionId,
      rawPayload: obj,
      rawResult: obj,
      event: {
        type: "completed",
        text: resultText,
        usage: {
          ...(model ? { model } : {}),
          inputTokens,
          outputTokens,
          totalTokens,
          cachedInputTokens: asNumber(usageObj?.cached_input_tokens ?? usageObj?.cachedInputTokens),
          cacheReadInputTokens: asNumber(
            usageObj?.cache_read_input_tokens ?? usageObj?.cacheReadInputTokens,
          ),
          cacheCreationInputTokens: asNumber(
            usageObj?.cache_creation_input_tokens ?? usageObj?.cacheCreationInputTokens,
          ),
          totalCostUsd: asNumber(
            obj.total_cost_usd ?? obj.totalCostUsd ?? obj.cost_usd ?? obj.costUsd,
          ),
          durationMs: asNumber(obj.duration_ms ?? obj.durationMs),
          durationApiMs: asNumber(obj.duration_api_ms ?? obj.durationApiMs),
        },
      },
    };
  }

  return sessionId ? { sessionId, rawPayload: obj } : null;
}

function extractClaudeModelUsageFallback(
  obj: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const models = asRecord(obj.modelUsage) ?? asRecord(obj.model_usage);
  if (!models) return undefined;
  const keys = Object.keys(models);
  if (keys.length === 1 && keys[0]) {
    return asRecord(models[keys[0]]);
  }
  return undefined;
}
