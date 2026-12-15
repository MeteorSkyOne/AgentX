import type { ComponentType, CSSProperties } from "react";

export type PrismHighlighterComponent = ComponentType<{
  language?: string;
  style?: Record<string, CSSProperties>;
  PreTag?: string;
  codeTagProps?: { style?: CSSProperties };
  customStyle?: CSSProperties;
  wrapLongLines?: boolean;
  children?: string;
}>;

export interface PrismBundle {
  SyntaxHighlighter: PrismHighlighterComponent;
  styles: {
    dark: Record<string, CSSProperties>;
    light: Record<string, CSSProperties>;
  };
}

let prismPromise: Promise<PrismBundle> | null = null;
const registeredLanguages = new Set<string>();
let katexCssLoaded = false;

export function hasMathSyntax(text: string): boolean {
  return text.includes("$") || text.includes("\\(") || text.includes("\\[");
}

export function ensureKatexCss(): void {
  if (katexCssLoaded) return;
  katexCssLoaded = true;
  void import("katex/dist/katex.min.css").catch(() => {
    // Ignore CSS side-effect import errors in headless test runners
  });
}

function createCodeStyle(style: Record<string, CSSProperties>): Record<string, CSSProperties> {
  return {
    ...style,
    'pre[class*="language-"]': {
      ...(style['pre[class*="language-"]'] ?? {}),
      background: "transparent",
      margin: 0,
      padding: "0.75rem",
      fontSize: "0.875rem",
    },
    'code[class*="language-"]': {
      ...(style['code[class*="language-"]'] ?? {}),
      background: "transparent",
    },
  };
}

export async function loadPrismBundle(): Promise<PrismBundle> {
  if (!prismPromise) {
    prismPromise = Promise.all([
      import("react-syntax-highlighter/dist/esm/prism-light"),
      import("react-syntax-highlighter/dist/esm/styles/prism/one-dark"),
      import("react-syntax-highlighter/dist/esm/styles/prism/one-light"),
    ]).then(([prismMod, darkMod, lightMod]) => ({
      SyntaxHighlighter: prismMod.default as unknown as PrismHighlighterComponent,
      styles: {
        dark: createCodeStyle(darkMod.default),
        light: createCodeStyle(lightMod.default),
      },
    }));
  }
  return prismPromise;
}

const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: unknown }>> = {
  typescript: () => import("react-syntax-highlighter/dist/esm/languages/prism/typescript"),
  ts: () => import("react-syntax-highlighter/dist/esm/languages/prism/typescript"),
  tsx: () => import("react-syntax-highlighter/dist/esm/languages/prism/tsx"),
  javascript: () => import("react-syntax-highlighter/dist/esm/languages/prism/javascript"),
  js: () => import("react-syntax-highlighter/dist/esm/languages/prism/javascript"),
  jsx: () => import("react-syntax-highlighter/dist/esm/languages/prism/jsx"),
  python: () => import("react-syntax-highlighter/dist/esm/languages/prism/python"),
  py: () => import("react-syntax-highlighter/dist/esm/languages/prism/python"),
  go: () => import("react-syntax-highlighter/dist/esm/languages/prism/go"),
  bash: () => import("react-syntax-highlighter/dist/esm/languages/prism/bash"),
  sh: () => import("react-syntax-highlighter/dist/esm/languages/prism/bash"),
  shell: () => import("react-syntax-highlighter/dist/esm/languages/prism/bash"),
  json: () => import("react-syntax-highlighter/dist/esm/languages/prism/json"),
  yaml: () => import("react-syntax-highlighter/dist/esm/languages/prism/yaml"),
  yml: () => import("react-syntax-highlighter/dist/esm/languages/prism/yaml"),
  css: () => import("react-syntax-highlighter/dist/esm/languages/prism/css"),
  html: () => import("react-syntax-highlighter/dist/esm/languages/prism/markup"),
  xml: () => import("react-syntax-highlighter/dist/esm/languages/prism/markup"),
  markup: () => import("react-syntax-highlighter/dist/esm/languages/prism/markup"),
  sql: () => import("react-syntax-highlighter/dist/esm/languages/prism/sql"),
  rust: () => import("react-syntax-highlighter/dist/esm/languages/prism/rust"),
  rs: () => import("react-syntax-highlighter/dist/esm/languages/prism/rust"),
  markdown: () => import("react-syntax-highlighter/dist/esm/languages/prism/markdown"),
  md: () => import("react-syntax-highlighter/dist/esm/languages/prism/markdown"),
  diff: () => import("react-syntax-highlighter/dist/esm/languages/prism/diff"),
  c: () => import("react-syntax-highlighter/dist/esm/languages/prism/c"),
  cpp: () => import("react-syntax-highlighter/dist/esm/languages/prism/cpp"),
  csharp: () => import("react-syntax-highlighter/dist/esm/languages/prism/csharp"),
  docker: () => import("react-syntax-highlighter/dist/esm/languages/prism/docker"),
  graphql: () => import("react-syntax-highlighter/dist/esm/languages/prism/graphql"),
  hcl: () => import("react-syntax-highlighter/dist/esm/languages/prism/hcl"),
  ini: () => import("react-syntax-highlighter/dist/esm/languages/prism/ini"),
  java: () => import("react-syntax-highlighter/dist/esm/languages/prism/java"),
  kotlin: () => import("react-syntax-highlighter/dist/esm/languages/prism/kotlin"),
  lua: () => import("react-syntax-highlighter/dist/esm/languages/prism/lua"),
  makefile: () => import("react-syntax-highlighter/dist/esm/languages/prism/makefile"),
  php: () => import("react-syntax-highlighter/dist/esm/languages/prism/php"),
  powershell: () => import("react-syntax-highlighter/dist/esm/languages/prism/powershell"),
  ruby: () => import("react-syntax-highlighter/dist/esm/languages/prism/ruby"),
  swift: () => import("react-syntax-highlighter/dist/esm/languages/prism/swift"),
  toml: () => import("react-syntax-highlighter/dist/esm/languages/prism/toml"),
};

export const SUPPORTED_PRISM_LANGUAGES = Object.keys(LANGUAGE_LOADERS);

export async function ensurePrismLanguage(
  highlighter: PrismHighlighterComponent,
  language: string,
): Promise<void> {
  const key = language.trim().toLowerCase();
  if (!key || registeredLanguages.has(key)) return;
  const loader = LANGUAGE_LOADERS[key];
  if (!loader) return;
  const mod = await loader().catch(() => null);
  const register = (
    highlighter as unknown as { registerLanguage?: (l: string, g: unknown) => void }
  ).registerLanguage;
  if (mod?.default && typeof register === "function") {
    register(key, mod.default);
    registeredLanguages.add(key);
  }
}

export function normalizeCodeLanguage(language: string): string {
  const normalized = language.trim().toLowerCase();
  switch (normalized) {
    case "shell-session":
    case "console":
    case "terminal":
    case "zsh":
      return "bash";
    case "dockerfile":
      return "docker";
    case "c++":
      return "cpp";
    case "c#":
    case "cs":
      return "csharp";
    case "make":
      return "makefile";
    case "terraform":
    case "tf":
      return "hcl";
    case "plaintext":
    case "plain":
      return "text";
    case "mmd":
      return "mermaid";
    default:
      return normalized;
  }
}
