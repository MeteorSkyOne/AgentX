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
    <section
      data-testid="diagram-editor-pane"
      style={{ display: "grid", gap: 12, alignContent: "start" }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ fontSize: 12, color: "#6b7280" }}>
          <strong data-testid="diagram-editor-heading" style={{ color: "#111827", fontSize: 14 }}>
            {selected.title}
          </strong>{" "}
          · v{selected.version}
          {dirty ? " (unsaved changes)" : ""}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" onClick={onRenderNow} disabled={previewLoading || !source.trim()}>
            Render Preview
          </button>
          <button
            type="button"
            data-testid="diagram-save-btn"
            onClick={onSave}
            disabled={!title.trim() || !source.trim()}
          >
            {saving ? "Saving..." : "Save Diagram"}
          </button>
          <button
            type="button"
            data-testid="diagram-delete-btn"
            onClick={onDelete}
            style={{ color: "#991b1b" }}
          >
            Delete
          </button>
        </div>
      </div>

      {conflictRecord ? (
        <div
          role="alert"
          data-testid="diagram-conflict-banner"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "#fffbeb",
            border: "1px solid #fcd34d",
            color: "#92400e",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span>
            Version conflict: server is now at v{conflictRecord.version}. Reload latest before
            saving.
          </span>
          <button type="button" onClick={() => onReloadLatest(conflictRecord)}>
            Reload latest
          </button>
        </div>
      ) : null}

      <div style={{ display: "grid", gap: 8 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            type="text"
            aria-label="Edit diagram title"
            value={title}
            onChange={(e) => onChangeTitle(e.target.value)}
            style={{ flex: 1, minWidth: 200, padding: 6 }}
          />
          <select
            aria-label="Edit diagram format"
            value={format}
            onChange={(e) => onChangeFormat(e.target.value as DiagramFormat)}
            style={{ padding: 6 }}
          >
            <option value="mermaid">Mermaid</option>
            <option value="d2">D2</option>
          </select>
        </div>
        <input
          type="text"
          aria-label="Edit diagram description"
          placeholder="Optional description"
          value={description}
          onChange={(e) => onChangeDescription(e.target.value)}
          style={{ padding: 6 }}
        />
        <textarea
          aria-label="Edit diagram source"
          data-testid="diagram-source-editor"
          rows={10}
          value={source}
          onChange={(e) => onChangeSource(e.target.value)}
          style={{
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: 12,
            padding: 8,
            resize: "vertical",
          }}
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
    </section>
  );
}
