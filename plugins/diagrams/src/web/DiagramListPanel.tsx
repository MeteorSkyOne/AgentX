import { Badge, Button, Card, Select } from "@agentx/web-core/ui";
import { RefreshCw } from "lucide-react";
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
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold tracking-tight text-foreground">
            Diagrams
          </h2>
          <div data-testid="diagrams-count" className="text-xs text-muted-foreground">
            {totalCount} diagram(s)
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Select
            aria-label="Filter diagram format"
            value={formatFilter}
            onChange={(e) => onChangeFilter(e.target.value as "" | DiagramFormat)}
            className="w-36"
          >
            <option value="">All formats</option>
            <option value="mermaid">Mermaid</option>
            <option value="d2">D2</option>
          </Select>
          <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          data-testid="diagrams-error-banner"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {errorMessage}
        </div>
      ) : null}

      {statusMessage ? (
        <div
          role="status"
          data-testid="diagrams-status-banner"
          className="rounded-xl border-2 border-primary/40 bg-primary/10 px-3 py-2 text-sm text-foreground"
        >
          {statusMessage}
        </div>
      ) : null}
    </div>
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
    <Card data-testid="diagrams-list" className="gap-2 p-2.5">
      {diagrams.length === 0 ? (
        <div className="p-2 text-xs text-muted-foreground">No diagrams yet.</div>
      ) : (
        <>
          {diagrams.map((d) => {
            const active = d.id === selectedId;
            return (
              <button
                key={d.id}
                type="button"
                data-testid={`diagram-item-${d.id}`}
                onClick={() => onSelect(d)}
                className={
                  active
                    ? "flex w-full cursor-pointer flex-col gap-1 rounded-xl border-2 border-primary bg-primary/12 px-3 py-2 text-left shadow-chunk-xs transition-colors"
                    : "flex w-full cursor-pointer flex-col gap-1 rounded-xl border-2 border-border bg-background/60 px-3 py-2 text-left transition-colors hover:bg-accent/40"
                }
              >
                <div className="truncate font-display text-sm font-bold text-foreground">
                  {d.title}
                </div>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge
                    variant={active ? "default" : "secondary"}
                    className="px-1.5 py-0 text-[10px] uppercase"
                  >
                    {d.format}
                  </Badge>
                  <span>v{d.version}</span>
                </div>
              </button>
            );
          })}
          {hasMore && onLoadMore ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="diagrams-load-more"
              onClick={onLoadMore}
              disabled={loadingMore}
              className="w-full"
            >
              {loadingMore ? "Loading..." : "Load more"}
            </Button>
          ) : null}
        </>
      )}
    </Card>
  );
}
