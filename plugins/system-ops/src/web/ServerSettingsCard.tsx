import {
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
import { RotateCw, Save, Server, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import type { RuntimeCommands, ServerSettings, ServerSettingsUpdateInput } from "../../schema.ts";
import { RuntimeCommandFields, TlsMaterialFields } from "./ServerSettingsFields.tsx";

export interface ServerSettingsCardProps {
  settings: ServerSettings | null;
  loading: boolean;
  saving: boolean;
  restarting: boolean;
  error: string | null;
  status: string | null;
  onSave: (input: ServerSettingsUpdateInput) => Promise<void>;
  onRestart: () => Promise<void>;
}

function isValidPort(raw: string): boolean {
  if (!/^\d+$/.test(raw.trim())) return false;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function ServerSettingsCard({
  settings,
  loading,
  saving,
  restarting,
  error,
  status,
  onSave,
  onRestart,
}: ServerSettingsCardProps) {
  const [listenIp, setListenIp] = useState("127.0.0.1");
  const [listenPort, setListenPort] = useState("3000");
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState("4");
  const [tlsEnabled, setTlsEnabled] = useState(false);
  const [tlsListenPort, setTlsListenPort] = useState("8443");
  const [certFile, setCertFile] = useState("");
  const [keyFile, setKeyFile] = useState("");
  const [certPem, setCertPem] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [runtimeCommands, setRuntimeCommands] = useState<RuntimeCommands>({
    claude: "claude",
    codex: "codex",
    pi: "pi",
    agy: "agy",
  });

  useEffect(() => {
    if (!settings) return;
    setListenIp(settings.listenIp);
    setListenPort(String(settings.listenPort));
    setMaxConcurrentRuns(String(settings.maxConcurrentRuns));
    setTlsEnabled(settings.tls.enabled);
    setTlsListenPort(String(settings.tls.listenPort));
    setCertFile(settings.tls.certFile);
    setKeyFile(settings.tls.keyFile);
    setRuntimeCommands(settings.runtimeCommands);
    setCertPem("");
    setKeyPem("");
  }, [settings]);

  const httpPortValid = isValidPort(listenPort);
  const httpsPortValid = isValidPort(tlsListenPort);
  const portsConflict =
    httpPortValid && httpsPortValid && Number(listenPort.trim()) === Number(tlsListenPort.trim());
  const certAvailable = Boolean(certFile.trim() || certPem.trim() || settings?.tls.certConfigured);
  const keyAvailable = Boolean(keyFile.trim() || keyPem.trim() || settings?.tls.keyConfigured);
  const tlsMissingMaterial = tlsEnabled && (!certAvailable || !keyAvailable);

  const saveDisabled =
    loading ||
    saving ||
    !listenIp.trim() ||
    !httpPortValid ||
    !httpsPortValid ||
    portsConflict ||
    tlsMissingMaterial;

  const handleSave = () => {
    const maxRunsNum = Number(maxConcurrentRuns.trim());
    void onSave({
      listenIp: listenIp.trim(),
      listenPort: Number(listenPort.trim()),
      maxConcurrentRuns:
        Number.isInteger(maxRunsNum) && maxRunsNum >= 1 && maxRunsNum <= 128 ? maxRunsNum : 4,
      runtimeCommands,
      tls: {
        enabled: tlsEnabled,
        listenPort: Number(tlsListenPort.trim()),
        certFile: certFile.trim(),
        keyFile: keyFile.trim(),
        ...(certPem.trim() ? { certPem: certPem.trim() } : {}),
        ...(keyPem.trim() ? { keyPem: keyPem.trim() } : {}),
      },
    });
  };

  return (
    <Card data-testid="system-ops-server-card" className="gap-3 p-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3 p-0">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Server className="h-4 w-4 text-primary" />
            Server &amp; TLS
          </CardTitle>
          <CardDescription className="text-xs">
            {settings?.restartRequired
              ? "Saved changes require server restart"
              : settings
                ? `HTTP ${settings.effectiveHttpAddr}${settings.effectiveHttpsAddr ? ` · HTTPS ${settings.effectiveHttpsAddr}` : ""}`
                : "Configure listen address, TLS certificates, and runtime binaries"}
          </CardDescription>
        </div>
        <label
          htmlFor="system-ops-https-enabled"
          className="flex items-center gap-2 text-xs font-medium"
        >
          <Switch
            id="system-ops-https-enabled"
            checked={tlsEnabled}
            disabled={loading || saving}
            aria-label="Enable HTTPS"
            onCheckedChange={setTlsEnabled}
          />
          HTTPS
        </label>
      </CardHeader>

      <CardContent className="grid gap-3 p-0">
        <div className="grid gap-3 sm:grid-cols-4">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="system-ops-listen-ip" className="text-xs">
              Listen IP
            </Label>
            <Input
              id="system-ops-listen-ip"
              value={listenIp}
              onChange={(e) => setListenIp(e.target.value)}
              disabled={loading || saving}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-listen-port" className="text-xs">
              HTTP port
            </Label>
            <Input
              id="system-ops-listen-port"
              value={listenPort}
              onChange={(e) => setListenPort(e.target.value)}
              disabled={loading || saving}
              inputMode="numeric"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="system-ops-tls-port" className="text-xs">
              HTTPS port
            </Label>
            <Input
              id="system-ops-tls-port"
              value={tlsListenPort}
              onChange={(e) => setTlsListenPort(e.target.value)}
              disabled={loading || saving}
              inputMode="numeric"
            />
          </div>
        </div>

        {!httpPortValid ? (
          <p className="text-xs text-destructive">HTTP port must be between 1 and 65535.</p>
        ) : null}
        {!httpsPortValid ? (
          <p className="text-xs text-destructive">HTTPS port must be between 1 and 65535.</p>
        ) : null}
        {portsConflict ? (
          <p className="text-xs text-destructive">HTTP and HTTPS ports must be different.</p>
        ) : null}

        <TlsMaterialFields
          certFile={certFile}
          keyFile={keyFile}
          certPem={certPem}
          keyPem={keyPem}
          certConfigured={Boolean(settings?.tls.certConfigured)}
          keyConfigured={Boolean(settings?.tls.keyConfigured)}
          disabled={loading || saving}
          onCertFileChange={setCertFile}
          onKeyFileChange={setKeyFile}
          onCertPemChange={setCertPem}
          onKeyPemChange={setKeyPem}
        />

        {tlsMissingMaterial ? (
          <p className="text-xs text-destructive">
            HTTPS requires a certificate and private key path or pasted PEM content.
          </p>
        ) : null}

        <RuntimeCommandFields
          runtimeCommands={runtimeCommands}
          maxConcurrentRuns={maxConcurrentRuns}
          disabled={loading || saving}
          onCommandChange={(kind, val) => setRuntimeCommands((prev) => ({ ...prev, [kind]: val }))}
          onMaxConcurrentRunsChange={setMaxConcurrentRuns}
        />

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
            data-testid="system-ops-restart-btn"
            disabled={loading || saving || restarting}
            onClick={() => void onRestart()}
          >
            <RotateCw className="h-3.5 w-3.5" />
            Restart Server
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="system-ops-save-server-btn"
            disabled={saveDisabled}
            onClick={handleSave}
          >
            {certPem.trim() || keyPem.trim() ? (
              <Upload className="h-3.5 w-3.5" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Save Server
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
