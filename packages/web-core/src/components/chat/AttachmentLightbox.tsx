import type { Attachment } from "@agentx/protocol";
import { Image as ImageIcon } from "lucide-react";
import { type PointerEvent, useEffect, useRef, useState, type WheelEvent } from "react";
import { cn } from "../../ui/cn.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { ScrollArea } from "../../ui/scroll-area.tsx";

export interface ImagePreviewPan {
  x: number;
  y: number;
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.ceil(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function imageAttachmentPreviewDialogLabel(
  attachment: Pick<Attachment, "filename" | "contentType" | "sizeBytes">,
): { title: string; description: string } {
  return {
    title: attachment.filename,
    description: `${attachment.contentType || "image attachment"} · ${formatAttachmentBytes(attachment.sizeBytes)}`,
  };
}

export function nextImagePreviewScale(currentScale: number, deltaY: number): number {
  const minScale = 0.25;
  const maxScale = 6;
  const multiplier = Math.exp(-deltaY * 0.0015);
  const nextScale = currentScale * multiplier;
  return Math.min(maxScale, Math.max(minScale, Number(nextScale.toFixed(3))));
}

export function nextImagePreviewPan(
  origin: ImagePreviewPan,
  deltaX: number,
  deltaY: number,
  scale: number,
): ImagePreviewPan {
  if (scale <= 1) {
    return { x: 0, y: 0 };
  }
  return {
    x: Number((origin.x + deltaX).toFixed(3)),
    y: Number((origin.y + deltaY).toFixed(3)),
  };
}

export function isTextAttachmentPreviewSupported(
  attachment: Pick<Attachment, "kind" | "contentType">,
  blob?: Blob,
): boolean {
  if (attachment.kind === "text") return true;
  const contentType = (attachment.contentType || blob?.type || "").toLowerCase();
  return contentType.startsWith("text/") || contentType.includes("json");
}

export function ImageAttachmentPreviewDialog({
  attachment,
  objectURL,
  open,
  onOpenChange,
}: {
  attachment: Attachment;
  objectURL: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const label = imageAttachmentPreviewDialogLabel(attachment);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<ImagePreviewPan>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerID: number;
    startX: number;
    startY: number;
    origin: ImagePreviewPan;
  } | null>(null);

  useEffect(() => {
    if (open) {
      setScale(1);
      setPan({ x: 0, y: 0 });
      setDragging(false);
      dragRef.current = null;
    }
  }, [open]);

  function zoomWithWheel(event: WheelEvent<HTMLDivElement>) {
    event.preventDefault();
    setScale((current) => {
      const nextScale = nextImagePreviewScale(current, event.deltaY);
      if (nextScale <= 1) {
        setPan({ x: 0, y: 0 });
      }
      return nextScale;
    });
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!objectURL || scale <= 1 || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerID: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: pan,
    };
    setDragging(true);
  }

  function dragImage(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerID !== event.pointerId) return;
    event.preventDefault();
    setPan(
      nextImagePreviewPan(
        drag.origin,
        event.clientX - drag.startX,
        event.clientY - drag.startY,
        scale,
      ),
    );
  }

  function stopDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerID !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(88vh,56rem)] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-12">
          <DialogTitle className="truncate text-sm">{label.title}</DialogTitle>
          <DialogDescription>{label.description}</DialogDescription>
        </DialogHeader>
        <div
          className={cn(
            "flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/20 p-3",
            scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
          )}
          data-testid="image-preview-canvas"
          onWheel={zoomWithWheel}
          onPointerDown={startDrag}
          onPointerMove={dragImage}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          style={{ touchAction: "none" }}
        >
          {objectURL ? (
            <img
              src={objectURL}
              alt={attachment.filename}
              className="max-h-full max-w-full object-contain transition-transform duration-75 ease-out"
              data-testid="image-preview-image"
              draggable={false}
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
              }}
            />
          ) : (
            <ImageIcon className="h-8 w-8 text-muted-foreground" />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TextAttachmentPreviewDialog({
  attachment,
  body,
  open,
  onOpenChange,
}: {
  attachment: Attachment;
  body: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(80vh,44rem)] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-12">
          <DialogTitle className="truncate text-sm">{attachment.filename}</DialogTitle>
          <DialogDescription>
            {attachment.contentType || "file attachment"} ·{" "}
            {formatAttachmentBytes(attachment.sizeBytes)}
          </DialogDescription>
        </DialogHeader>
        <ScrollArea className="min-h-0 flex-1 bg-background p-4">
          <pre
            className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground"
            data-testid="attachment-text-preview"
          >
            {body}
          </pre>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
