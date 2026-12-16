import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Message } from "@agentx/protocol";
import type { ChatService } from "./chat.ts";

const RUNTIME_CONTEXT_BODY_LIMIT = 4_000;
const WORKSPACE_SESSION_RE = /^(?:piw|agyw):([0-9a-f]{8}):(.+)$/;

export function isWorkspaceSessionMismatch(
  previousSessionId: string | undefined,
  workspacePath: string,
): boolean {
  const trimmed = (previousSessionId ?? "").trim();
  if (!trimmed) return false;
  const match = WORKSPACE_SESSION_RE.exec(trimmed);
  if (!match) return false;
  const normalized = workspacePath.trim() ? resolve(workspacePath.trim()) : "";
  const currentTag = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return match[1] !== currentTag;
}

function runtimeSenderLabel(message: Pick<Message, "senderType" | "senderId">): string {
  switch (message.senderType) {
    case "user":
      return "user";
    case "agent":
      return `bot:${message.senderId}`;
    case "system":
      return "system";
    default:
      return String(message.senderType);
  }
}

function runtimeMessageBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "(empty)";
  const codepoints = Array.from(trimmed);
  if (codepoints.length <= RUNTIME_CONTEXT_BODY_LIMIT) {
    return trimmed;
  }
  return `${codepoints.slice(0, RUNTIME_CONTEXT_BODY_LIMIT).join("")}\n[truncated]`;
}

export function buildRuntimeContextForMessage(params: {
  chat: ChatService;
  message: Message;
  contextStartedAt?: number | null;
  recentMessages?: Message[];
  isQueued?: (id: string) => boolean;
}): string {
  const { chat, message, contextStartedAt, recentMessages } = params;
  const messages =
    recentMessages ?? chat.listMessages(message.conversationType, message.conversationId, 100);

  const lines: string[] = [];
  for (const m of messages) {
    if (m.id === message.id || params.isQueued?.(m.id)) continue;
    if (m.senderType === "system") continue;
    if (contextStartedAt != null && m.createdAt < contextStartedAt) continue;
    lines.push(
      `${new Date(m.createdAt).toISOString()} ${runtimeSenderLabel(m)}: ${runtimeMessageBody(m.body)}`,
    );
  }
  if (lines.length === 0) return "";
  return [
    "Conversation history visible to this agent. Use it as context, but reply only to the current user message.",
    ...lines,
  ].join("\n");
}

export function joinRuntimeContext(base?: string, extra?: string): string | undefined {
  const a = (base ?? "").trim();
  const b = (extra ?? "").trim();
  if (!a) return b || undefined;
  if (!b) return a;
  return `${a}\n\n${b}`;
}

function deletedReplyReferencePrompt(messageId: string, prompt: string): string {
  return [
    "The current user message is replying to a referenced message, but that referenced message was deleted or is unavailable.",
    `Referenced message ID: ${messageId}`,
    "",
    "User message:",
    prompt,
  ].join("\n");
}

export function buildPromptWithReplyReference(
  chat: ChatService,
  message: Message,
  prompt: string,
): string {
  const replyToId = message.replyToId?.trim() ?? "";
  if (!replyToId) return prompt;

  const referenced = chat.getMessage(replyToId);
  if (
    !referenced ||
    referenced.orgId !== message.orgId ||
    referenced.conversationType !== message.conversationType ||
    referenced.conversationId !== message.conversationId
  ) {
    return deletedReplyReferencePrompt(replyToId, prompt);
  }

  return [
    "The current user message is replying to this referenced message.",
    `Referenced message ID: ${referenced.id}`,
    `Referenced sender: ${runtimeSenderLabel(referenced)}`,
    `Referenced created at: ${new Date(referenced.createdAt).toISOString()}`,
    "Referenced body:",
    runtimeMessageBody(referenced.body),
    "",
    "User message:",
    prompt,
  ].join("\n");
}
