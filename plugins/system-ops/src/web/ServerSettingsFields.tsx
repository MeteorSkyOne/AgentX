import { Badge, Input, Label, Textarea } from "@agentx/web-core/ui";
import { type RuntimeCommands, TOOL_NAMES } from "../../schema.ts";

export interface TlsMaterialFieldsProps {
  certFile: string;
  keyFile: string;
  certPem: string;
  keyPem: string;
  certConfigured: boolean;
  keyConfigured: boolean;
  disabled: boolean;
  onCertFileChange: (val: string) => void;
  onKeyFileChange: (val: string) => void;
  onCertPemChange: (val: string) => void;
  onKeyPemChange: (val: string) => void;
}

async function readPemFile(file: File, setter: (v: string) => void): Promise<void> {
  const text = await file.text();
  setter(text);
}

export function TlsMaterialFields({
  certFile,
  keyFile,
  certPem,
  keyPem,
  certConfigured,
  keyConfigured,
  disabled,
  onCertFileChange,
  onKeyFileChange,
  onCertPemChange,
  onKeyPemChange,
}: TlsMaterialFieldsProps) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="system-ops-cert-file" className="text-xs">
            Certificate path
            {certConfigured ? (
              <Badge variant="secondary" className="ml-1 text-[10px]">
                Configured
              </Badge>
            ) : null}
          </Label>
          <Input
            id="system-ops-cert-file"
            value={certFile}
            onChange={(e) => onCertFileChange(e.target.value)}
            disabled={disabled}
            placeholder="/etc/agentx/cert.pem"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="system-ops-key-file" className="text-xs">
            Private key path
            {keyConfigured ? (
              <Badge variant="secondary" className="ml-1 text-[10px]">
                Configured
              </Badge>
            ) : null}
          </Label>
          <Input
            id="system-ops-key-file"
            value={keyFile}
            onChange={(e) => onKeyFileChange(e.target.value)}
            disabled={disabled}
            placeholder="/etc/agentx/key.pem"
          />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="system-ops-cert-pem" className="text-xs">
            Certificate PEM
          </Label>
          <Input
            type="file"
            accept=".pem,.crt,.cert,text/plain"
            aria-label="Upload certificate PEM"
            disabled={disabled}
            onChange={(e) => {
              const input = e.currentTarget;
              const file = input.files?.[0];
              if (!file) return;
              void readPemFile(file, onCertPemChange).finally(() => {
                input.value = "";
              });
            }}
          />
          <Textarea
            id="system-ops-cert-pem"
            value={certPem}
            onChange={(e) => onCertPemChange(e.target.value)}
            disabled={disabled}
            placeholder="Paste certificate PEM"
            className="h-24 min-h-24 font-mono text-xs"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="system-ops-key-pem" className="text-xs">
            Private key PEM
          </Label>
          <Input
            type="file"
            accept=".pem,.key,text/plain"
            aria-label="Upload private key PEM"
            disabled={disabled}
            onChange={(e) => {
              const input = e.currentTarget;
              const file = input.files?.[0];
              if (!file) return;
              void readPemFile(file, onKeyPemChange).finally(() => {
                input.value = "";
              });
            }}
          />
          <Textarea
            id="system-ops-key-pem"
            value={keyPem}
            onChange={(e) => onKeyPemChange(e.target.value)}
            disabled={disabled}
            placeholder="Paste private key PEM"
            className="h-24 min-h-24 font-mono text-xs"
          />
        </div>
      </div>
    </>
  );
}

export interface RuntimeCommandFieldsProps {
  runtimeCommands: RuntimeCommands;
  maxConcurrentRuns: string;
  disabled: boolean;
  onCommandChange: (kind: (typeof TOOL_NAMES)[number], val: string) => void;
  onMaxConcurrentRunsChange: (val: string) => void;
}

export function RuntimeCommandFields({
  runtimeCommands,
  maxConcurrentRuns,
  disabled,
  onCommandChange,
  onMaxConcurrentRunsChange,
}: RuntimeCommandFieldsProps) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {TOOL_NAMES.map((kind) => (
        <div key={kind} className="space-y-1.5">
          <Label htmlFor={`system-ops-runtime-${kind}`} className="text-xs">
            {kind} executable
          </Label>
          <Input
            id={`system-ops-runtime-${kind}`}
            value={runtimeCommands[kind]}
            onChange={(e) => onCommandChange(kind, e.target.value)}
            disabled={disabled}
            placeholder={kind}
          />
        </div>
      ))}
      <div className="space-y-1.5">
        <Label htmlFor="system-ops-max-runs" className="text-xs">
          Max concurrent runs
        </Label>
        <Input
          id="system-ops-max-runs"
          value={maxConcurrentRuns}
          onChange={(e) => onMaxConcurrentRunsChange(e.target.value)}
          disabled={disabled}
          inputMode="numeric"
        />
      </div>
    </div>
  );
}
