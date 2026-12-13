import {
  type ConversationType,
  type InputRequestOption,
  type Message,
  newId,
} from "@agentx/protocol";
import type { WebhookNotificationPayload } from "./webhook.ts";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function readString(rec: Record<string, unknown> | undefined, key: string): string {
  const value = rec?.[key];
  return typeof value === "string" ? value.trim() : "";
}

export function readConversationType(
  rec: Record<string, unknown> | undefined,
): ConversationType | null {
  const value = rec?.conversationType;
  return value === "channel" || value === "thread" || value === "dm" ? value : null;
}

export function buildTestWebhookPayload(
  orgId: string,
  deliveryId: string,
  now: number,
): WebhookNotificationPayload {
  return {
    event: "agent.message.created",
    delivery: deliveryId,
    title: "AgentX",
    organizationId: orgId,
    conversationType: "channel",
    conversationId: "notification-test",
    message: {
      id: newId("msg"),
      orgId,
      conversationType: "channel",
      conversationId: "notification-test",
      senderType: "agent",
      senderId: "agentx",
      kind: "text",
      body: "AgentX notification test",
      replyToId: null,
      createdAt: now,
    },
    test: true,
    createdAt: now,
  };
}

export function buildMessageWebhookBasePayload(
  message: Message,
  agentName: string,
  createdAt: number,
): Omit<WebhookNotificationPayload, "delivery"> {
  return {
    event: "agent.message.created",
    title: agentName,
    organizationId: message.orgId,
    conversationType: message.conversationType,
    conversationId: message.conversationId,
    message: {
      id: message.id,
      orgId: message.orgId,
      conversationType: message.conversationType,
      conversationId: message.conversationId,
      senderType: message.senderType,
      senderId: message.senderId,
      kind: message.kind,
      body: message.body,
      metadata: message.metadata,
      replyToId: message.replyToId,
      createdAt,
    },
    createdAt,
  };
}

export function buildInputRequestWebhookBasePayload(params: {
  orgId: string;
  title: string;
  conversationType: ConversationType | null;
  conversationId: string | null;
  runId: string;
  agentId: string;
  questionId: string;
  question: string;
  options: InputRequestOption[];
  createdAt: number;
}): Omit<WebhookNotificationPayload, "delivery"> {
  return {
    event: "agent.input.request",
    title: params.title,
    organizationId: params.orgId,
    ...(params.conversationType ? { conversationType: params.conversationType } : {}),
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    inputRequest: {
      runId: params.runId,
      agentId: params.agentId,
      questionId: params.questionId,
      question: params.question,
      options: params.options,
    },
    createdAt: params.createdAt,
  };
}
