import { emitWebAction, useLayoutStore } from "@agentx/web-core";
import { Button, cn } from "@agentx/web-core/ui";
import { FileSearch, FolderOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createWorkspaceFilesClient } from "./client.ts";
import { WorkspaceFilesView } from "./WorkspaceFilesView.tsx";

export interface FilesOverlayHostProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  onClose?: () => void;
}

export function FilesOverlayHost({ token, orgId, projectId, onClose }: FilesOverlayHostProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = e.target as { closest?: (selector: string) => unknown } | null;
      if (
        typeof el?.closest === "function" &&
        el.closest('.monaco-editor, [role="dialog"], [role="menu"]')
      ) {
        return;
      }
      onClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      data-testid="files-overlay-host"
      className="h-full min-h-0 min-w-0 bg-background shadow-2xl"
    >
      <WorkspaceFilesView token={token} orgId={orgId} projectId={projectId} onClose={onClose} />
    </div>
  );
}

export function FilesHeaderAction() {
  const activeOverlayId = useLayoutStore((s) => s.activeOverlayId);
  const setActiveOverlay = useLayoutStore((s) => s.setActiveOverlay);
  const isOpen = activeOverlayId === "workspace-files";

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn("h-9 w-9 shrink-0 md:h-8 md:w-8", isOpen && "bg-accent text-accent-foreground")}
      title="Toggle Workspace Files"
      aria-label="Toggle Workspace Files"
      aria-pressed={isOpen}
      onClick={() => setActiveOverlay(isOpen ? null : "workspace-files")}
    >
      <FolderOpen className="h-5 w-5 md:h-4 md:w-4" />
    </Button>
  );
}

export interface WorkspaceQuickOpenPaletteItemProps {
  query?: string;
  token?: string | null;
  projectId?: string | null;
  onClose?: () => void;
}

export function WorkspaceQuickOpenPaletteItem({
  query = "",
  token,
  projectId,
  onClose,
}: WorkspaceQuickOpenPaletteItemProps) {
  const client = useMemo(
    () => createWorkspaceFilesClient("/api/plugins/workspace-files", token),
    [token],
  );
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [matches, setMatches] = useState<Array<{ path: string; name: string }>>([]);

  useEffect(() => {
    if (!token || !projectId) {
      setWorkspaceId(null);
      return;
    }
    let cancelled = false;
    void client.projects[":projectId"].workspace
      .$get({ param: { projectId } })
      .then(async (res) => {
        if (cancelled || !res.ok) return;
        const data = await res.json();
        if (!cancelled) setWorkspaceId(data.workspace.id);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, token, projectId]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!workspaceId || !trimmed) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void client.workspaces[":workspaceId"].search
        .$get({
          param: { workspaceId },
          query: { q: trimmed, mode: "files", limit: "8" },
        })
        .then(async (res) => {
          if (cancelled || !res.ok) return;
          const data = await res.json();
          if (!cancelled) setMatches(data.results.map((r) => ({ path: r.path, name: r.name })));
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, workspaceId, query]);

  if (!workspaceId || matches.length === 0) return null;

  return (
    <div className="grid gap-0.5 px-1 py-1">
      <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        Workspace Files
      </div>
      {matches.map((m) => (
        <button
          key={m.path}
          type="button"
          onClick={() => {
            onClose?.();
            emitWebAction("workspace:openPath", { workspaceId, path: m.path });
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-accent/50"
        >
          <FileSearch className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-mono">{m.path}</span>
        </button>
      ))}
    </div>
  );
}
