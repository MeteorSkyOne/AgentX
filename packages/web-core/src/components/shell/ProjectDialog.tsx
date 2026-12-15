import type { Project, Workspace } from "@agentx/protocol";
import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { Input } from "../../ui/input.tsx";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";
import { getProjectAvatar, PROJECT_AVATAR_COLORS, setProjectAvatar } from "./shellUtils.ts";

export interface ProjectDialogProps {
  open: boolean;
  mode: "create" | "edit";
  project?: Project;
  workspaces: Workspace[];
  onOpenChange: (open: boolean) => void;
  onCreate: (data: { name: string; workspacePath: string }) => Promise<void>;
  onUpdate: (projectId: string, patch: { name?: string; workspaceId?: string }) => Promise<void>;
  onDelete: (projectId: string) => Promise<void>;
}

export function ProjectDialog({
  open,
  mode,
  project,
  workspaces,
  onOpenChange,
  onCreate,
  onUpdate,
  onDelete,
}: ProjectDialogProps) {
  const [name, setName] = useState("");
  const [workspacePath, setWorkspacePath] = useState("/tmp");
  const [workspaceId, setWorkspaceId] = useState("");
  const [emoji, setEmoji] = useState("");
  const [color, setColor] = useState<string>(PROJECT_AVATAR_COLORS[0]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmDelete(false);
    if (mode === "edit" && project) {
      setName(project.name);
      setWorkspaceId(project.workspaceId);
      const avatar = getProjectAvatar(project.id);
      setEmoji(avatar?.emoji ?? "");
      setColor(avatar?.color ?? PROJECT_AVATAR_COLORS[0]);
    } else {
      setName("");
      setWorkspacePath("/tmp");
      setWorkspaceId(workspaces[0]?.id ?? "");
      setEmoji("");
      setColor(PROJECT_AVATAR_COLORS[0]);
    }
  }, [open, mode, project, workspaces]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Project name is required");
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (mode === "create") {
        await onCreate({ name: trimmed, workspacePath: workspacePath.trim() || "/tmp" });
      } else if (project) {
        await onUpdate(project.id, {
          name: trimmed,
          ...(workspaceId ? { workspaceId } : {}),
        });
        setProjectAvatar(project.id, emoji.trim() ? { emoji: emoji.trim(), color } : null);
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save project");
    } finally {
      setPending(false);
    }
  }

  async function handleDelete() {
    if (!project) return;
    setPending(true);
    setError(null);
    try {
      await onDelete(project.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete project");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "Create project" : "Project settings"}</DialogTitle>
          <DialogDescription>
            {mode === "create"
              ? "Create a project bound to a local workspace directory."
              : "Update project details, workspace binding, or avatar."}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="project-dialog-name">Project name</Label>
            <Input
              id="project-dialog-name"
              aria-label="Project name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Project"
              required
            />
          </div>

          {mode === "create" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="project-dialog-ws-path">Workspace path</Label>
              <Input
                id="project-dialog-ws-path"
                aria-label="Workspace path"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="/path/to/repo"
              />
            </div>
          ) : (
            <>
              {workspaces.length > 0 ? (
                <div className="grid gap-1.5">
                  <Label htmlFor="project-dialog-ws">Workspace</Label>
                  <Select
                    id="project-dialog-ws"
                    aria-label="Workspace"
                    value={workspaceId}
                    onChange={(e) => setWorkspaceId(e.target.value)}
                  >
                    {workspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name} ({ws.path})
                      </option>
                    ))}
                  </Select>
                </div>
              ) : null}

              <div className="grid grid-cols-[1fr_auto] gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="project-dialog-emoji">Avatar emoji</Label>
                  <Input
                    id="project-dialog-emoji"
                    aria-label="Avatar emoji"
                    value={emoji}
                    onChange={(e) => setEmoji(e.target.value)}
                    placeholder="e.g. 🚀"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>Avatar color</Label>
                  <div className="flex items-center gap-1.5 pt-1">
                    {PROJECT_AVATAR_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        aria-label={`Color ${c}`}
                        className={cn(
                          "h-6 w-6 rounded-full border-2",
                          c,
                          color === c ? "border-foreground scale-110" : "border-transparent",
                        )}
                        onClick={() => setColor(c)}
                      />
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="gap-2">
            {mode === "edit" && project ? (
              confirmDelete ? (
                <div className="mr-auto flex items-center gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={pending}
                    onClick={() => void handleDelete()}
                  >
                    Confirm delete
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    onClick={() => setConfirmDelete(false)}
                  >
                    Keep
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  className="mr-auto text-destructive hover:text-destructive"
                  disabled={pending}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="h-4 w-4" />
                  Delete project
                </Button>
              )
            ) : null}

            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !name.trim()}>
              {mode === "create" ? "Create project" : "Save project"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
