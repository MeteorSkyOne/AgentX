import type { Thread } from "@agentx/protocol";
import { Check, Copy, Download } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { Button } from "../../ui/button.tsx";
import { copyTextToClipboard } from "../../ui/clipboard.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";

function stripUnsafeFilenameChars(value: string): string {
  const forbidden = new Set(["\\", "/", ":", "*", "?", '"', "<", ">", "|"]);
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    const code = value.charCodeAt(i);
    out += code < 32 || forbidden.has(ch) ? " " : ch;
  }
  return out;
}

export function postExportFilename(thread: Pick<Thread, "id" | "title">): string {
  const slug = stripUnsafeFilenameChars(thread.title).trim().replace(/\s+/g, "-").slice(0, 60);
  return slug ? `${slug}-${thread.id}.md` : `${thread.id}.md`;
}

export const SHARE_TIMERS = {
  copyResetMs: 1500,
  revokeMs: 1000,
};

export function CopyPostIDButton({
  thread,
  className,
}: {
  thread: Pick<Thread, "id">;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), SHARE_TIMERS.copyResetMs);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await copyTextToClipboard(thread.id);
      setCopied(true);
    } catch {
      // Ignore clipboard permission errors
    }
  }

  const label = copied ? "Post ID copied" : `Copy post ID (${thread.id})`;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={className}
      title={label}
      aria-label={copied ? "Post ID copied" : "Copy post ID"}
      onClick={() => void copy()}
    >
      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
    </Button>
  );
}

export function PostShareActions({
  thread,
  buttonClassName,
}: {
  thread: Thread;
  buttonClassName?: string;
}) {
  const token = useAuthStore((s) => s.token);
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [includeProcess, setIncludeProcess] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function exportMarkdown() {
    setExporting(true);
    setError(null);
    try {
      const markdown = await api.exportThreadMarkdown(thread.id, includeProcess);
      const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = postExportFilename(thread);
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), SHARE_TIMERS.revokeMs);
      setDialogOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export post failed");
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <CopyPostIDButton thread={thread} className={buttonClassName} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={buttonClassName}
        title="Export post as Markdown"
        aria-label="Export post as Markdown"
        onClick={() => {
          setError(null);
          setDialogOpen(true);
        }}
      >
        <Download className="h-4 w-4" />
      </Button>

      <Dialog open={dialogOpen} onOpenChange={(next) => !exporting && setDialogOpen(next)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Export post</DialogTitle>
            <DialogDescription>Download "{thread.title}" as Markdown.</DialogDescription>
          </DialogHeader>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-sm transition-colors hover:bg-accent/50">
            <input
              type="checkbox"
              checked={includeProcess}
              onChange={(e) => setIncludeProcess(e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            <span>Include thinking and tool calls</span>
          </label>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={exporting}
              onClick={() => setDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button type="button" disabled={exporting} onClick={() => void exportMarkdown()}>
              <Download className="h-4 w-4" />
              <span>{exporting ? "Exporting..." : "Export"}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
