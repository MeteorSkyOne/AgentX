import { Badge, Button, Card, Input, Select, Textarea } from "@agentx/web-core/ui";
import { AlertTriangle, Play, RotateCcw, Save, Trash2 } from "lucide-react";
import type { DiagramFormat, DiagramRecord } from "../schema.ts";
import { DiagramPreview } from "./DiagramPreview.tsx";

export interface DiagramEditorPaneProps {
  selected: DiagramRecord;
  title: string;
  format: DiagramFormat;
  description: string;
  source: string;
  dirty: boolean;
  saving: boolean;
  previewSvg: string | null;
  previewLoading: boolean;
  previewError: string | null;
  conflictRecord: DiagramRecord | null;
  onChangeTitle: (value: string) => void;
  onChangeFormat: (value: DiagramFormat) => void;
  onChangeDescription: (value: string) => void;
  onChangeSource: (value: string) => void;
  onSave: () => void;
  onDelete: () => void;
  onRenderNow: () => void;
  onReloadLatest: (record: DiagramRecord) => void;
}

export function DiagramEditorPane({
  selected,
  title,
  format,
  description,
  source,
  dirty,
  saving,
  previewSvg,
  previewLoading,
  previewError,
  conflictRecord,
  onChangeTitle,
  onChangeFormat,
  onChangeDescription,
  onChangeSource,
  onSave,
  onDelete,
  onRenderNow,
  onReloadLatest,
}: DiagramEditorPaneProps) {
  return (
    <Card data-testid="diagram-editor-pane" className="gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <strong
            data-testid="diagram-editor-heading"
            className="font-display text-base font-bold text-foreground"
          >
            {selected.title}
          </strong>
          <Badge variant="outline">v{selected.version}</Badge>
          {dirty ? <Badge variant="secondary">unsaved changes</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRenderNow}
            disabled={previewLoading || !source.trim()}
          >
            <Play className="size-3.5" />
            Render Preview
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="diagram-save-btn"
            onClick={onSave}
            disabled={!title.trim() || !source.trim()}
          >
            <Save className="size-3.5" />
            {saving ? "Saving..." : "Save Diagram"}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="diagram-delete-btn"
            onClick={onDelete}
          >
            <Trash2 className="size-3.5" />
            Delete
          </Button>
        </div>
      </div>

      {conflictRecord ? (
        <div
          role="alert"
          data-testid="diagram-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-amber-500" />
            Version conflict: server is now at v{conflictRecord.version}. Reload latest before
            saving.
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onReloadLatest(conflictRecord)}
          >
            <RotateCcw className="size-3.5" />
            Reload latest
          </Button>
        </div>
      ) : null}

      <div className="grid gap-2.5">
        <div className="flex flex-wrap gap-2">
          <Input
            type="text"
            aria-label="Edit diagram title"
            value={title}
            onChange={(e) => onChangeTitle(e.target.value)}
            className="min-w-48 flex-1"
          />
          <Select
            aria-label="Edit diagram format"
            value={format}
            onChange={(e) => onChangeFormat(e.target.value as DiagramFormat)}
            className="w-36"
          >
            <option value="mermaid">Mermaid</option>
            <option value="d2">D2</option>
          </Select>
        </div>
        <Input
          type="text"
          aria-label="Edit diagram description"
          placeholder="Optional description"
          value={description}
          onChange={(e) => onChangeDescription(e.target.value)}
        />
        <Textarea
          aria-label="Edit diagram source"
          data-testid="diagram-source-editor"
          rows={10}
          value={source}
          onChange={(e) => onChangeSource(e.target.value)}
          className="min-h-44 resize-y font-mono text-xs"
        />
      </div>

      <DiagramPreview
        format={format}
        source={source}
        svg={previewSvg}
        loading={previewLoading}
        error={previewError}
        testIdPrefix="diagram-studio"
      />
    </Card>
  );
}
