import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Switch,
} from "@agentx/web-core/ui";
import { Download, RefreshCw, Save } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ToolUpdateSettings,
  ToolUpdatesOverview,
  ToolUpdatesState,
  ToolUpdateTarget,
} from "../../schema.ts";

export interface ToolUpdatesCardProps {
  overview: ToolUpdatesOverview | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  status: string | null;
  onSaveSettings: (settings: ToolUpdateSettings) => Promise<void>;
  onCheck: (tool: ToolUpdateTarget) => Promise<void>;
  onUpdate: (tool: ToolUpdateTarget) => Promise<void>;
}

function formatToolVersion(tool: ToolUpdatesState): string {
  const current =
    tool.currentVersion ||
    (tool.state === "checking" || tool.state === "updating"
      ? "checking"
      : tool.state === "error" || tool.state === "unavailable"
        ? "unavailable"
        : "not checked");
  return tool.latestVersion ? `${current} -> ${tool.latestVersion}` : current;
}

function summarizeToolUpdates(overview: ToolUpdatesOverview | null): string {
  if (!overview) return "Version status unavailable";
  const count = overview.tools.filter((t) => t.updateAvailable).length;
  if (count > 0) return `${count} update${count === 1 ? "" : "s"} available`;
  return overview.settings.autoEnabled
    ? `Auto updates at ${overview.settings.timeOfDay} ${overview.settings.timezone}`
    : "Automatic updates disabled";
}

export function ToolUpdatesCard({
  overview,
  loading,
  busy,
  error,
  status,
  onSaveSettings,
  onCheck,
  onUpdate,
}: ToolUpdatesCardProps) {
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [timeOfDay, setTimeOfDay] = useState("04:00");
  const [timezone, setTimezone] = useState("UTC");
  const [claudeEnabled, setClaudeEnabled] = useState(true);
  const [codexEnabled, setCodexEnabled] = useState(true);
  const [piEnabled, setPiEnabled] = useState(true);
  const [agyEnabled, setAgyEnabled] = useState(true);

  useEffect(() => {
    if (!overview) return;
    setAutoEnabled(overview.settings.autoEnabled);
    setTimeOfDay(overview.settings.timeOfDay);
    setTimezone(overview.settings.timezone);
    setClaudeEnabled(overview.settings.claudeEnabled);
    setCodexEnabled(overview.settings.codexEnabled);
    setPiEnabled(overview.settings.piEnabled);
    setAgyEnabled(overview.settings.agyEnabled);
  }, [overview]);

  const toolToggles: Array<{
    key: string;
    label: string;
    checked: boolean;
    onChange: (v: boolean) => void;
  }> = [
    {
      key: "claude",
      label: "Update Claude Code",
      checked: claudeEnabled,
      onChange: setClaudeEnabled,
    },
    { key: "codex", label: "Update Codex", checked: codexEnabled, onChange: setCodexEnabled },
    { key: "pi", label: "Update Pi", checked: piEnabled, onChange: setPiEnabled },
    {
      key: "agy",
      label: "Update Antigravity",
      checked: agyEnabled,
      onChange: setAgyEnabled,
    },
  ];

  return (
    <Card data-testid="system-ops-tools-card" className="gap-3 p-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3 p-0">
        <div>
          <CardTitle className="text-sm">Runtime Updates</CardTitle>
          <CardDescription className="text-xs">
            {loading ? "Loading versions…" : summarizeToolUpdates(overview)}
          </CardDescription>
        </div>
        <label
          htmlFor="system-ops-tool-auto"
          className="flex items-center gap-2 text-xs font-medium"
        >
          <Switch
            id="system-ops-tool-auto"
            checked={autoEnabled}
            disabled={loading || busy}
            aria-label="Enable automatic runtime updates"
            onCheckedChange={setAutoEnabled}
          />
          Auto
        </label>
      </CardHeader>

      <CardContent className="grid gap-3 p-0">
        <div className="grid gap-3 sm:grid-cols-[9rem_1fr]">
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-tool-time" className="text-xs">
              Daily time
            </Label>
            <Input
              id="system-ops-tool-time"
              type="time"
              value={timeOfDay}
              onChange={(e) => setTimeOfDay(e.target.value)}
              disabled={loading || busy}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-tool-tz" className="text-xs">
              Timezone
            </Label>
            <Input
              id="system-ops-tool-tz"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              disabled={loading || busy}
              placeholder="UTC or Asia/Shanghai"
            />
          </div>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {toolToggles.map((item) => (
            <label
              key={item.key}
              className="flex items-center gap-2 rounded-xl border-2 border-border bg-muted/40 px-3 py-2 text-xs font-medium"
            >
              <input
                type="checkbox"
                checked={item.checked}
                disabled={loading || busy}
                aria-label={item.label}
                onChange={(e) => item.onChange(e.currentTarget.checked)}
              />
              {item.label.replace(/^Update\s+/, "")}
            </label>
          ))}
        </div>

        <div className="grid gap-2">
          {(overview?.tools ?? []).map((tool) => (
            <div
              key={tool.tool}
              data-testid={`system-ops-tool-row-${tool.tool}`}
              className="grid gap-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {tool.displayName}{" "}
                  <code className="font-mono text-[11px] text-muted-foreground">
                    ({tool.command})
                  </code>
                </span>
                <Badge variant="outline" className="text-[10px]">
                  {tool.state}
                </Badge>
              </div>
              <p className="truncate text-muted-foreground">
                {formatToolVersion(tool)}
                {tool.message ? ` · ${tool.message}` : ""}
                {tool.runtimeResetPending ? " · restart pending" : ""}
              </p>
              {tool.lastError ? <p className="text-destructive">{tool.lastError}</p> : null}
            </div>
          ))}
        </div>

        {error ? (
          <p role="alert" className="text-xs font-medium text-destructive">
            {error}
          </p>
        ) : null}
        {status && !error ? (
          <p role="status" className="text-xs text-muted-foreground">
            {status}
          </p>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="system-ops-tool-check-btn"
            disabled={loading || busy}
            onClick={() => void onCheck("all")}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Check
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="system-ops-tool-update-btn"
            disabled={loading || busy}
            onClick={() => void onUpdate("all")}
          >
            <Download className="h-3.5 w-3.5" />
            Update
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="system-ops-tool-save-btn"
            disabled={loading || busy}
            onClick={() =>
              void onSaveSettings({
                autoEnabled,
                timeOfDay: timeOfDay.trim(),
                timezone: timezone.trim(),
                claudeEnabled,
                codexEnabled,
                piEnabled,
                agyEnabled,
              })
            }
          >
            <Save className="h-3.5 w-3.5" />
            Save Updates
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
