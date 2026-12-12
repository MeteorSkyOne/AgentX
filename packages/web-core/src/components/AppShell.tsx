import type { ConversationType } from "@agentx/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { ChatView } from "./ChatView.tsx";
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
  const orgId = useAuthStore((s) => s.orgId);
  const setOrgId = useAuthStore((s) => s.setOrgId);
  const clearSession = useAuthStore((s) => s.clearSession);
  const projectId = useNavStore((s) => s.projectId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectProject = useNavStore((s) => s.selectProject);
  const setActiveView = useNavStore((s) => s.setActiveView);
  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const applyEvent = useStreamStore((s) => s.applyEvent);
  const resetStreams = useStreamStore((s) => s.reset);
  const queryClient = useQueryClient();

  const api = createApiClient(() => token);

  const orgsQuery = useQuery({
    queryKey: ["orgs"],
    enabled: Boolean(token),
    queryFn: () => api.orgs(),
  });

  useEffect(() => {
    const firstOrg = orgsQuery.data?.[0]?.id;
    if (!orgId && firstOrg) setOrgId(firstOrg);
  }, [orgId, orgsQuery.data, setOrgId]);

  const projectsQuery = useQuery({
    queryKey: ["projects", orgId],
    enabled: Boolean(token && orgId),
    queryFn: () => (orgId ? api.projects(orgId) : Promise.resolve([])),
  });

  useEffect(() => {
    const firstProject = projectsQuery.data?.[0]?.id;
    if (!projectId && firstProject) selectProject(firstProject);
  }, [projectId, projectsQuery.data, selectProject]);

  // Live WebSocket bridge with envelope scoping and automatic reconnect
  useEffect(() => {
    if (!token) return;
    let disposed = false;
    let ws: WebSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 300;

    const connect = () => {
      if (disposed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/api/ws?token=${encodeURIComponent(token)}`);
      ws.onopen = () => {
        backoffMs = 300;
      };
      ws.onmessage = (ev) => {
        try {
          const env = JSON.parse(String(ev.data)) as WsEnvelope;
          applyEvent(env.type as never, env.payload as never, {
            conversationType: env.conversationType,
            conversationId: env.conversationId,
          });
          if (env.type === "message.created" || env.type === "run.completed") {
            void queryClient.invalidateQueries({ queryKey: ["messages"] });
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = (ev) => {
        if (disposed || ev.code === 4001) return;
        retryTimer = setTimeout(connect, backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5_000);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      ws?.close();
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
              resetStreams();
              clearSession();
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
        </div>

        <SidebarPanels />
      </aside>

      <main style={{ flex: 1, minWidth: 0 }}>
        {ActivePluginComponent ? (
          <ActivePluginComponent token={token} orgId={orgId} projectId={projectId} />
        ) : (
          <ChatView />
        )}
      </main>
    </div>
  );
}
