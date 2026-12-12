import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { ChatView } from "./ChatView.tsx";

export function AppShell() {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const setOrgId = useAuthStore((s) => s.setOrgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectProject = useNavStore((s) => s.selectProject);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const setActiveView = useNavStore((s) => s.setActiveView);
  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const applyEvent = useStreamStore((s) => s.applyEvent);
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

  const channelsQuery = useQuery({
    queryKey: ["channels", projectId],
    enabled: Boolean(token && projectId),
    queryFn: () => (projectId ? api.channels(projectId) : Promise.resolve([])),
  });

  // Live WebSocket bridge to useStreamStore + TanStack Query invalidation
  useEffect(() => {
    if (!token) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(
      `${proto}//${location.host}/api/ws?token=${encodeURIComponent(token)}`,
    );
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; payload: unknown };
        applyEvent(msg.type as never, msg.payload as never);
        if (msg.type === "message.created" || msg.type === "run.completed") {
          void queryClient.invalidateQueries({ queryKey: ["messages"] });
        }
      } catch {
        // ignore malformed frames
      }
    };
    return () => ws.close();
  }, [token, applyEvent, queryClient]);

  const activePluginView = projectViews.find((v) => v.id === activeViewId);
  const ActivePluginComponent = activePluginView?.component;

  return (
    <div style={{ display: "flex", height: "100vh", fontFamily: "system-ui, sans-serif" }}>
      <aside style={{ width: 240, borderRight: "1px solid #e5e7eb", padding: 12 }}>
        <h3 style={{ margin: "0 0 12px" }}>AgentX v2</h3>
        <div style={{ display: "grid", gap: 6, marginBottom: 16 }}>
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

        <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 6 }}>Channels</div>
        <div style={{ display: "grid", gap: 4 }}>
          {(channelsQuery.data ?? []).map((ch) => (
            <button
              key={ch.id}
              type="button"
              onClick={() => projectId && selectChannel(projectId, ch.id)}
              style={{
                textAlign: "left",
                fontWeight: channelId === ch.id && activeViewId === "chat" ? 700 : 400,
              }}
            >
              # {ch.name}
            </button>
          ))}
        </div>
      </aside>

      <main style={{ flex: 1, minWidth: 0 }}>
        {ActivePluginComponent ? <ActivePluginComponent /> : <ChatView />}
      </main>
    </div>
  );
}
