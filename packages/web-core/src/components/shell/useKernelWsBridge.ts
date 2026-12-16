import type { ConversationType, Message } from "@agentx/protocol";
import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  buildKernelWsUrl,
  computeReconnectDelayMs,
  type WsConnectionStatus,
} from "../../api/wsClient.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useChatStore } from "../../stores/chatStore.ts";
import {
  hasMessageInPages,
  type MessagePage,
  removeMessageFromPages,
  upsertMessageInPages,
} from "../../stores/messagePages.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { destroyClientSession } from "../../stores/sessionLifecycle.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { emitWebKernelEvent, emitWebSessionReset } from "../../stores/webEventHub.ts";
import { getSystemCommandName, isSystemCommandMessage } from "../chat/commandMetadata.ts";

interface WsEnvelope {
  type: string;
  orgId?: string;
  conversationType?: ConversationType;
  conversationId?: string;
  payload: unknown;
}

export function useKernelWsBridge(token: string | null): {
  wsStatus: WsConnectionStatus;
  reconnectCount: number;
} {
  const applyEvent = useStreamStore((s) => s.applyEvent);
  const queryClient = useQueryClient();
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>("disconnected");
  const [reconnectCount, setReconnectCount] = useState(0);

  useEffect(() => {
    if (!token) {
      setWsStatus("disconnected");
      return;
    }
    let disposed = false;
    let ws: WebSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let connectedOnce = false;

    const connect = () => {
      if (disposed) return;
      setWsStatus(connectedOnce ? "reconnecting" : "connecting");
      ws = new WebSocket(buildKernelWsUrl(token));
      ws.onopen = () => {
        attempt = 0;
        setWsStatus("connected");
        void queryClient
          .cancelQueries({ queryKey: ["background-tasks"] })
          .then(() => queryClient.invalidateQueries({ queryKey: ["background-tasks"] }));
        void queryClient
          .cancelQueries({ queryKey: ["plugins"] })
          .then(() => queryClient.invalidateQueries({ queryKey: ["plugins"] }));
        if (connectedOnce) {
          setReconnectCount((c) => c + 1);
          void queryClient.invalidateQueries({ queryKey: ["messages"], refetchType: "active" });
          void queryClient.invalidateQueries({ queryKey: ["pending-input-requests"] });
          void queryClient.invalidateQueries({ queryKey: ["active-runs"] });
          void queryClient.invalidateQueries({ queryKey: ["queued-prompts"] });
        }
        connectedOnce = true;
      };
      ws.onmessage = (ev) => {
        try {
          const env = JSON.parse(String(ev.data)) as WsEnvelope;
          if (env.type === "typing") {
            emitWebKernelEvent(env);
            return;
          }
          applyEvent(env.type as never, env.payload as never, {
            conversationType: env.conversationType,
            conversationId: env.conversationId,
          });
          emitWebKernelEvent(env);
          const uid = useAuthStore.getState().user?.id ?? null;
          const scopedMsgKey =
            uid && env.conversationType && env.conversationId
              ? (["messages", uid, env.conversationType, env.conversationId] as const)
              : null;
          if ((env.type === "message.created" || env.type === "message.updated") && scopedMsgKey) {
            const payload = env.payload as { message?: Message } | null;
            if (payload?.message?.id) {
              const incoming = payload.message;
              if (env.type === "message.updated") {
                useChatStore
                  .getState()
                  .syncReplyTo(scopedMsgKey.slice(1).join(":"), incoming.id, incoming);
              }
              queryClient.setQueryData<InfiniteData<MessagePage>>(scopedMsgKey, (old) =>
                upsertMessageInPages(
                  old,
                  incoming,
                  env.type === "message.updated" ? "update" : "create",
                ),
              );
              if (
                env.type === "message.created" &&
                env.conversationType === "channel" &&
                env.conversationId
              ) {
                const nav = useNavStore.getState();
                const isViewingChannel =
                  nav.activeViewId === "chat" &&
                  !nav.threadId &&
                  nav.channelId === env.conversationId;
                if (!isViewingChannel && incoming.senderId !== uid) {
                  const chat = useChatStore.getState();
                  chat.incrementChannelUnread(env.conversationId);
                  const convKey = `${uid}:channel:${env.conversationId}`;
                  if (!chat.unreadDividerByConv[convKey]) {
                    chat.setUnreadDivider(convKey, incoming.id);
                  }
                }
              }
              if (env.type === "message.created" && isSystemCommandMessage(incoming)) {
                void queryClient.invalidateQueries({
                  queryKey: ["conversation-context", uid, env.conversationType, env.conversationId],
                });
                const cmdName = getSystemCommandName(incoming);
                if (cmdName === "model" || cmdName === "effort" || !cmdName) {
                  void queryClient.invalidateQueries({ queryKey: ["agents"] });
                }
                if (cmdName === "stop" || cmdName === "cancel") {
                  void queryClient.invalidateQueries({
                    queryKey: ["queued-prompts", uid, env.conversationType, env.conversationId],
                  });
                  void queryClient.invalidateQueries({
                    queryKey: ["active-runs", uid, env.conversationType, env.conversationId],
                  });
                }
              }
            } else {
              void queryClient.invalidateQueries({ queryKey: scopedMsgKey });
            }
          }
          if (env.type === "message.deleted" && scopedMsgKey) {
            const payload = env.payload as { messageId?: string } | null;
            if (payload?.messageId) {
              const deletedId = payload.messageId;
              useChatStore.getState().syncReplyTo(scopedMsgKey.slice(1).join(":"), deletedId, null);
              queryClient.setQueryData<InfiniteData<MessagePage>>(scopedMsgKey, (old) =>
                removeMessageFromPages(old, deletedId),
              );
            } else {
              void queryClient.invalidateQueries({ queryKey: scopedMsgKey });
            }
          }
          if (env.type === "run.completed" && scopedMsgKey) {
            const payload = env.payload as { messageId?: string } | null;
            const cached = queryClient.getQueryData<InfiniteData<MessagePage>>(scopedMsgKey);
            if (payload?.messageId && cached && !hasMessageInPages(cached, payload.messageId)) {
              void queryClient.invalidateQueries({ queryKey: scopedMsgKey });
            }
          }
          const hasConvScope = Boolean(uid && env.conversationType && env.conversationId);
          if (
            env.type === "run.started" ||
            env.type === "run.completed" ||
            env.type === "run.canceled" ||
            env.type === "run.failed"
          ) {
            void queryClient.invalidateQueries({
              queryKey: hasConvScope
                ? ["queued-prompts", uid, env.conversationType, env.conversationId]
                : ["queued-prompts"],
            });
          }
          if (
            env.type === "run.completed" ||
            env.type === "run.canceled" ||
            env.type === "run.failed"
          ) {
            void queryClient.invalidateQueries({
              queryKey: hasConvScope
                ? ["pending-input-requests", uid, env.conversationType, env.conversationId]
                : ["pending-input-requests"],
            });
            void queryClient.invalidateQueries({
              queryKey: hasConvScope
                ? ["active-runs", uid, env.conversationType, env.conversationId]
                : ["active-runs"],
            });
          }
          if (env.type === "plugin.state_changed" || env.type === "plugin.management_updated") {
            void queryClient
              .cancelQueries({ queryKey: ["plugins"] })
              .then(() => queryClient.invalidateQueries({ queryKey: ["plugins"] }));
          }
        } catch {
          // ignore malformed WS frames
        }
      };
      ws.onclose = (ev) => {
        if (disposed) return;
        if (ev.code === 4001 || ev.code === 4002) {
          setWsStatus("disconnected");
          void destroyClientSession(queryClient);
          return;
        }
        setWsStatus("reconnecting");
        retryTimer = setTimeout(connect, computeReconnectDelayMs(attempt++));
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      ws?.close();
      setWsStatus("disconnected");
      emitWebSessionReset();
    };
  }, [token, applyEvent, queryClient]);

  return { wsStatus, reconnectCount };
}
