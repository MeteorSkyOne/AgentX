import { Badge, Button, Card, Input } from "@agentx/web-core/ui";
import { Plus, RotateCw, Server, Trash2 } from "lucide-react";
import { useState } from "react";
import type { CreateDownstreamServerInput, DownstreamServerPublicView } from "../schema.ts";

export interface McpServersSectionProps {
  servers: DownstreamServerPublicView[];
  externalServersEnabled: boolean;
  canManage: boolean;
  busy: boolean;
  onCreate: (input: CreateDownstreamServerInput) => Promise<boolean>;
  onToggleEnabled: (server: DownstreamServerPublicView) => void;
  onRestart: (serverId: string) => void;
  onDelete: (serverId: string) => void;
}

function statusVariant(
  status: DownstreamServerPublicView["status"],
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "connected") return "default";
  if (status === "error") return "destructive";
  if (status === "starting") return "secondary";
  return "outline";
}

export function McpServersSection({
  servers,
  externalServersEnabled,
  canManage,
  busy,
  onCreate,
  onToggleEnabled,
  onRestart,
  onDelete,
}: McpServersSectionProps) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (!canManage) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedSlug = slug.trim().toLowerCase();
    const trimmedCommand = command.trim();
    if (!trimmedName || !trimmedSlug || !trimmedCommand) {
      setFormError("Name, slug, and command are required.");
      return;
    }
    const args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
    const ok = await onCreate({
      name: trimmedName,
      slug: trimmedSlug,
      command: trimmedCommand,
      args,
      env: {},
      enabled: true,
      timeoutMs: 30_000,
    });
    if (ok) {
      setName("");
      setSlug("");
      setCommand("");
      setArgsText("");
    }
  };

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-start gap-2">
          <Server className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div>
            <h3 className="font-display text-sm font-bold text-foreground">
              External Downstream MCP Servers ({servers.length})
            </h3>
            <p className="text-xs text-muted-foreground">
              Project-scoped stdio MCP servers exposed under{" "}
              <code className="rounded bg-muted px-1 font-mono">mcp.&lt;slug&gt;.&lt;tool&gt;</code>
              .
            </p>
          </div>
        </div>
        {!externalServersEnabled ? (
          <Badge
            variant="outline"
            data-testid="mcp-external-disabled-badge"
            className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          >
            Opt-in disabled (set AGENTX_MCP_EXTERNAL_SERVERS_ENABLED=true)
          </Badge>
        ) : null}
      </div>

      {servers.length === 0 ? (
        <p className="text-xs text-muted-foreground">No external MCP servers configured.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {servers.map((server) => (
            <div
              key={server.id}
              data-testid={`mcp-server-row-${server.id}`}
              className="flex flex-wrap items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-foreground">{server.name}</span>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-primary">
                    mcp.{server.slug}.*
                  </code>
                  <Badge variant={statusVariant(server.status)} className="text-[10px]">
                    {server.status}
                  </Badge>
                  <span className="text-[11px] text-muted-foreground">
                    {server.toolCount} tools
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
                  {server.command} {server.args.join(" ")}
                </div>
                {server.lastError ? (
                  <p className="mt-1 text-xs font-medium text-destructive">{server.lastError}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {externalServersEnabled ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => onToggleEnabled(server)}
                    >
                      {server.enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => onRestart(server.id)}
                    >
                      <RotateCw className="h-3 w-3" />
                      Restart
                    </Button>
                  </>
                ) : null}
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  onClick={() => onDelete(server.id)}
                >
                  <Trash2 className="h-3 w-3" />
                  Delete
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {externalServersEnabled ? (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="grid grid-cols-1 gap-2 border-t border-border/60 pt-3 sm:grid-cols-2"
        >
          <Input
            type="text"
            placeholder="Server name (e.g. GitHub MCP)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-8 text-xs"
          />
          <Input
            type="text"
            placeholder="Slug (e.g. github)"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            className="h-8 text-xs"
          />
          <Input
            type="text"
            placeholder="Command (e.g. npx)"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            className="h-8 text-xs"
          />
          <Input
            type="text"
            placeholder="Args (space-separated)"
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
            className="h-8 text-xs"
          />
          {formError ? (
            <p className="text-xs font-medium text-destructive sm:col-span-2">{formError}</p>
          ) : null}
          <div className="sm:col-span-2">
            <Button type="submit" size="sm" disabled={busy}>
              <Plus className="h-3.5 w-3.5" />
              Add Downstream Server
            </Button>
          </div>
        </form>
      ) : null}
    </Card>
  );
}
