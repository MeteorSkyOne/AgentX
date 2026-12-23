import { Card } from "@agentx/web-core/ui";
import { ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  SelfUpdateOverview,
  SelfUpdateSettings,
  ServerSettings,
  ServerSettingsUpdateInput,
  ToolUpdateSettings,
  ToolUpdatesOverview,
  ToolUpdateTarget,
} from "../../schema.ts";
import { createSystemOpsClient, SystemOpsApiError } from "./client.ts";
import { SelfUpdateCard } from "./SelfUpdateCard.tsx";
import { ServerSettingsCard } from "./ServerSettingsCard.tsx";
import { ToolUpdatesCard } from "./ToolUpdatesCard.tsx";

export interface SystemOpsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function SystemOpsView({ token = null, orgId = null }: SystemOpsViewProps) {
  const client = useMemo(() => createSystemOpsClient(() => token), [token]);

  const [loading, setLoading] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [serverSettings, setServerSettings] = useState<ServerSettings | null>(null);
  const [serverSaving, setServerSaving] = useState(false);
  const [serverRestarting, setServerRestarting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<string | null>(null);

  const [toolUpdates, setToolUpdates] = useState<ToolUpdatesOverview | null>(null);
  const [toolBusy, setToolBusy] = useState(false);
  const [toolError, setToolError] = useState<string | null>(null);
  const [toolStatus, setToolStatus] = useState<string | null>(null);

  const [selfUpdate, setSelfUpdate] = useState<SelfUpdateOverview | null>(null);
  const [selfBusy, setSelfBusy] = useState(false);
  const [selfError, setSelfError] = useState<string | null>(null);
  const [selfStatus, setSelfStatus] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!token || !orgId) return;
    setLoading(true);
    setForbidden(false);
    setLoadError(null);
    try {
      const [srv, tools, self] = await Promise.all([
        client.getServerSettings(orgId),
        client.getToolUpdates(orgId),
        client.getSelfUpdate(orgId),
      ]);
      setServerSettings(srv);
      setToolUpdates(tools);
      setSelfUpdate(self);
    } catch (err) {
      if (err instanceof SystemOpsApiError && (err.status === 403 || err.status === 404)) {
        setForbidden(true);
      } else {
        setLoadError(err instanceof Error ? err.message : "Failed to load system settings");
      }
    } finally {
      setLoading(false);
    }
  }, [client, orgId, token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!token || !orgId) {
    return (
      <div data-testid="system-ops-view" className="p-4 text-xs text-muted-foreground">
        Select an organization to manage system and update settings.
      </div>
    );
  }

  if (forbidden) {
    return (
      <div data-testid="system-ops-view" className="p-2">
        <Card className="flex flex-row items-center gap-3 p-4 text-xs text-muted-foreground">
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
          <span>
            Instance administrator privileges are required to view or modify system settings.
          </span>
        </Card>
      </div>
    );
  }

  const handleSaveServer = async (input: ServerSettingsUpdateInput) => {
    setServerSaving(true);
    setServerError(null);
    setServerStatus(null);
    try {
      const next = await client.updateServerSettings(orgId, input);
      setServerSettings(next);
      setServerStatus("Server settings saved");
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "Failed to save server settings");
    } finally {
      setServerSaving(false);
    }
  };

  const handleRestartServer = async () => {
    setServerRestarting(true);
    setServerError(null);
    setServerStatus(null);
    try {
      await client.restartServer(orgId);
      setServerStatus("Server restart initiated");
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "Failed to restart server");
    } finally {
      setServerRestarting(false);
    }
  };

  const handleSaveToolSettings = async (input: ToolUpdateSettings) => {
    setToolBusy(true);
    setToolError(null);
    setToolStatus(null);
    try {
      const next = await client.updateToolUpdateSettings(orgId, input);
      setToolUpdates(next);
      setToolStatus("Runtime update schedule saved");
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to save tool update settings");
    } finally {
      setToolBusy(false);
    }
  };

  const handleCheckTools = async (tool: ToolUpdateTarget) => {
    setToolBusy(true);
    setToolError(null);
    setToolStatus(null);
    try {
      const next = await client.checkToolUpdates(orgId, tool);
      setToolUpdates(next);
      setToolStatus("Runtime versions checked");
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to check tool updates");
    } finally {
      setToolBusy(false);
    }
  };

  const handleUpdateTools = async (tool: ToolUpdateTarget) => {
    setToolBusy(true);
    setToolError(null);
    setToolStatus(null);
    try {
      const next = await client.runToolUpdates(orgId, tool);
      setToolUpdates(next);
      setToolStatus("Runtime update completed");
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to update tools");
    } finally {
      setToolBusy(false);
    }
  };

  const handleSaveSelfSettings = async (input: SelfUpdateSettings) => {
    setSelfBusy(true);
    setSelfError(null);
    setSelfStatus(null);
    try {
      const next = await client.updateSelfUpdateSettings(orgId, input);
      setSelfUpdate(next);
      setSelfStatus("Self-update settings saved");
    } catch (err) {
      setSelfError(err instanceof Error ? err.message : "Failed to save self-update settings");
    } finally {
      setSelfBusy(false);
    }
  };

  const handleCheckSelf = async () => {
    setSelfBusy(true);
    setSelfError(null);
    setSelfStatus(null);
    try {
      const next = await client.checkSelfUpdate(orgId);
      setSelfUpdate(next);
      setSelfStatus("Release check finished");
    } catch (err) {
      setSelfError(err instanceof Error ? err.message : "Failed to check AgentX updates");
    } finally {
      setSelfBusy(false);
    }
  };

  const handleRunSelfUpdate = async () => {
    setSelfBusy(true);
    setSelfError(null);
    setSelfStatus(null);
    try {
      const next = await client.runSelfUpdate(orgId);
      setSelfUpdate(next);
      setSelfStatus(next.status.message ?? "Self-update finished");
    } catch (err) {
      setSelfError(err instanceof Error ? err.message : "Failed to run self-update");
    } finally {
      setSelfBusy(false);
    }
  };

  return (
    <div data-testid="system-ops-view" className="grid gap-4">
      {loadError ? (
        <p role="alert" className="text-xs font-medium text-destructive">
          {loadError}
        </p>
      ) : null}

      <ServerSettingsCard
        settings={serverSettings}
        loading={loading}
        saving={serverSaving}
        restarting={serverRestarting}
        error={serverError}
        status={serverStatus}
        onSave={handleSaveServer}
        onRestart={handleRestartServer}
      />

      <ToolUpdatesCard
        overview={toolUpdates}
        loading={loading}
        busy={toolBusy}
        error={toolError}
        status={toolStatus}
        onSaveSettings={handleSaveToolSettings}
        onCheck={handleCheckTools}
        onUpdate={handleUpdateTools}
      />

      <SelfUpdateCard
        overview={selfUpdate}
        loading={loading}
        busy={selfBusy}
        error={selfError}
        status={selfStatus}
        onSaveSettings={handleSaveSelfSettings}
        onCheck={handleCheckSelf}
        onUpdate={handleRunSelfUpdate}
      />
    </div>
  );
}
