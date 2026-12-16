import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const apiTarget = process.env.AGENTX_API_TARGET ?? "http://127.0.0.1:3000";

// Only remove fallback formats of the same local face. Keep standalone fonts (e.g. Codicon).
export function preferWoff2(src: string): string {
  const [first, ...fallbacks] = src.split(",");
  const stem = first?.match(
    /^url\(["']?([^"'()]*\/(?:nunito-|baloo-2-|KaTeX_)[\w-]+)\.woff2["']?\)\s*format\(["']?woff2["']?\)$/,
  )?.[1];
  if (!first || !stem || stem.includes(":")) return src;
  for (const fallback of fallbacks) {
    const match = fallback
      .trim()
      .match(/^url\(["']?([^"'()]+)\.(?:woff|ttf)["']?\)\s*format\(["']?(?:woff|truetype)["']?\)$/);
    if (match?.[1] !== stem) return src;
  }
  return first;
}

function stripMonacoCdnPlugin(): Plugin {
  return {
    name: "agentx-strip-monaco-cdn",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@monaco-editor/loader")) return null;
      return {
        code: code.replaceAll(
          /https:\/\/cdn\.jsdelivr\.net\/npm\/monaco-editor@[^"'\s)]+/g,
          "/__offline_monaco_disabled__",
        ),
        map: null,
      };
    },
  };
}

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replaceAll("\\", "/");
  if (normalized.includes("vite/preload-helper")) {
    return "vendor-react";
  }
  if (!normalized.includes("/node_modules/")) return undefined;

  if (
    /\/node_modules\/(react|react-dom|scheduler|zustand|@tanstack\/react-query)\//.test(normalized)
  ) {
    return "vendor-react";
  }
  if (/\/node_modules\/(@radix-ui|lucide-react|react-resizable-panels)\//.test(normalized)) {
    return "vendor-ui";
  }
  if (
    /\/node_modules\/(react-markdown|remark-gfm|remark-math|rehype-katex|rehype-raw|katex|micromark|mdast|hast|unist|unified|vfile)\//.test(
      normalized,
    )
  ) {
    return "chunk-markdown";
  }
  if (/\/node_modules\/(react-syntax-highlighter|refractor|prismjs)\//.test(normalized)) {
    return "chunk-prism";
  }
  if (/\/node_modules\/(monaco-editor|@monaco-editor)\//.test(normalized)) {
    return "chunk-monaco";
  }
  if (/\/node_modules\/@xterm\//.test(normalized)) {
    return "chunk-xterm";
  }
  if (/\/node_modules\/mermaid\//.test(normalized)) {
    return "chunk-mermaid";
  }
  return undefined;
}

export default defineConfig({
  root: resolve(__dirname, "web"),
  plugins: [stripMonacoCdnPlugin(), tailwindcss(), react()],
  css: {
    postcss: {
      plugins: [
        {
          postcssPlugin: "agentx-woff2",
          // Run before Vite resolves URLs, so discarded fonts never become build assets.
          Once(root) {
            root.walkAtRules("font-face", (face) => {
              face.walkDecls("src", (decl) => {
                decl.value = preferWoff2(decl.value);
              });
            });
          },
        },
      ],
    },
  },
  resolve: {
    dedupe: ["react", "react-dom", "@tanstack/react-query"],
  },
  server: {
    proxy: {
      "/api/ws": {
        target: apiTarget,
        ws: true,
        changeOrigin: true,
      },
      "/api": {
        target: apiTarget,
        changeOrigin: true,
      },
      "/healthz": {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: resolve(__dirname, "dist-web"),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
});
