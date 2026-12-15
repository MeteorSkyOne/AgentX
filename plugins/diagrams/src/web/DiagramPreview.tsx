import { Badge, Button, Card } from "@agentx/web-core/ui";
import {
  AlertTriangle,
  Code2,
  Download,
  Maximize2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { DiagramFormat } from "../schema.ts";
import { DiagramFullscreenModal } from "./DiagramFullscreenModal.tsx";

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;

export function clampDiagramScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(scale.toFixed(3))));
}

function nextWheelScale(current: number, deltaY: number): number {
  const multiplier = Math.exp(-deltaY * 0.0015);
  return clampDiagramScale(current * multiplier);
}

export interface DiagramPreviewProps {
  format: DiagramFormat;
  source: string;
  svg: string | null;
  loading: boolean;
  error: string | null;
  testIdPrefix?: string;
}

/**
 * Renders sanitized SVG exclusively via `Blob` + `<img src="blob:...">` (never `dangerouslySetInnerHTML`)
 * so browser sandboxing guarantees zero script execution, zero event handlers, and zero external fetches.
 */
export function DiagramPreview({
  format,
  source,
  svg,
  loading,
  error,
  testIdPrefix = "diagram",
}: DiagramPreviewProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    setDecodeError(null);
    if (!svg) {
      setObjectUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [svg]);

  const viewKey = `${format}\0${source}`;
  const [lastViewKey, setLastViewKey] = useState(viewKey);
  if (lastViewKey !== viewKey) {
    setLastViewKey(viewKey);
    setScale(1);
    setModalOpen(false);
    setDecodeError(null);
  }

  const handleDownloadSvg = () => {
    if (!svg) return;
    const dlUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const anchor = document.createElement("a");
    anchor.href = dlUrl;
    anchor.download = `diagram-${format}.svg`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 100);
  };

  const effectiveError = error ?? decodeError;
  if (effectiveError) {
    return (
      <div
        role="alert"
        data-testid={`${testIdPrefix}-error`}
        className="grid gap-2 rounded-xl border-2 border-destructive/40 bg-destructive/10 p-3 text-destructive"
      >
        <div className="flex items-center gap-2 text-sm font-display font-bold">
          <AlertTriangle className="size-4 shrink-0" />
          <span>{format.toUpperCase()} render failed</span>
        </div>
        <div className="text-xs text-destructive/90">{effectiveError}</div>
        <pre className="m-0 max-h-48 overflow-auto rounded-lg border border-border bg-card p-2 font-mono text-xs text-foreground">
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <Card
      data-testid={`${testIdPrefix}-preview`}
      className="gap-0 overflow-hidden p-0 shadow-chunk-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-border bg-muted/50 px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="uppercase">
            {format}
          </Badge>
          <span className="font-display font-semibold text-foreground">Preview</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Zoom out diagram"
            title="Zoom out diagram"
            disabled={!objectUrl}
            onClick={() => setScale((s) => clampDiagramScale(s / 1.25))}
          >
            <ZoomOut className="size-3.5" />
          </Button>
          <span
            data-testid={`${testIdPrefix}-zoom-label`}
            className="min-w-11 text-center font-mono text-xs text-muted-foreground"
          >
            {Math.round(scale * 100)}%
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Zoom in diagram"
            title="Zoom in diagram"
            disabled={!objectUrl}
            onClick={() => setScale((s) => clampDiagramScale(s * 1.25))}
          >
            <ZoomIn className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Reset diagram zoom"
            title="Reset diagram zoom"
            disabled={!objectUrl}
            onClick={() => setScale(1)}
          >
            <RotateCcw className="size-3.5" />
            Reset
          </Button>
          <Button
            type="button"
            variant={showSource ? "secondary" : "ghost"}
            size="sm"
            aria-label="Toggle diagram source"
            title="Toggle diagram source"
            onClick={() => setShowSource((v) => !v)}
          >
            <Code2 className="size-3.5" />
            Source
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Download SVG"
            title="Download SVG"
            disabled={!svg}
            onClick={handleDownloadSvg}
          >
            <Download className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Expand diagram preview"
            title="Expand diagram preview"
            disabled={!objectUrl}
            onClick={() => setModalOpen(true)}
          >
            <Maximize2 className="size-3.5" />
            Expand
          </Button>
        </div>
      </div>

      {showSource ? (
        <pre
          data-testid={`${testIdPrefix}-source`}
          className="m-0 max-h-60 overflow-auto border-b-2 border-border bg-muted/30 p-3 font-mono text-xs text-foreground"
        >
          <code>{source}</code>
        </pre>
      ) : null}

      <div className="max-h-[26rem] overflow-auto bg-background/60 p-3">
        {loading && !objectUrl ? (
          <div role="status" className="text-xs text-muted-foreground">
            Rendering {format} diagram...
          </div>
        ) : objectUrl ? (
          <img
            src={objectUrl}
            alt={`${format} diagram`}
            data-testid={`${testIdPrefix}-image`}
            onError={() => {
              setModalOpen(false);
              setDecodeError("Failed to decode rendered SVG image");
            }}
            onLoad={(e) => {
              if (e.currentTarget.naturalWidth === 0) {
                setModalOpen(false);
                setDecodeError("Rendered SVG image failed to decode");
              } else {
                setDecodeError(null);
              }
            }}
            style={{
              display: "block",
              transform: scale === 1 ? undefined : `scale(${scale})`,
              transformOrigin: "top left",
              maxWidth: scale === 1 ? "100%" : "none",
              height: "auto",
            }}
          />
        ) : (
          <div className="text-xs text-muted-foreground">No diagram rendered yet.</div>
        )}
      </div>

      {modalOpen && objectUrl ? (
        <DiagramFullscreenModal
          open={modalOpen}
          format={format}
          objectUrl={objectUrl}
          scale={scale}
          testIdPrefix={testIdPrefix}
          onZoomOut={() => setScale((s) => clampDiagramScale(s / 1.25))}
          onZoomIn={() => setScale((s) => clampDiagramScale(s * 1.25))}
          onResetZoom={() => setScale(1)}
          onWheelZoom={(deltaY) => setScale((s) => nextWheelScale(s, deltaY))}
          onDownloadSvg={handleDownloadSvg}
          onClose={() => setModalOpen(false)}
          onImageError={() => {
            setModalOpen(false);
            setDecodeError("Failed to decode rendered SVG image");
          }}
          onImageZeroWidth={() => {
            setModalOpen(false);
            setDecodeError("Rendered SVG image failed to decode");
          }}
        />
      ) : null}
    </Card>
  );
}
