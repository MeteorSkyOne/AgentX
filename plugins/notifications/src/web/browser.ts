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
  const suppressedTriggerIds = new Set<string>();

  return {
    handleEvent(event) {
      if (event.type === "message.created") {
        const payloadRec = asRecord(event.payload);
        const msgRec = asRecord(payloadRec?.message);
        if (!msgRec) return false;
        const id = typeof msgRec.id === "string" ? msgRec.id : "";
        const senderType = typeof msgRec.senderType === "string" ? msgRec.senderType : "";
        const body = typeof msgRec.body === "string" ? msgRec.body : "";
        const replyToId = typeof msgRec.replyToId === "string" ? msgRec.replyToId : null;
        const metadata = asRecord(msgRec.metadata) ?? {};
        if (!id) return false;

        if (senderType === "user") {
          if (isNotificationSuppressed(metadata)) {
            trackBoundedSet(suppressedTriggerIds, id, MAX_SEEN_BROWSER_TAGS);
          }
          return false;
        }
        if (senderType !== "agent") return false;
        if (replyToId && suppressedTriggerIds.has(replyToId)) return false;

        const tag = `agentx:${id}`;
        if (seenTags.has(tag)) return false;
        trackBoundedSet(seenTags, tag, MAX_SEEN_BROWSER_TAGS);

        return showAgentMessageBrowserNotification(
          { id, senderType: "agent", body, metadata },
          undefined,
          runtime,
        );
      }

      if (event.type === "run.input_request") {
        const rec = asRecord(event.payload);
        const questionId = typeof rec?.questionId === "string" ? rec.questionId : "";
        const question = typeof rec?.question === "string" ? rec.question : "";
        if (!questionId) return false;

        const tag = `agentx:input:${questionId}`;
        if (seenTags.has(tag)) return false;
        trackBoundedSet(seenTags, tag, MAX_SEEN_BROWSER_TAGS);

        return showAgentInputRequestBrowserNotification(
          { questionId, question },
          undefined,
          runtime,
        );
      }

      return false;
    },

    reset() {
      seenTags.clear();
      suppressedTriggerIds.clear();
    },
  };
}
