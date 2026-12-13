import type { InputRequestPayload, Message } from "@agentx/protocol";
import {
  isNotificationSuppressed,
  isTeamDiscussionMetadata,
  NOTIFICATION_CREATED_CUSTOM_EVENT,
  NOTIFICATIONS_PLUGIN_ID,
} from "../schema.ts";

export type BrowserNotificationPermission = NotificationPermission | "unsupported";

export interface BrowserNotificationRuntime {
  Notification?: typeof Notification;
  document?: Pick<Document, "hidden" | "hasFocus">;
  window?: Pick<Window, "focus">;
}

function getNotificationApi(runtime: BrowserNotificationRuntime): typeof Notification | undefined {
  if (runtime.Notification) return runtime.Notification;
  return typeof Notification === "undefined" ? undefined : Notification;
}

function getDocument(
  runtime: BrowserNotificationRuntime,
): Pick<Document, "hidden" | "hasFocus"> | undefined {
  if (runtime.document) return runtime.document;
  return typeof document === "undefined" ? undefined : document;
}

function getWindow(runtime: BrowserNotificationRuntime): Pick<Window, "focus"> | undefined {
  if (runtime.window) return runtime.window;
  return typeof window === "undefined" ? undefined : window;
}

function formatBrowserBody(value: string, fallback: string): string {
  const collapsed = value.trim().replace(/\s+/g, " ");
  if (!collapsed) return fallback;
  const chars = Array.from(collapsed);
  if (chars.length <= 140) return collapsed;
  return `${chars.slice(0, 137).join("")}...`;
}

export function browserNotificationPermission(
  runtime: BrowserNotificationRuntime = {},
): BrowserNotificationPermission {
  const api = getNotificationApi(runtime);
  return api ? api.permission : "unsupported";
}

export async function requestBrowserNotificationPermission(
  runtime: BrowserNotificationRuntime = {},
): Promise<BrowserNotificationPermission> {
  const api = getNotificationApi(runtime);
  if (!api) return "unsupported";
  if (api.permission === "granted" || api.permission === "denied") {
    return api.permission;
  }
  return api.requestPermission();
}

export function isPageInactive(runtime: BrowserNotificationRuntime = {}): boolean {
  const doc = getDocument(runtime);
  if (!doc) return false;
  return Boolean(doc.hidden) || (typeof doc.hasFocus === "function" && !doc.hasFocus());
}

export function shouldShowBrowserMessageNotification(
  message: Pick<Message, "senderType" | "metadata">,
  runtime: BrowserNotificationRuntime = {},
): boolean {
  return (
    message.senderType === "agent" &&
    !isTeamDiscussionMetadata(message.metadata) &&
    !isNotificationSuppressed(message.metadata) &&
    browserNotificationPermission(runtime) === "granted" &&
    isPageInactive(runtime)
  );
}

export function showAgentMessageBrowserNotification(
  message: Pick<Message, "id" | "senderType" | "body" | "metadata">,
  agentName?: string,
  runtime: BrowserNotificationRuntime = {},
): boolean {
  const api = getNotificationApi(runtime);
  if (!api || !shouldShowBrowserMessageNotification(message, runtime)) {
    return false;
  }
  const title = agentName?.trim() || "Agent reply";
  const notification = new api(title, {
    body: formatBrowserBody(message.body, "New message from an agent"),
    tag: `agentx:${message.id}`,
  });
  notification.onclick = () => {
    getWindow(runtime)?.focus();
  };
  return true;
}

export function shouldShowBrowserInputRequestNotification(
  runtime: BrowserNotificationRuntime = {},
): boolean {
  return browserNotificationPermission(runtime) === "granted" && isPageInactive(runtime);
}

export function showAgentInputRequestBrowserNotification(
  inputRequest: Pick<InputRequestPayload, "questionId" | "question">,
  agentName?: string,
  runtime: BrowserNotificationRuntime = {},
): boolean {
  const api = getNotificationApi(runtime);
  if (!api || !shouldShowBrowserInputRequestNotification(runtime)) {
    return false;
  }
  const title = agentName?.trim() ? `${agentName.trim()} needs input` : "Agent needs input";
  const notification = new api(title, {
    body: formatBrowserBody(inputRequest.question, "The agent is waiting for your response"),
    tag: `agentx:input:${inputRequest.questionId}`,
  });
  notification.onclick = () => {
    getWindow(runtime)?.focus();
  };
  return true;
}

const MAX_SEEN_BROWSER_TAGS = 512;

function trackBoundedSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export interface BrowserNotificationEventEnvelope {
  type: string;
  payload: unknown;
}

export interface BrowserNotificationController {
  handleEvent(event: BrowserNotificationEventEnvelope): boolean;
  reset(): void;
}

export function createBrowserNotificationController(
  runtime: BrowserNotificationRuntime = {},
): BrowserNotificationController {
  const seenTags = new Set<string>();

  return {
    handleEvent(event) {
      // Only act on authoritative server-admitted notification events (already filtered for
      // silent triggers, Team discussion turns, org membership, and SQLite dedupe).
      if (event.type !== "plugin.custom") return false;
      const payloadRec = asRecord(event.payload);
      if (
        payloadRec?.pluginId !== NOTIFICATIONS_PLUGIN_ID ||
        payloadRec?.name !== NOTIFICATION_CREATED_CUSTOM_EVENT
      ) {
        return false;
      }

      const data = asRecord(payloadRec.data);
      if (!data) return false;
      const eventType = typeof data.eventType === "string" ? data.eventType : "";
      if (eventType !== "agent.message.created" && eventType !== "agent.input.request") {
        return false;
      }

      const id = typeof data.id === "string" ? data.id.trim() : "";
      const messageId = typeof data.messageId === "string" ? data.messageId.trim() : "";
      const questionId = typeof data.questionId === "string" ? data.questionId.trim() : "";
      const rawTitle = typeof data.title === "string" ? data.title.trim() : "";
      const rawBody = typeof data.body === "string" ? data.body : "";

      const tag =
        eventType === "agent.input.request"
          ? questionId || id
            ? `agentx:input:${questionId || id}`
            : ""
          : messageId || id
            ? `agentx:${messageId || id}`
            : "";
      if (!tag || seenTags.has(tag)) return false;

      const api = getNotificationApi(runtime);
      if (
        !api ||
        browserNotificationPermission(runtime) !== "granted" ||
        !isPageInactive(runtime)
      ) {
        return false;
      }

      trackBoundedSet(seenTags, tag, MAX_SEEN_BROWSER_TAGS);
      const title =
        rawTitle || (eventType === "agent.input.request" ? "Agent needs input" : "Agent reply");
      const body = formatBrowserBody(
        rawBody,
        eventType === "agent.input.request"
          ? "The agent is waiting for your response"
          : "New message from an agent",
      );
      const notification = new api(title, { body, tag });
      notification.onclick = () => {
        getWindow(runtime)?.focus();
      };
      return true;
    },

    reset() {
      seenTags.clear();
    },
  };
}
