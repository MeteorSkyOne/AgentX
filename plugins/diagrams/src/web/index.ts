import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { DIAGRAMS_PLUGIN_ID } from "../schema.ts";
import { clearDiagramCodeBlockCache, DiagramCodeBlock } from "./DiagramCodeBlock.tsx";
import { DiagramsView } from "./DiagramsView.tsx";
import { resetDiagramsWebState } from "./queue.ts";

export { createDiagramsClient, DiagramsApiError, type DiagramsClient } from "./client.ts";
export {
  clearDiagramCodeBlockCache,
  DiagramCodeBlock,
  type DiagramCodeBlockProps,
} from "./DiagramCodeBlock.tsx";
export { DiagramEditorPane, type DiagramEditorPaneProps } from "./DiagramEditorPane.tsx";
export {
  clampDiagramScale,
  DiagramPreview,
  type DiagramPreviewProps,
} from "./DiagramPreview.tsx";
export { DiagramsView, type DiagramsViewProps } from "./DiagramsView.tsx";
export { resetDiagramsWebState } from "./queue.ts";

export const diagramsWebManifest = {
  pluginId: DIAGRAMS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "diagrams",
  label: "Diagrams",
  order: 50,
};

export interface DiagramsWebPluginHost {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<Record<string, unknown>>;
    },
  ): Disposer;
  onSessionReset?(listener: () => void): Disposer;
}

export function registerDiagramsWebPlugin(host: DiagramsWebPluginHost): Disposer {
  const disposeView = host.registerSlot(diagramsWebManifest.slot, {
    id: diagramsWebManifest.viewId,
    pluginId: diagramsWebManifest.pluginId,
    label: diagramsWebManifest.label,
    order: diagramsWebManifest.order,
    component: DiagramsView as ComponentType<Record<string, unknown>>,
  });

  const disposeMermaid = host.registerSlot("markdown.codeBlocks", {
    id: "mermaid",
    pluginId: diagramsWebManifest.pluginId,
    label: "Mermaid Diagram",
    order: 10,
    component: DiagramCodeBlock as ComponentType<Record<string, unknown>>,
  });

  const disposeMmd = host.registerSlot("markdown.codeBlocks", {
    id: "mmd",
    pluginId: diagramsWebManifest.pluginId,
    label: "Mermaid Diagram (mmd)",
    order: 15,
    component: DiagramCodeBlock as ComponentType<Record<string, unknown>>,
  });

  const disposeD2 = host.registerSlot("markdown.codeBlocks", {
    id: "d2",
    pluginId: diagramsWebManifest.pluginId,
    label: "D2 Diagram",
    order: 20,
    component: DiagramCodeBlock as ComponentType<Record<string, unknown>>,
  });

  const disposeReset = host.onSessionReset?.(() => {
    clearDiagramCodeBlockCache();
    resetDiagramsWebState();
  });

  return () => {
    void disposeReset?.();
    clearDiagramCodeBlockCache();
    resetDiagramsWebState();
    void disposeD2();
    void disposeMmd();
    void disposeMermaid();
    void disposeView();
  };
}
