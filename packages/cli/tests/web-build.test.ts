import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import config, { preferWoff2 } from "../vite.config.ts";

test("only matching local font fallbacks with a primary WOFF2 are redundant", () => {
  const primary = "url('./fonts/KaTeX_Main-Regular.woff2') format('woff2')";
  const woff = "url('./fonts/KaTeX_Main-Regular.woff') format('woff')";
  const ttf = "url('./fonts/KaTeX_Main-Regular.ttf') format('truetype')";
  expect(preferWoff2([primary, woff, ttf].join(", "))).toBe(primary);
  for (const src of [
    woff,
    ttf,
    `${primary}, local("Math")`,
    `${primary}, ${woff.replace("Main", "Other")}`,
    `${primary}, ${ttf}, url(other.ttf)`,
    "url(codicon.ttf) format('truetype')",
    "url(other.woff2) format('woff2'),url(other.woff) format('woff')",
    "url(https://cdn.test/nunito-a.woff2) format('woff2'),url(https://cdn.test/nunito-a.woff) format('woff')",
  ]) {
    expect(preferWoff2(src)).toBe(src);
  }
});

test("Vite keeps offline chunks and emits only the needed font files", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentx-web-build-"));
  try {
    const modules = {
      react: "vendor-react",
      "lucide-react": "vendor-ui",
      katex: "chunk-markdown",
      prismjs: "chunk-prism",
      "@monaco-editor/loader": "chunk-monaco",
      "@xterm/xterm": "chunk-xterm",
      mermaid: "chunk-mermaid",
      other: "index",
    };
    for (const name of Object.keys(modules)) {
      const dir = join(root, "node_modules", name);
      mkdirSync(dir, { recursive: true });
      const value =
        name === "@monaco-editor/loader"
          ? "https://cdn.jsdelivr.net/npm/monaco-editor@1/min/vs"
          : name;
      // Both the entry and Mermaid lazy-load code through Vite's preload helper.
      const lazy = name === "mermaid" ? 'globalThis.layout = () => import("./layout.js");' : "";
      if (lazy) writeFileSync(join(dir, "layout.js"), 'console.log("layout");');
      writeFileSync(join(dir, "index.js"), `console.log("${value}");${lazy}`);
    }
    writeFileSync(join(root, "index.html"), '<script type="module" src="/main.js"></script>');
    writeFileSync(
      join(root, "main.js"),
      [
        'import "./fonts.css";',
        ...Object.keys(modules).map((name) =>
          name === "mermaid"
            ? 'globalThis.diagram = () => import("./node_modules/mermaid/index.js");'
            : `import "./node_modules/${name}/index.js";`,
        ),
      ].join("\n"),
    );
    writeFileSync(
      join(root, "fonts.css"),
      `
      @font-face { font-family: Nunito; src: url(./nunito-400.woff2) format('woff2'), url(./nunito-400.woff) format('woff'); }
      @font-face { font-family: codicon; src: url(./codicon.ttf) format('truetype'); }
    `,
    );
    for (const file of ["nunito-400.woff2", "nunito-400.woff", "codicon.ttf"]) {
      writeFileSync(join(root, file), file);
    }
    const result = await build({
      ...config,
      configFile: false,
      root,
      logLevel: "silent",
      build: { ...config.build, write: false, assetsInlineLimit: 0 },
    });
    if (!("output" in result)) throw new Error("Expected a single web bundle");
    const files = result.output.map((item) => item.fileName);
    for (const chunk of Object.values(modules)) {
      expect(files.some((f) => f.startsWith(`assets/${chunk}-`) && f.endsWith(".js"))).toBe(true);
    }
    const html = result.output.find((item) => item.fileName === "index.html");
    if (html?.type !== "asset") throw new Error("Missing HTML entry");
    expect(String(html.source)).not.toContain("chunk-mermaid");
    expect(files.filter((f) => f.endsWith(".woff2"))).toHaveLength(1);
    expect(files.some((f) => f.endsWith(".woff"))).toBe(false);
    expect(files.some((f) => f.endsWith(".ttf"))).toBe(true);
    const js = result.output.map((item) => (item.type === "chunk" ? item.code : "")).join("");
    expect(js).toContain("/__offline_monaco_disabled__");
    expect(js).not.toContain("cdn.jsdelivr.net");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
