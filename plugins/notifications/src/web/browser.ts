import type { InputRequestPayload, Message } from "@agentx/protocol";
import { isNotificationSuppressed, isTeamDiscussionMetadata } from "../schema.ts";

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
