import { lazy, Suspense } from "react";
import type { MarkdownRendererProps } from "./MarkdownRenderer.tsx";
import type { WorkspacePathTarget } from "./workspacePaths.ts";

const LazyMarkdownInner = lazy(() =>
  import("./MarkdownRenderer.tsx").then((m) => ({ default: m.MarkdownRenderer })),
);

export type { MarkdownRendererProps, WorkspacePathTarget };

export function LazyMarkdownRenderer(props: MarkdownRendererProps) {
  return (
    <Suspense
      fallback={<div className="p-4 text-xs text-muted-foreground">Rendering preview...</div>}
    >
      <LazyMarkdownInner {...props} />
    </Suspense>
  );
}
