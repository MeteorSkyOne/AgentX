import type { ConversationType, Message } from "@agentx/protocol";
import { type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { createApiClient } from "../api/client.ts";
import { useExternalWebPlugins } from "../plugins/externalLoader.ts";
import { useAuthStore } from "../stores/authStore.ts";
import {
  hasMessageInPages,
  type MessagePage,
  removeMessageFromPages,
  upsertMessageInPages,
} from "../stores/messagePages.ts";
import { useNavStore } from "../stores/navStore.ts";
import { destroyClientSession } from "../stores/sessionLifecycle.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { emitWebKernelEvent, emitWebSessionReset } from "../stores/webEventHub.ts";
import { ChatView } from "./ChatView.tsx";
import { PluginsSettingsView } from "./PluginsSettingsView.tsx";
import { SidebarPanels } from "./SidebarPanels.tsx";

interface WsEnvelope {
  type: string;
  orgId?: string;
  conversationType?: ConversationType;
  conversationId?: string;
  payload: unknown;
}

export function AppShell() {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const setOrgId = useAuthStore((s) => s.setOrgId);
  const projectId = useNavStore((s) => s.projectId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectProject = useNavStore((s) => s.selectProject);
  const setActiveView = useNavStore((s) => s.setActiveView);
  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const applyEvent = useStreamStore((s) => s.applyEvent);
  const queryClient = useQueryClient();

  const api = useMemo(() => createApiClient(() => token), [token]);

  const orgsQuery = useQuery({
    queryKey: ["orgs", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.orgs(),
  });

  useEffect(() => {
    const firstOrg = orgsQuery.data?.[0]?.id;
    if (!orgId && firstOrg) setOrgId(firstOrg);
  }, [orgId, orgsQuery.data, setOrgId]);

  const projectsQuery = useQuery({
    queryKey: ["projects", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.projects(orgId) : Promise.resolve([])),
  });

  const pluginsQuery = useQuery({
    queryKey: ["plugins", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.plugins(),
  });
  useExternalWebPlugins(pluginsQuery.data, token);

  useEffect(() => {
    if (!pluginsQuery.data) return;
    const inactive = pluginsQuery.data
      .filter((p) => p.state !== "active" || !p.enabled)
      .map((p) => p.id);
    useSlotStore.getState().setInactivePluginIds(inactive);
  }, [pluginsQuery.data]);

  useEffect(() => {
    const firstProject = projectsQuery.data?.[0]?.id;
    if (!projectId && firstProject) selectProject(firstProject);
  }, [projectId, projectsQuery.data, selectProject]);

  // Live WebSocket bridge with envelope scoping, reconnect recovery, and expiry handling
  useEffect(() => {
    if (!token) return;
    let disposed = false;
    let ws: WebSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 250;
    let connectedOnce = false;

    const connect = () => {
      if (disposed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/api/ws?token=${encodeURIComponent(token)}`);
      ws.onopen = () => {
        backoffMs = 250;
        // Cancel any stale in-flight initial GET before invalidating so a slow pre-open snapshot
        // cannot resolve after first WS connect and hide tasks or plugin changes made while WS was retrying.
        void queryClient
          .cancelQueries({ queryKey: ["background-tasks"] })
          .then(() => queryClient.invalidateQueries({ queryKey: ["background-tasks"] }));
        void queryClient
          .cancelQueries({ queryKey: ["plugins"] })
          .then(() => queryClient.invalidateQueries({ queryKey: ["plugins"] }));
        // On reconnect, re-sync active conversation messages, pending questions, active runs, and queues
        if (connectedOnce) {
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
          applyEvent(env.type as never, env.payload as never, {
            conversationType: env.conversationType,
            conversationId: env.conversationId,
          });
          emitWebKernelEvent(env);
          const currentUserId = useAuthStore.getState().user?.id ?? null;
          const scopedMsgKey =
            currentUserId && env.conversationType && env.conversationId
              ? (["messages", currentUserId, env.conversationType, env.conversationId] as const)
              : null;
          if (env.type === "message.created" || env.type === "message.updated") {
            const payload = env.payload as { message?: Message } | null;
            if (scopedMsgKey && payload?.message?.id) {
              const incoming = payload.message;
              queryClient.setQueryData<InfiniteData<MessagePage>>(scopedMsgKey, (old) =>
                upsertMessageInPages(old, incoming),
              );
            } else if (scopedMsgKey) {
              void queryClient.invalidateQueries({ queryKey: scopedMsgKey });
            }
          }
          if (env.type === "message.deleted") {
            const payload = env.payload as { messageId?: string } | null;
            if (scopedMsgKey && payload?.messageId) {
              const deletedId = payload.messageId;
              queryClient.setQueryData<InfiniteData<MessagePage>>(scopedMsgKey, (old) =>
                removeMessageFromPages(old, deletedId),
              );
            } else if (scopedMsgKey) {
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
          if (
            env.type === "run.started" ||
            env.type === "run.completed" ||
            env.type === "run.canceled" ||
            env.type === "run.failed"
          ) {
            void queryClient.invalidateQueries({ queryKey: ["queued-prompts"] });
          }
          if (
            env.type === "run.completed" ||
            env.type === "run.canceled" ||
            env.type === "run.failed"
          ) {
            void queryClient.invalidateQueries({ queryKey: ["pending-input-requests"] });
            void queryClient.invalidateQueries({ queryKey: ["active-runs"] });
          }
          if (env.type === "plugin.state_changed" || env.type === "plugin.management_updated") {
            void queryClient
              .cancelQueries({ queryKey: ["plugins"] })
              .then(() => queryClient.invalidateQueries({ queryKey: ["plugins"] }));
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = (ev) => {
        if (disposed) return;
        if (ev.code === 4001 || ev.code === 4002) {
          void destroyClientSession(queryClient);
          return;
        }
        retryTimer = setTimeout(connect, backoffMs);
        backoffMs = Math.min(backoffMs * 2, 3_000);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      ws?.close();
      emitWebSessionReset();
    };
  }, [token, applyEvent, queryClient]);

  const activePluginView = projectViews.find((v) => v.id === activeViewId);
  const ActivePluginComponent = activePluginView?.component;

  return (
    <div style={{ display: "flex", height: "100vh", fontFamily: "system-ui, sans-serif" }}>
      <aside
        style={{
          width: 260,
          borderRight: "1px solid #e5e7eb",
          padding: 12,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 style={{ margin: 0 }}>AgentX v2</h3>
          <button
            type="button"
            onClick={async () => {
              await api.logout().catch(() => {});
              await destroyClientSession(queryClient);
            }}
          >
            Sign Out
          </button>
        </div>

        <div style={{ display: "grid", gap: 6 }}>
          <button
            type="button"
            onClick={() => setActiveView("chat")}
            style={{ fontWeight: activeViewId === "chat" ? 700 : 400, textAlign: "left" }}
          >
            # Chat
          </button>
          {projectViews.map((view) => (
            <button
              key={view.id}
              type="button"
              onClick={() => setActiveView(view.id)}
              style={{ fontWeight: activeViewId === view.id ? 700 : 400, textAlign: "left" }}
            >
              {view.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setActiveView("settings")}
            style={{ fontWeight: activeViewId === "settings" ? 700 : 400, textAlign: "left" }}
          >
            # Settings
          </button>
        </div>

        <SidebarPanels />
      </aside>

      <main style={{ flex: 1, minWidth: 0 }}>
        {activeViewId === "settings" ? (
          <PluginsSettingsView />
        ) : ActivePluginComponent ? (
          <ActivePluginComponent token={token} orgId={orgId} projectId={projectId} />
        ) : (
          <ChatView />
        )}
      </main>
    </div>
  );
}
