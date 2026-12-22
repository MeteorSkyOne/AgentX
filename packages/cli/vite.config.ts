import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { monacoWorkerCache } from "./monacoWorkerCache.ts";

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
    transform: {
      filter: { id: /@monaco-editor\/loader/ },
      handler(code) {
        return {
          code: code.replaceAll(
            /https:\/\/cdn\.jsdelivr\.net\/npm\/monaco-editor@[^"'\s)]+/g,
            "/__offline_monaco_disabled__",
          ),
          map: null,
        };
      },
    },
  };
}

export default defineConfig({
  root: resolve(import.meta.dirname, "web"),
  plugins: [monacoWorkerCache(), stripMonacoCdnPlugin(), tailwindcss(), react()],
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
    outDir: resolve(import.meta.dirname, "dist-web"),
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Lazy features also use Vite’s preload helper. Keep it in the initial bundle.
              name: "vendor-react",
              priority: 1,
              test: /vite\/preload-helper|\/node_modules\/(react|react-dom|scheduler|zustand|@tanstack\/react-query)\//,
            },
            {
              name: "vendor-ui",
              test: /\/node_modules\/(@radix-ui|lucide-react|react-resizable-panels)\//,
            },
            {
              name: "chunk-markdown",
              test: /\/node_modules\/(react-markdown|remark-gfm|remark-math|rehype-katex|rehype-raw|katex|micromark|mdast|hast|unist|unified|vfile)\//,
            },
            {
              name: "chunk-prism",
              test: /\/node_modules\/(react-syntax-highlighter|refractor|prismjs)\//,
            },
            { name: "chunk-monaco", test: /\/node_modules\/(monaco-editor|@monaco-editor)\// },
            { name: "chunk-xterm", test: /\/node_modules\/@xterm\// },
            { name: "chunk-mermaid", test: /\/node_modules\/mermaid\// },
          ],
        },
      },
    },
  },
});
