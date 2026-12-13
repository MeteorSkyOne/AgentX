import { useEffect, useState } from "react";
import type { DiagramFormat } from "../schema.ts";

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;

export function clampDiagramScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(scale.toFixed(3))));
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

  const effectiveError = error ?? decodeError;
  if (effectiveError) {
    return (
      <div
        role="alert"
        data-testid={`${testIdPrefix}-error`}
        style={{
          border: "1px solid #fecaca",
          borderRadius: 6,
          background: "#fef2f2",
          padding: 12,
          display: "grid",
          gap: 8,
        }}
      >
        <div style={{ fontWeight: 600, color: "#991b1b", fontSize: 13 }}>
          {format.toUpperCase()} render failed
        </div>
        <div style={{ color: "#7f1d1d", fontSize: 12 }}>{effectiveError}</div>
        <pre
          style={{
            margin: 0,
            padding: 8,
            borderRadius: 4,
            background: "#ffffff",
            border: "1px solid #fee2e2",
            maxHeight: 180,
            overflow: "auto",
            fontSize: 12,
          }}
        >
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      data-testid={`${testIdPrefix}-preview`}
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 6,
        background: "#ffffff",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: "6px 10px",
          borderBottom: "1px solid #e5e7eb",
          background: "#f9fafb",
          fontSize: 12,
        }}
      >
        <span style={{ fontWeight: 600, color: "#374151" }}>{format.toUpperCase()} Preview</span>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <button
            type="button"
            aria-label="Zoom out diagram"
            disabled={!objectUrl}
            onClick={() => setScale((s) => clampDiagramScale(s / 1.25))}
          >
            -
          </button>
          <span data-testid={`${testIdPrefix}-zoom-label`}>{Math.round(scale * 100)}%</span>
          <button
            type="button"
            aria-label="Zoom in diagram"
            disabled={!objectUrl}
            onClick={() => setScale((s) => clampDiagramScale(s * 1.25))}
          >
            +
          </button>
          <button
            type="button"
            aria-label="Reset diagram zoom"
            disabled={!objectUrl}
            onClick={() => setScale(1)}
          >
            Reset
          </button>
          <button
            type="button"
            aria-label="Expand diagram preview"
            disabled={!objectUrl}
            onClick={() => setModalOpen(true)}
          >
            Expand
          </button>
        </div>
      </div>

      <div style={{ padding: 12, maxHeight: 420, overflow: "auto" }}>
        {loading && !objectUrl ? (
          <div role="status" style={{ fontSize: 12, color: "#6b7280" }}>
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
          <div style={{ fontSize: 12, color: "#6b7280" }}>No diagram rendered yet.</div>
        )}
      </div>

      {modalOpen && objectUrl ? (
        <div
          role="dialog"
          aria-label="Diagram fullscreen preview"
          data-testid={`${testIdPrefix}-modal`}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.65)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
            padding: 24,
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: 8,
              width: "min(92vw, 1100px)",
              height: "min(88vh, 800px)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "10px 14px",
                borderBottom: "1px solid #e5e7eb",
              }}
            >
              <strong>
                {format.toUpperCase()} Diagram ({Math.round(scale * 100)}%)
              </strong>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" onClick={() => setScale((s) => clampDiagramScale(s / 1.25))}>
                  Zoom Out
                </button>
                <button type="button" onClick={() => setScale(1)}>
                  100%
                </button>
                <button type="button" onClick={() => setScale((s) => clampDiagramScale(s * 1.25))}>
                  Zoom In
                </button>
                <button type="button" onClick={() => setModalOpen(false)}>
                  Close
                </button>
              </div>
            </div>
            <div style={{ flex: 1, overflow: "auto", padding: 16 }}>
              <img
                src={objectUrl}
                alt={`${format} diagram fullscreen`}
                data-testid={`${testIdPrefix}-modal-image`}
                onError={() => {
                  setModalOpen(false);
                  setDecodeError("Failed to decode rendered SVG image");
                }}
                onLoad={(e) => {
                  if (e.currentTarget.naturalWidth === 0) {
                    setModalOpen(false);
                    setDecodeError("Rendered SVG image failed to decode");
                  }
                }}
                style={{
                  display: "block",
                  transform: `scale(${scale})`,
                  transformOrigin: "top left",
                  maxWidth: "none",
                }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
