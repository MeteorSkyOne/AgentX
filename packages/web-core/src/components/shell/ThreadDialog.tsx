import type { Thread } from "@agentx/protocol";
import { useEffect, useState } from "react";
import { Button } from "../../ui/button.tsx";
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
import { Textarea } from "../../ui/textarea.tsx";

export interface ThreadDialogProps {
  open: boolean;
  mode: "create" | "edit";
  thread?: Thread;
  onOpenChange: (open: boolean) => void;
  onCreate?: (data: { title: string; body?: string }) => Promise<void>;
  onUpdate?: (threadId: string, patch: { title?: string; archived?: boolean }) => Promise<unknown>;
  onArchive?: (threadId: string) => Promise<void>;
}

export function ThreadDialog({
  open,
  mode,
  thread,
  onOpenChange,
  onCreate,
  onUpdate,
  onArchive,
}: ThreadDialogProps) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (mode === "edit" && thread) {
      setTitle(thread.title);
      setBody("");
    } else {
      setTitle("");
      setBody("");
    }
  }, [open, mode, thread]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setError("Thread title is required");
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (mode === "create" && onCreate) {
        await onCreate({ title: trimmed, ...(body.trim() ? { body: body.trim() } : {}) });
      } else if (thread && onUpdate) {
        await onUpdate(thread.id, { title: trimmed });
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save post");
    } finally {
      setPending(false);
    }
  }

  async function handleArchive() {
    if (!thread || !onArchive) return;
    setPending(true);
    setError(null);
    try {
      await onArchive(thread.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to archive post");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "New forum post" : "Edit post"}</DialogTitle>
          <DialogDescription>
            {mode === "create"
              ? "Start a new forum discussion thread."
              : "Rename or archive this forum post."}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="thread-dialog-title">Thread title</Label>
            <Input
              id="thread-dialog-title"
              aria-label="Thread title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Post title"
              required
            />
          </div>

          {mode === "create" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="thread-dialog-body">Initial message</Label>
              <Textarea
                id="thread-dialog-body"
                aria-label="Initial message"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Optional initial prompt or context..."
                rows={4}
              />
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="gap-2">
            {mode === "edit" && thread ? (
              <Button
                type="button"
                variant="destructive"
                className="mr-auto"
                disabled={pending}
                onClick={() => void handleArchive()}
              >
                Archive post
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !title.trim()}>
              {mode === "create" ? "Create post" : "Save post"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
