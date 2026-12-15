import type { Attachment } from "@agentx/protocol";
import { Download, Eye, FileText, Image as ImageIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { downloadAttachment, fetchAttachmentBlob } from "../../api/attachments.ts";
import { Button } from "../../ui/button.tsx";
import {
  formatAttachmentBytes,
  ImageAttachmentPreviewDialog,
  isTextAttachmentPreviewSupported,
  TextAttachmentPreviewDialog,
} from "./AttachmentLightbox.tsx";

function defaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "http://localhost";
}

export interface MessageAttachmentsProps {
  attachments: Attachment[];
  getToken: () => string | null;
  baseUrl?: string;
  customFetch?: typeof fetch;
}

export function MessageAttachments({
  attachments,
  getToken,
  baseUrl = defaultBaseUrl(),
  customFetch,
}: MessageAttachmentsProps) {
  if (attachments.length === 0) return null;
  return (
    <div className="flex max-w-full flex-wrap gap-2 pt-1">
      {attachments.map((attachment) =>
        attachment.kind === "image" ? (
          <ImageAttachmentCard
            key={attachment.id}
            attachment={attachment}
            getToken={getToken}
            baseUrl={baseUrl}
            customFetch={customFetch}
          />
        ) : (
          <FileAttachmentCard
            key={attachment.id}
            attachment={attachment}
            getToken={getToken}
            baseUrl={baseUrl}
            customFetch={customFetch}
          />
        ),
      )}
    </div>
  );
}

function ImageAttachmentCard({
  attachment,
  getToken,
  baseUrl,
  customFetch,
}: {
  attachment: Attachment;
  getToken: () => string | null;
  baseUrl: string;
  customFetch?: typeof fetch;
}) {
  const [objectURL, setObjectURL] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let nextURL: string | null = null;
    setError(null);
    void fetchAttachmentBlob(baseUrl, attachment.id, getToken, customFetch, controller.signal)
      .then((blob) => {
        if (cancelled) return;
        nextURL = URL.createObjectURL(blob);
        setObjectURL(nextURL);
      })
      .catch((err) => {
        if (!cancelled && !controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Attachment failed");
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (nextURL) {
        URL.revokeObjectURL(nextURL);
      }
    };
  }, [attachment.id, baseUrl, customFetch, getToken]);

  async function handleDownload() {
    setBusy(true);
    setError(null);
    try {
      await downloadAttachment(baseUrl, attachment, getToken, customFetch);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="group relative h-32 w-32 overflow-hidden rounded-md border border-border bg-muted/30">
        {objectURL ? (
          <button
            type="button"
            className="block h-full w-full"
            title={attachment.filename}
            aria-label={`Preview ${attachment.filename}`}
            onClick={() => setPreviewOpen(true)}
          >
            <img src={objectURL} alt={attachment.filename} className="h-full w-full object-cover" />
          </button>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
            <ImageIcon className="h-6 w-6" />
          </div>
        )}
        <Button
          type="button"
          size="icon"
          variant="secondary"
          className="absolute right-1 top-1 h-7 w-7 opacity-95"
          title="Download attachment"
          aria-label="Download attachment"
          disabled={busy}
          onClick={() => void handleDownload()}
        >
          <Download className="h-3.5 w-3.5" />
        </Button>
        <div className="absolute inset-x-0 bottom-0 bg-background/90 px-2 py-1 text-[11px]">
          <div className="truncate font-medium">{attachment.filename}</div>
          <div className="text-muted-foreground">{formatAttachmentBytes(attachment.sizeBytes)}</div>
        </div>
        {error && (
          <div className="absolute inset-x-0 top-9 px-2 text-[11px] text-destructive">{error}</div>
        )}
      </div>
      <ImageAttachmentPreviewDialog
        attachment={attachment}
        objectURL={objectURL}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
      />
    </>
  );
}

function FileAttachmentCard({
  attachment,
  getToken,
  baseUrl,
  customFetch,
}: {
  attachment: Attachment;
  getToken: () => string | null;
  baseUrl: string;
  customFetch?: typeof fetch;
}) {
  const [busy, setBusy] = useState<"preview" | "download" | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewBody, setPreviewBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const canPreview = isTextAttachmentPreviewSupported(attachment);

  async function handlePreview() {
    if (!canPreview) return;
    setBusy("preview");
    setError(null);
    try {
      const blob = await fetchAttachmentBlob(baseUrl, attachment.id, getToken, customFetch);
      setPreviewBody(await blob.text());
      setPreviewOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Preview failed");
    } finally {
      setBusy(null);
    }
  }

  async function handleDownload() {
    setBusy("download");
    setError(null);
    try {
      await downloadAttachment(baseUrl, attachment, getToken, customFetch);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="flex min-h-12 min-w-0 max-w-full items-center gap-2 rounded-md border border-border bg-muted/30 px-2 py-1.5 text-xs">
        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{attachment.filename}</div>
          <div className="text-muted-foreground">{formatAttachmentBytes(attachment.sizeBytes)}</div>
          {error && <div className="text-destructive">{error}</div>}
        </div>
        {canPreview && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            title="Preview attachment"
            aria-label="Preview attachment"
            disabled={busy !== null}
            onClick={() => void handlePreview()}
          >
            <Eye className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title="Download attachment"
          aria-label="Download attachment"
          disabled={busy !== null}
          onClick={() => void handleDownload()}
        >
          <Download className="h-3.5 w-3.5" />
        </Button>
      </div>
      <TextAttachmentPreviewDialog
        attachment={attachment}
        body={previewBody}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
      />
    </>
  );
}
