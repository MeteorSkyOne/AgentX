import { useState } from "react";
import type { CreateDownstreamServerInput, DownstreamServerPublicView } from "../schema.ts";

export interface McpServersPanelProps {
  servers: DownstreamServerPublicView[];
  externalServersEnabled: boolean;
  canManage: boolean;
  busy: boolean;
  onCreate: (input: CreateDownstreamServerInput) => Promise<boolean>;
  onToggleEnabled: (server: DownstreamServerPublicView) => void;
  onRestart: (serverId: string) => void;
  onDelete: (serverId: string) => void;
}

const STATUS_STYLE: Record<DownstreamServerPublicView["status"], string> = {
  connected: "bg-emerald-950/70 text-emerald-300",
  starting: "bg-sky-950/70 text-sky-300",
  error: "bg-rose-950/70 text-rose-300",
  disabled: "bg-slate-800 text-slate-400",
  stopped: "bg-slate-800 text-slate-300",
};

export function McpServersPanel({
  servers,
  externalServersEnabled,
  canManage,
  busy,
  onCreate,
  onToggleEnabled,
  onRestart,
  onDelete,
}: McpServersPanelProps) {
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
    <section className="rounded border border-slate-700 bg-slate-900/60 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">
            External Downstream MCP Servers ({servers.length})
          </h3>
          <p className="text-xs text-slate-400">
            Project-scoped stdio MCP servers exposed under{" "}
            <code>mcp.&lt;slug&gt;.&lt;tool&gt;</code>.
          </p>
        </div>
        {!externalServersEnabled && (
          <span
            data-testid="mcp-external-disabled-badge"
            className="rounded border border-amber-800 bg-amber-950/60 px-2 py-0.5 text-xs text-amber-200"
          >
            Opt-in disabled (set AGENTX_MCP_EXTERNAL_SERVERS_ENABLED=true)
          </span>
        )}
      </div>

      {servers.length === 0 ? (
        <p className="mb-3 text-xs text-slate-400">No external MCP servers configured.</p>
      ) : (
        <div className="mb-4 divide-y divide-slate-800">
          {servers.map((server) => (
            <div key={server.id} className="flex items-start justify-between gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-100">{server.name}</span>
                  <code className="text-[11px] text-sky-300">mcp.{server.slug}.*</code>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[11px] ${STATUS_STYLE[server.status]}`}
                  >
                    {server.status}
                  </span>
                  <span className="text-[11px] text-slate-400">{server.toolCount} tools</span>
                </div>
                <div className="mt-1 truncate text-xs text-slate-400">
                  <code>
                    {server.command} {server.args.join(" ")}
                  </code>
                </div>
                {server.lastError && (
                  <p className="mt-1 text-xs text-rose-300">{server.lastError}</p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {externalServersEnabled && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onToggleEnabled(server)}
                      className="rounded bg-slate-700 px-2 py-1 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-50"
                    >
                      {server.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRestart(server.id)}
                      className="rounded bg-slate-700 px-2 py-1 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-50"
                    >
                      Restart
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onDelete(server.id)}
                  className="rounded bg-rose-900/70 px-2 py-1 text-xs text-rose-100 hover:bg-rose-800 disabled:opacity-50"
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {externalServersEnabled && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          <input
            type="text"
            placeholder="Server name (e.g. GitHub MCP)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
          />
          <input
            type="text"
            placeholder="Slug (e.g. github)"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
          />
          <input
            type="text"
            placeholder="Command (e.g. npx)"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
          />
          <input
            type="text"
            placeholder="Args (space-separated)"
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
          />
          {formError && <p className="text-xs text-rose-300 sm:col-span-2">{formError}</p>}
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              Add Downstream Server
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
