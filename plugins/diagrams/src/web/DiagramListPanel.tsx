import type { DiagramFormat, DiagramRecord } from "../schema.ts";

export interface DiagramHeaderBarProps {
  totalCount: number;
  formatFilter: "" | DiagramFormat;
  errorMessage: string | null;
  statusMessage: string | null;
  onChangeFilter: (next: "" | DiagramFormat) => void;
  onRefresh: () => void;
}

export function DiagramHeaderBar({
  totalCount,
  formatFilter,
  errorMessage,
  statusMessage,
  onChangeFilter,
  onRefresh,
}: DiagramHeaderBarProps) {
  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h2 style={{ margin: 0 }}>Diagrams</h2>
          <div data-testid="diagrams-count" style={{ fontSize: 12, color: "#6b7280" }}>
            {totalCount} diagram(s)
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select
            aria-label="Filter diagram format"
            value={formatFilter}
            onChange={(e) => onChangeFilter(e.target.value as "" | DiagramFormat)}
          >
            <option value="">All formats</option>
            <option value="mermaid">Mermaid</option>
            <option value="d2">D2</option>
          </select>
          <button type="button" onClick={onRefresh}>
            Refresh
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          data-testid="diagrams-error-banner"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "#fef2f2",
            color: "#991b1b",
            border: "1px solid #fecaca",
          }}
        >
          {errorMessage}
        </div>
      ) : null}

      {statusMessage ? (
        <div
          role="status"
          data-testid="diagrams-status-banner"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "#ecfdf5",
            color: "#065f46",
            border: "1px solid #a7f3d0",
          }}
        >
          {statusMessage}
        </div>
      ) : null}
    </>
  );
}

export interface DiagramListPanelProps {
  diagrams: DiagramRecord[];
  selectedId: string | null;
  hasMore?: boolean;
  loadingMore?: boolean;
  onSelect: (diagram: DiagramRecord) => void;
  onLoadMore?: () => void;
}

export function DiagramListPanel({
  diagrams,
  selectedId,
  hasMore = false,
  loadingMore = false,
  onSelect,
  onLoadMore,
}: DiagramListPanelProps) {
  return (
    <div
      data-testid="diagrams-list"
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 6,
        padding: 8,
        display: "grid",
        gap: 6,
        alignContent: "start",
      }}
    >
      {diagrams.length === 0 ? (
        <div style={{ fontSize: 13, color: "#6b7280", padding: 6 }}>No diagrams yet.</div>
      ) : (
        <>
          {diagrams.map((d) => (
            <button
              key={d.id}
              type="button"
              data-testid={`diagram-item-${d.id}`}
              onClick={() => onSelect(d)}
              style={{
                textAlign: "left",
                padding: "8px 10px",
                borderRadius: 4,
                border: d.id === selectedId ? "1px solid #2563eb" : "1px solid #e5e7eb",
                background: d.id === selectedId ? "#eff6ff" : "#ffffff",
                cursor: "pointer",
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13 }}>{d.title}</div>
              <div style={{ fontSize: 11, color: "#6b7280" }}>
                {d.format} · v{d.version}
              </div>
            </button>
          ))}
          {hasMore && onLoadMore ? (
            <button
              type="button"
              data-testid="diagrams-load-more"
              onClick={onLoadMore}
              disabled={loadingMore}
              style={{ padding: "6px 10px", fontSize: 12, cursor: "pointer" }}
            >
              {loadingMore ? "Loading..." : "Load more"}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}
