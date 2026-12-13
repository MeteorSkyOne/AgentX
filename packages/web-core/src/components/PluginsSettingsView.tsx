import type { PluginSource } from "@agentx/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import { PluginConfigForm } from "./PluginConfigForm.tsx";

const SOURCE_FILTERS: Array<"all" | PluginSource> = ["all", "builtin", "local", "npm", "git"];

export function PluginsSettingsView() {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const settingsSections = useSlotStore((s) => s.slots["settings.sections"]);
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [sourceFilter, setSourceFilter] = useState<"all" | PluginSource>("all");
  const [configuringId, setConfiguringId] = useState<string | null>(null);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const pluginsQuery = useQuery({
    queryKey: ["plugins", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.plugins(),
  });

  const plugins = pluginsQuery.data ?? [];
  const filtered =
    sourceFilter === "all" ? plugins : plugins.filter((p) => p.source === sourceFilter);

  const runAction = async (pluginId: string, action: "enable" | "disable" | "reload") => {
    setBusyPluginId(pluginId);
    setActionError(null);
    try {
      if (action === "enable") {
        await api.enablePlugin(pluginId);
      } else if (action === "disable") {
        await api.disablePlugin(pluginId);
      } else {
        await api.reloadPlugin(pluginId);
      }
      await queryClient.invalidateQueries({ queryKey: ["plugins"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPluginId(null);
    }
  };

  return (
    <div
      data-testid="plugins-settings-view"
      style={{ padding: 20, height: "100%", overflowY: "auto", display: "grid", gap: 20 }}
    >
      <section style={{ display: "grid", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h2 style={{ margin: 0 }}>Plugins &amp; Settings</h2>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "#6b7280" }}>
              Manage built-in, local, npm, and git plugins, audit permissions, and edit scoped
              configuration.
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label style={{ fontSize: 13 }}>
              Source:{" "}
              <select
                aria-label="Filter plugins by source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value as "all" | PluginSource)}
              >
                {SOURCE_FILTERS.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["plugins"] })}
            >
              Refresh
            </button>
          </div>
        </div>

        {actionError ? (
          <div
            role="alert"
            style={{
              padding: 10,
              borderRadius: 6,
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#b91c1c",
              fontSize: 13,
            }}
          >
            {actionError}
          </div>
        ) : null}

        {pluginsQuery.isLoading ? <div>Loading plugins…</div> : null}

        <div style={{ display: "grid", gap: 10 }}>
          {filtered.map((plugin) => {
            const busy = busyPluginId === plugin.id;
            const stateColor =
              plugin.state === "active"
                ? "#15803d"
                : plugin.state === "failed"
                  ? "#b91c1c"
                  : "#6b7280";
            return (
              <div
                key={plugin.id}
                data-testid={`plugin-card-${plugin.id}`}
                style={{
                  border: "1px solid #e5e7eb",
                  borderRadius: 8,
                  padding: 12,
                  background: "#fff",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    gap: 12,
                  }}
                >
                  <div>
                    <div
                      style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
                    >
                      <strong>{plugin.name}</strong>
                      <code style={{ fontSize: 12 }}>{plugin.id}</code>
                      <span style={{ fontSize: 12, color: "#6b7280" }}>v{plugin.version}</span>
                      <span
                        style={{
                          fontSize: 11,
                          padding: "2px 6px",
                          borderRadius: 4,
                          background: "#f3f4f6",
                        }}
                      >
                        {plugin.source}
                      </span>
                      <span
                        style={{
                          fontSize: 11,
                          padding: "2px 6px",
                          borderRadius: 4,
                          background: "#eff6ff",
                        }}
                      >
                        {plugin.mode}
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 600, color: stateColor }}>
                        {plugin.state}
                      </span>
                    </div>
                    {plugin.description ? (
                      <div style={{ fontSize: 13, color: "#4b5563", marginTop: 4 }}>
                        {plugin.description}
                      </div>
                    ) : null}
                    <div style={{ fontSize: 11, color: "#6b7280", marginTop: 6 }}>
                      Permissions:{" "}
                      {plugin.permissions.length > 0 ? plugin.permissions.join(", ") : "none"}
                    </div>
                    {plugin.error ? (
                      <div style={{ fontSize: 12, color: "#b91c1c", marginTop: 4 }}>
                        Error: {plugin.error}
                      </div>
                    ) : null}
                  </div>

                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    {plugin.state === "active" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runAction(plugin.id, "disable")}
                      >
                        Disable
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runAction(plugin.id, "enable")}
                      >
                        Enable
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy || plugin.state !== "active"}
                      onClick={() => void runAction(plugin.id, "reload")}
                    >
                      Reload
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setConfiguringId((cur) => (cur === plugin.id ? null : plugin.id))
                      }
                    >
                      Configure
                    </button>
                  </div>
                </div>

                {configuringId === plugin.id ? (
                  <PluginConfigForm
                    pluginId={plugin.id}
                    token={token}
                    orgId={orgId}
                    configJsonSchema={plugin.configJsonSchema}
                    onClose={() => setConfiguringId(null)}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {settingsSections.length > 0 ? (
        <section style={{ display: "grid", gap: 12 }}>
          <h3 style={{ margin: 0 }}>Plugin Settings Sections</h3>
          {settingsSections.map((section) => {
            const SectionComponent = section.component;
            return (
              <div
                key={`${section.pluginId}:${section.id}`}
                data-testid={`settings-section-${section.id}`}
                style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: 12 }}
              >
                <h4 style={{ margin: "0 0 8px" }}>{section.label}</h4>
                <SectionComponent token={token} orgId={orgId} projectId={projectId} />
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
