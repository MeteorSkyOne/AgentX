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
  Select,
  Switch,
} from "@agentx/web-core/ui";
import { Download, RefreshCw, Save } from "lucide-react";
import { useEffect, useState } from "react";
import type { SelfUpdateChannel, SelfUpdateOverview, SelfUpdateSettings } from "../../schema.ts";

export interface SelfUpdateCardProps {
  overview: SelfUpdateOverview | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  status: string | null;
  onSaveSettings: (settings: SelfUpdateSettings) => Promise<void>;
  onCheck: () => Promise<void>;
  onUpdate: () => Promise<void>;
}

function summarizeSelfUpdate(overview: SelfUpdateOverview | null): string {
  if (!overview) return "Version status unavailable";
  if (overview.status.updateAvailable) return "Update available";
  if (overview.status.restartRequired) return "Restart required";
  return overview.settings.autoEnabled
    ? `Auto updates at ${overview.settings.timeOfDay} ${overview.settings.timezone}`
    : "Automatic updates disabled";
}

export function SelfUpdateCard({
  overview,
  loading,
  busy,
  error,
  status,
  onSaveSettings,
  onCheck,
  onUpdate,
}: SelfUpdateCardProps) {
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [timeOfDay, setTimeOfDay] = useState("04:00");
  const [timezone, setTimezone] = useState("UTC");
  const [channel, setChannel] = useState<SelfUpdateChannel>("release");
  const [proxyUrl, setProxyUrl] = useState("");
  const [proxyCaFile, setProxyCaFile] = useState("");

  useEffect(() => {
    if (!overview) return;
    setAutoEnabled(overview.settings.autoEnabled);
    setTimeOfDay(overview.settings.timeOfDay);
    setTimezone(overview.settings.timezone);
    setChannel(overview.settings.channel);
    setProxyUrl(overview.settings.proxyUrl);
    setProxyCaFile(overview.settings.proxyCaFile);
  }, [overview]);

  const effectiveError = error ?? overview?.status.lastError ?? null;

  return (
    <Card data-testid="system-ops-self-card" className="gap-3 p-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3 p-0">
        <div>
          <CardTitle className="text-sm">AgentX Self-Update</CardTitle>
          <CardDescription className="text-xs">
            {loading ? "Loading version…" : summarizeSelfUpdate(overview)}
          </CardDescription>
        </div>
        <label
          htmlFor="system-ops-self-auto"
          className="flex items-center gap-2 text-xs font-medium"
        >
          <Switch
            id="system-ops-self-auto"
            checked={autoEnabled}
            disabled={loading || busy}
            aria-label="Enable automatic AgentX updates"
            onCheckedChange={setAutoEnabled}
          />
          Auto
        </label>
      </CardHeader>

      <CardContent className="grid gap-3 p-0">
        <div className="grid gap-3 sm:grid-cols-[9rem_1fr_9rem]">
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-self-time" className="text-xs">
              Daily time
            </Label>
            <Input
              id="system-ops-self-time"
              type="time"
              value={timeOfDay}
              onChange={(e) => setTimeOfDay(e.target.value)}
              disabled={loading || busy}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-self-tz" className="text-xs">
              Timezone
            </Label>
            <Input
              id="system-ops-self-tz"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              disabled={loading || busy}
              placeholder="UTC or Asia/Shanghai"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-self-channel" className="text-xs">
              Channel
            </Label>
            <Select
              id="system-ops-self-channel"
              value={channel}
              disabled={loading || busy}
              onChange={(e) => setChannel(e.target.value as SelfUpdateChannel)}
            >
              <option value="release">Release</option>
              <option value="dev">Dev</option>
            </Select>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-self-proxy" className="text-xs">
              Proxy URL
            </Label>
            <Input
              id="system-ops-self-proxy"
              value={proxyUrl}
              onChange={(e) => setProxyUrl(e.target.value)}
              disabled={loading || busy}
              placeholder="http://127.0.0.1:7890"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-self-ca" className="text-xs">
              Additional CA certificate file (PEM)
            </Label>
            <Input
              id="system-ops-self-ca"
              value={proxyCaFile}
              onChange={(e) => setProxyCaFile(e.target.value)}
              disabled={loading || busy}
              placeholder="/path/to/ca.pem"
            />
          </div>
        </div>

        <div className="grid gap-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">AgentX</span>
            <Badge variant="outline" className="text-[10px]">
              {overview?.status.state ?? "idle"}
            </Badge>
          </div>
          <p className="truncate text-muted-foreground">
            {overview?.status.currentVersion ?? "unknown"}
            {overview?.status.latestVersion ? ` -> ${overview.status.latestVersion}` : ""}
            {overview?.status.restartRequired ? " · restart required" : ""}
          </p>
        </div>

        {effectiveError ? (
          <p role="alert" className="text-xs font-medium text-destructive">
            {effectiveError}
          </p>
        ) : null}
        {!effectiveError && (status || overview?.status.message) ? (
          <p role="status" className="text-xs text-muted-foreground">
            {status ?? overview?.status.message}
          </p>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="system-ops-self-check-btn"
            disabled={loading || busy}
            onClick={() => void onCheck()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Check
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="system-ops-self-update-btn"
            disabled={loading || busy}
            onClick={() => void onUpdate()}
          >
            <Download className="h-3.5 w-3.5" />
            Update
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="system-ops-self-save-btn"
            disabled={loading || busy}
            onClick={() =>
              void onSaveSettings({
                autoEnabled,
                timeOfDay: timeOfDay.trim(),
                timezone: timezone.trim(),
                channel,
                proxyUrl: proxyUrl.trim(),
                proxyCaFile: proxyCaFile.trim(),
              })
            }
          >
            <Save className="h-3.5 w-3.5" />
            Save Self-Update
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
