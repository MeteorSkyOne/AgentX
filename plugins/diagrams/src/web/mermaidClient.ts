import { DiagramsApiError } from "./client.ts";

const FALLBACK_HTTP_STATUSES = new Set([401, 404, 501, 502, 503, 504]);

export function shouldFallbackToClientMermaid(err: unknown): boolean {
  if (err instanceof DiagramsApiError) {
    return FALLBACK_HTTP_STATUSES.has(err.status);
  }
  return true;
}

export interface MermaidInitializeConfig {
  startOnLoad: boolean;
  securityLevel: "strict";
  theme: "default" | "dark";
  flowchart?: { htmlLabels: boolean };
}

export interface MermaidInstance {
  initialize(config: MermaidInitializeConfig): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

export type MermaidLoader = () => Promise<MermaidInstance>;

async function defaultMermaidLoader(): Promise<MermaidInstance> {
  const mod = await import("mermaid");
  return mod.default as unknown as MermaidInstance;
}

let customLoader: MermaidLoader | null = null;
let initializedTheme: "light" | "dark" | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

export function setMermaidLoaderForTests(loader: MermaidLoader | null): void {
  customLoader = loader;
  initializedTheme = null;
}

export function resetMermaidClientForTests(): void {
  customLoader = null;
  initializedTheme = null;
  renderQueue = Promise.resolve();
  renderSeq = 0;
}

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task, task);
  renderQueue = next.catch(() => undefined);
  return next;
}

export async function renderMermaidClient(
  source: string,
  theme: "light" | "dark",
): Promise<string> {
  const loader = customLoader ?? defaultMermaidLoader;
  const mermaid = await loader();
  const renderId = `agentx-mmd-${++renderSeq}`;

  return enqueueRender(async () => {
    if (initializedTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: theme === "dark" ? "dark" : "default",
        flowchart: { htmlLabels: false },
      });
      initializedTheme = theme;
    }

    try {
      const result = await mermaid.render(renderId, source);
      if (!result.svg?.trim()) {
        throw new Error("Mermaid returned empty SVG output");
      }
      return result.svg;
    } finally {
      if (typeof document !== "undefined") {
        document.getElementById(`d${renderId}`)?.remove();
      }
    }
  });
}
