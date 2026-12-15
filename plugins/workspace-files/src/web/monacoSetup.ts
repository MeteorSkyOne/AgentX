let configuredPromise: Promise<void> | null = null;
let monacoReady = false;
let monacoApi: typeof import("monaco-editor") | null = null;

export function isMonacoConfigured(): boolean {
  return monacoReady;
}

export function setMonacoApi(api: typeof import("monaco-editor") | null): void {
  monacoApi = api;
}

export function buildWorkspaceFileModelUri(workspaceId: string, relPath: string): string {
  return `agentx://workspace/${encodeURIComponent(workspaceId)}/${relPath}`;
}

export function disposeWorkspaceFileModel(workspaceId: string, relPath: string): void {
  const api = monacoApi;
  if (!api?.Uri?.parse || !api?.editor?.getModel) return;
  const model = api.editor.getModel(
    api.Uri.parse(buildWorkspaceFileModelUri(workspaceId, relPath)),
  );
  if (model && !model.isDisposed()) {
    model.dispose();
  }
}

export function disposeWorkspaceModels(workspaceId: string): void {
  const api = monacoApi;
  if (!api?.editor?.getModels) return;
  const prefix = `agentx://workspace/${encodeURIComponent(workspaceId)}/`;
  for (const model of api.editor.getModels()) {
    if (!model.isDisposed() && model.uri.toString().startsWith(prefix)) {
      model.dispose();
    }
  }
}

export function ensureMonacoConfigured(): Promise<void> {
  if (configuredPromise) return configuredPromise;
  configuredPromise = (async () => {
    const [
      monaco,
      { loader },
      { default: EditorWorker },
      { default: JsonWorker },
      { default: CssWorker },
      { default: HtmlWorker },
      { default: TsWorker },
    ] = await Promise.all([
      import("monaco-editor"),
      import("@monaco-editor/react"),
      import("monaco-editor/esm/vs/editor/editor.worker?worker"),
      import("monaco-editor/esm/vs/language/json/json.worker?worker"),
      import("monaco-editor/esm/vs/language/css/css.worker?worker"),
      import("monaco-editor/esm/vs/language/html/html.worker?worker"),
      import("monaco-editor/esm/vs/language/typescript/ts.worker?worker"),
    ]);

    const envTarget = globalThis as {
      MonacoEnvironment?: { getWorker: (_workerId: string, label: string) => Worker };
    };
    envTarget.MonacoEnvironment = {
      getWorker(_workerId: string, label: string): Worker {
        if (label === "json") return new JsonWorker();
        if (label === "css" || label === "scss" || label === "less") return new CssWorker();
        if (label === "html" || label === "handlebars" || label === "razor")
          return new HtmlWorker();
        if (label === "typescript" || label === "javascript") return new TsWorker();
        return new EditorWorker();
      },
    };

    loader.config({ monaco });
    monacoApi = monaco;
    monacoReady = true;
  })();
  return configuredPromise;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  go: "go",
  rs: "rust",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  sql: "sql",
  xml: "xml",
  svg: "xml",
};

export function monacoLanguageForPath(path: string): string {
  const file = path.split("/").pop()?.toLowerCase() ?? "";
  if (file === "dockerfile") return "dockerfile";
  const dot = file.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  const ext = file.slice(dot + 1);
  return LANGUAGE_BY_EXT[ext] ?? "plaintext";
}

export function isMonacoCancellationError(reason: unknown): boolean {
  if (typeof reason === "string") {
    const trimmed = reason.trim();
    return (
      trimmed === "Canceled" || trimmed === "Uncaught Canceled" || trimmed === "Error: Canceled"
    );
  }
  if (!reason || typeof reason !== "object") return false;
  const r = reason as { name?: unknown; message?: unknown; type?: unknown };
  if (r.type === "cancelation") return true;
  return r.name === "Canceled" || r.message === "Canceled";
}

let activeCancellationGuards = 0;
let guardReleaseTimer: ReturnType<typeof setTimeout> | null = null;
let guardedWindow: Window | null = null;
let guardedRejectionHandler: ((event: PromiseRejectionEvent) => void) | null = null;
let guardedErrorHandler: ((event: ErrorEvent) => void) | null = null;

function detachCancellationGuard(): void {
  if (guardReleaseTimer !== null) {
    clearTimeout(guardReleaseTimer);
    guardReleaseTimer = null;
  }
  const win = guardedWindow;
  const rej = guardedRejectionHandler;
  const err = guardedErrorHandler;
  guardedWindow = null;
  guardedRejectionHandler = null;
  guardedErrorHandler = null;
  if (win) {
    try {
      if (rej) win.removeEventListener("unhandledrejection", rej);
      if (err) win.removeEventListener("error", err);
    } catch {
      // Ignore if DOM environment has already torn down
    }
  }
}

export function installMonacoCancellationGuard(graceMs = 2_000): () => void {
  if (typeof window === "undefined") return () => {};
  const win = window;
  if (guardReleaseTimer !== null) {
    clearTimeout(guardReleaseTimer);
    guardReleaseTimer = null;
  }
  if (guardedWindow && guardedWindow !== win) {
    detachCancellationGuard();
  }
  if (!guardedWindow) {
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (isMonacoCancellationError(event.reason)) {
        event.preventDefault();
      }
    };
    const onWindowError = (event: ErrorEvent) => {
      if (isMonacoCancellationError(event.error ?? event.message)) {
        event.preventDefault();
      }
    };
    win.addEventListener("unhandledrejection", onUnhandledRejection);
    win.addEventListener("error", onWindowError);
    guardedWindow = win;
    guardedRejectionHandler = onUnhandledRejection;
    guardedErrorHandler = onWindowError;
  }
  activeCancellationGuards += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCancellationGuards = Math.max(0, activeCancellationGuards - 1);
    if (activeCancellationGuards === 0) {
      if (guardReleaseTimer !== null) clearTimeout(guardReleaseTimer);
      if (graceMs <= 0) {
        detachCancellationGuard();
      } else {
        guardReleaseTimer = setTimeout(() => {
          guardReleaseTimer = null;
          if (activeCancellationGuards === 0) {
            detachCancellationGuard();
          }
        }, graceMs);
        guardReleaseTimer.unref?.();
      }
    }
  };
}

export function isImageFilePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(path.trim());
}
