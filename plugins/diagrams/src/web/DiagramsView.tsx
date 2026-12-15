import { DiagramCreateForm } from "./DiagramCreateForm.tsx";
import { DiagramEditorPane } from "./DiagramEditorPane.tsx";
import { DiagramHeaderBar, DiagramListPanel } from "./DiagramListPanel.tsx";
import { useDiagramsStudio } from "./useDiagramsStudio.ts";

export interface DiagramsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function DiagramsView({ token = null, projectId = null }: DiagramsViewProps) {
  const studio = useDiagramsStudio(token, projectId);

  if (!token || !projectId) {
    return (
      <div data-testid="diagrams-view" className="p-6 text-sm text-muted-foreground">
        Select a project to manage diagrams.
      </div>
    );
  }

  return (
    <div
      data-testid="diagrams-view"
      className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 overflow-y-auto p-4 md:p-6"
    >
      <DiagramHeaderBar
        totalCount={studio.totalCount}
        formatFilter={studio.formatFilter}
        errorMessage={studio.errorMessage}
        statusMessage={studio.statusMessage}
        onChangeFilter={studio.changeFilter}
        onRefresh={studio.refresh}
      />

      <DiagramCreateForm creating={studio.creating} onCreate={studio.handleCreate} />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[260px_1fr] md:items-start">
        <DiagramListPanel
          diagrams={studio.diagrams}
          selectedId={studio.selectedId}
          hasMore={studio.hasMore}
          loadingMore={studio.loadingMore}
          onSelect={studio.applyDiagramToEditor}
          onLoadMore={() => {
            void studio.handleLoadMore();
          }}
        />
        {studio.selected ? (
          <DiagramEditorPane
            selected={studio.selected}
            title={studio.draft.title}
            format={studio.draft.format}
            description={studio.draft.description}
            source={studio.draft.source}
            dirty={studio.dirty}
            saving={studio.saving}
            previewSvg={studio.preview.svg}
            previewLoading={studio.preview.loading}
            previewError={studio.preview.error}
            conflictRecord={studio.conflictRecord}
            onChangeTitle={(title) => studio.updateDraft({ title })}
            onChangeFormat={(format) => studio.updateDraft({ format })}
            onChangeDescription={(description) => studio.updateDraft({ description })}
            onChangeSource={(source) => studio.updateDraft({ source })}
            onSave={() => {
              void studio.handleSaveSelected();
            }}
            onDelete={() => {
              void studio.handleDeleteSelected();
            }}
            onRenderNow={() => {
              void studio.preview.renderNow(studio.draft.format, studio.draft.source);
            }}
            onReloadLatest={studio.reloadLatest}
          />
        ) : (
          <div className="rounded-xl border-2 border-dashed border-border bg-card/50 p-6 text-center text-sm text-muted-foreground">
            Select or create a diagram to edit and preview.
          </div>
        )}
      </div>
    </div>
  );
}
