import type { PluginSource } from "@agentx/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { Card } from "../../ui/card.tsx";
import { cn } from "../../ui/cn.ts";
import { Select } from "../../ui/select.tsx";
import { PluginConfigForm } from "../PluginConfigForm.tsx";

const SOURCE_FILTERS: Array<"all" | PluginSource> = ["all", "builtin", "local", "npm", "git"];

export interface PluginsSettingsViewProps {
  showSections?: boolean;
}

export function PluginsSettingsView({ showSections = true }: PluginsSettingsViewProps) {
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
      className="grid h-full gap-5 overflow-y-auto bg-background p-5 text-foreground"
    >
      <section className="grid content-start gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-bold">Plugins &amp; Settings</h2>
            <p className="text-xs text-muted-foreground">
              Manage built-in, local, npm, and git plugins, audit permissions, and edit scoped
              configuration.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label
              htmlFor="plugins-source-filter"
              className="text-xs font-semibold text-muted-foreground"
            >
              Source:
            </label>
            <Select
              id="plugins-source-filter"
              aria-label="Filter plugins by source"
              className="w-28"
              selectClassName="h-8 text-xs"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as "all" | PluginSource)}
            >
              {SOURCE_FILTERS.map((src) => (
                <option key={src} value={src}>
                  {src}
                </option>
              ))}
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["plugins"] })}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", pluginsQuery.isFetching && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        {actionError ? (
          <div
            role="alert"
            className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
          >
            {actionError}
          </div>
        ) : null}

        {pluginsQuery.isLoading ? (
          <div className="text-xs text-muted-foreground">Loading plugins…</div>
        ) : null}

        <div className="grid gap-2.5">
          {filtered.map((plugin) => {
            const busy = busyPluginId === plugin.id;
            const stateTone =
              plugin.state === "active"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : plugin.state === "failed"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "text-muted-foreground";
            return (
              <Card
                key={plugin.id}
                data-testid={`plugin-card-${plugin.id}`}
                className="gap-2 p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-display text-sm">{plugin.name}</strong>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                        {plugin.id}
                      </code>
                      <span className="text-xs text-muted-foreground">v{plugin.version}</span>
                      <Badge variant="secondary" className="text-[10px]">
                        {plugin.source}
                      </Badge>
                      <Badge variant="outline" className="text-[10px]">
                        {plugin.mode}
                      </Badge>
                      <Badge variant="outline" className={cn("text-[10px]", stateTone)}>
                        {plugin.state}
                      </Badge>
                    </div>
                    {plugin.description ? (
                      <p className="text-xs text-muted-foreground">{plugin.description}</p>
                    ) : null}
                    <p className="text-[11px] text-muted-foreground">
                      Permissions:{" "}
                      {plugin.permissions.length > 0 ? plugin.permissions.join(", ") : "none"}
                    </p>
                    {plugin.error ? (
                      <p className="text-xs font-medium text-destructive">Error: {plugin.error}</p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {plugin.state === "active" ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction(plugin.id, "disable")}
                      >
                        Disable
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction(plugin.id, "enable")}
                      >
                        Enable
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || plugin.state !== "active"}
                      onClick={() => void runAction(plugin.id, "reload")}
                    >
                      Reload
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setConfiguringId((cur) => (cur === plugin.id ? null : plugin.id))
                      }
                    >
                      Configure
                    </Button>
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
              </Card>
            );
          })}
        </div>
      </section>

      {showSections && settingsSections.length > 0 ? (
        <section className="grid content-start gap-3">
          <h3 className="font-display text-base font-bold">Plugin Settings Sections</h3>
          {settingsSections.map((section) => {
            const SectionComponent = section.component;
            return (
              <Card
                key={`${section.pluginId}:${section.id}`}
                data-testid={`settings-section-${section.id}`}
                className="gap-2 p-4"
              >
                <h4 className="font-display text-sm font-bold">{section.label}</h4>
                <SectionComponent
                  token={token}
                  orgId={orgId}
                  projectId={projectId}
                  {...(section.props ?? {})}
                />
              </Card>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
