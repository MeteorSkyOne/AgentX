import { LazyMarkdownRenderer, type WorkspacePathTarget } from "@agentx/web-core";
import { Button, cn } from "@agentx/web-core/ui";
import { CircleAlert, FileImage, FileText, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

function useFileBlobObjectUrl(
  filePath: string,
  fetchFileBlob: (path: string) => Promise<Blob>,
  previewName: "Image" | "PDF",
) {
  const [objectURL, setObjectURL] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    void retryKey;
    let cancelled = false;
    let nextUrl: string | null = null;
    setObjectURL(null);
    setError(null);
    if (!filePath) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void fetchFileBlob(filePath)
      .then((blob) => {
        if (cancelled) return;
        nextUrl = URL.createObjectURL(blob);
        setObjectURL(nextUrl);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : `${previewName} preview failed`);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      if (nextUrl) URL.revokeObjectURL(nextUrl);
    };
  }, [filePath, fetchFileBlob, previewName, retryKey]);

  return {
    objectURL,
    loading,
    error,
    retry: () => setRetryKey((k) => k + 1),
  };
}

export function WorkspaceImagePreview({
  filePath,
  fetchFileBlob,
}: {
  filePath: string;
  fetchFileBlob: (path: string) => Promise<Blob>;
}) {
  const preview = useFileBlobObjectUrl(filePath, fetchFileBlob, "Image");

  return (
    <section
      className="relative flex h-full min-h-0 w-full items-center justify-center overflow-auto bg-muted/20 p-4"
      data-testid="workspace-file-image-preview"
      aria-label="Image preview"
    >
      {preview.loading ? (
        <div className="absolute top-3 right-3 z-10 rounded border border-border bg-background/95 px-2 py-1 text-xs text-muted-foreground shadow-sm">
          Loading image...
        </div>
      ) : null}
      {preview.error && !preview.loading ? (
        <div
          className="flex h-full min-h-[18rem] w-full items-center justify-center p-6"
          role="alert"
        >
          <div className="max-w-md rounded-md border border-destructive/30 bg-background p-4 text-center shadow-sm">
            <CircleAlert className="mx-auto mb-3 h-8 w-8 text-destructive" />
            <h2 className="text-sm font-semibold text-destructive">Image preview failed</h2>
            <p className="mt-2 text-xs text-muted-foreground">{preview.error}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-4 gap-1.5"
              onClick={preview.retry}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          </div>
        </div>
      ) : preview.objectURL ? (
        <img
          src={preview.objectURL}
          alt={filePath}
          className="max-h-full max-w-full object-contain"
          data-testid="workspace-file-image"
        />
      ) : (
        <div className="flex h-full min-h-[18rem] w-full items-center justify-center text-muted-foreground">
          <FileImage className="h-8 w-8" />
        </div>
      )}
    </section>
  );
}

export function WorkspacePdfPreview({
  filePath,
  fetchFileBlob,
}: {
  filePath: string;
  fetchFileBlob: (path: string) => Promise<Blob>;
}) {
  const preview = useFileBlobObjectUrl(filePath, fetchFileBlob, "PDF");

  return (
    <section
      className="relative flex h-full min-h-0 w-full bg-muted/20"
      data-testid="workspace-file-pdf-preview"
      aria-label="PDF preview"
    >
      {preview.loading ? (
        <div className="absolute top-3 right-3 z-10 rounded border border-border bg-background/95 px-2 py-1 text-xs text-muted-foreground shadow-sm">
          Loading PDF...
        </div>
      ) : null}
      {preview.error && !preview.loading ? (
        <div
          className="flex h-full min-h-[18rem] w-full items-center justify-center p-6"
          role="alert"
        >
          <div className="max-w-md rounded-md border border-destructive/30 bg-background p-4 text-center shadow-sm">
            <CircleAlert className="mx-auto mb-3 h-8 w-8 text-destructive" />
            <h2 className="text-sm font-semibold text-destructive">PDF preview failed</h2>
            <p className="mt-2 text-xs text-muted-foreground">{preview.error}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-4 gap-1.5"
              onClick={preview.retry}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          </div>
        </div>
      ) : preview.objectURL ? (
        <iframe
          src={preview.objectURL}
          title={`PDF preview for ${filePath}`}
          className="h-full min-h-[18rem] w-full border-0 bg-background"
          data-testid="workspace-file-pdf-frame"
        />
      ) : (
        <div className="flex h-full min-h-[18rem] w-full items-center justify-center text-muted-foreground">
          <FileText className="h-8 w-8" />
        </div>
      )}
    </section>
  );
}

export function WorkspaceMarkdownPreview({
  content,
  workspaceId,
  workspacePath,
  relativeLinkBasePath,
  onOpenWorkspacePath,
  onFetchWorkspaceFile,
  className,
}: {
  content: string;
  workspaceId: string;
  workspacePath?: string;
  relativeLinkBasePath?: string;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
  onFetchWorkspaceFile?: (path: string) => Promise<Blob>;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "prose prose-sm h-full min-h-0 w-full max-w-none overflow-auto break-words bg-background p-4 text-foreground dark:prose-invert",
        className,
      )}
      data-testid="workspace-file-markdown-preview"
    >
      <LazyMarkdownRenderer
        text={content}
        workspaceId={workspaceId}
        workspacePath={workspacePath}
        relativeLinkBasePath={relativeLinkBasePath}
        onOpenWorkspacePath={onOpenWorkspacePath}
        onFetchWorkspaceFile={onFetchWorkspaceFile}
      />
    </div>
  );
}
