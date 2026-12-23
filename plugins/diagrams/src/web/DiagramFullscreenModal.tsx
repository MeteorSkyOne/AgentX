import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@agentx/web-core/ui";
import { Download, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { type PointerEvent, useCallback, useRef, useState } from "react";
import type { DiagramFormat } from "../schema.ts";

export interface DiagramFullscreenModalProps {
  open: boolean;
  format: DiagramFormat;
  objectUrl: string;
  scale: number;
  testIdPrefix: string;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetZoom: () => void;
  onWheelZoom: (deltaY: number) => void;
  onDownloadSvg: () => void;
  onClose: () => void;
  onImageError: () => void;
  onImageZeroWidth: () => void;
}

export function DiagramFullscreenModal({
  open,
  format,
  objectUrl,
  scale,
  testIdPrefix,
  onZoomOut,
  onZoomIn,
  onResetZoom,
  onWheelZoom,
  onDownloadSvg,
  onClose,
  onImageError,
  onImageZeroWidth,
}: DiagramFullscreenModalProps) {
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const onWheelZoomRef = useRef(onWheelZoom);
  onWheelZoomRef.current = onWheelZoom;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
  } | null>(null);

  // The dialog portal mounts its viewport after the modal's initial effects.
  const attachViewport = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const handleNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      onWheelZoomRef.current(event.deltaY);
    };
    el.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleNativeWheel);
    };
  }, []);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPan({
      x: drag.panX + event.clientX - drag.startX,
      y: drag.panY + event.clientY - drag.startY,
    });
  };

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setPan({ x: 0, y: 0 });
          onClose();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-label="Diagram fullscreen preview"
        data-testid={`${testIdPrefix}-modal`}
        className="flex h-[min(90vh,52rem)] max-w-[calc(100vw-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl"
      >
        <DialogHeader className="shrink-0 border-b-2 border-border bg-muted/40 px-4 py-3 text-left">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <DialogTitle className="text-sm">{format.toUpperCase()} Diagram</DialogTitle>
              <DialogDescription className="text-xs">
                Zoom {Math.round(scale * 100)}% · Drag to pan
              </DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={onZoomOut}>
                <ZoomOut className="size-3.5" />
                Zoom Out
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setPan({ x: 0, y: 0 });
                  onResetZoom();
                }}
              >
                <RotateCcw className="size-3.5" />
                100%
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={onZoomIn}>
                <ZoomIn className="size-3.5" />
                Zoom In
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={onDownloadSvg}>
                <Download className="size-3.5" />
                SVG
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setPan({ x: 0, y: 0 });
                  onClose();
                }}
              >
                Close
              </Button>
            </div>
          </div>
        </DialogHeader>

        <div
          ref={attachViewport}
          className="relative flex-1 cursor-grab overflow-auto bg-background/80 p-4 select-none touch-none active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
        >
          <div className="flex min-h-full min-w-full items-center justify-center">
            <img
              src={objectUrl}
              alt={`${format} diagram fullscreen`}
              data-testid={`${testIdPrefix}-modal-image`}
              draggable={false}
              onError={onImageError}
              onLoad={(e) => {
                if (e.currentTarget.naturalWidth === 0) {
                  onImageZeroWidth();
                }
              }}
              style={{
                display: "block",
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
                transformOrigin: "center center",
                maxWidth: "none",
              }}
            />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
