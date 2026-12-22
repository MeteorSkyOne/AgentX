import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

describe("MarkdownRenderer & CodeBlock", () => {
  beforeEach(async () => {
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useSlotStore.getState().clear();
  });

  test("renders GFM tables, task lists, mentions, and KaTeX math delimiters", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const md = [
      "Hello @bot1!",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "Inline math $x^2 + y^2$ and LaTeX \\(a + b\\) and block:",
      "",
      "\\[",
      "E = mc^2",
      "\\]",
    ].join("\n");

    const { container } = rtl.render(
      <MarkdownRenderer text={md} mentionLabels={{ bot1: "Alice Bot" }} />,
    );

    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(2);
    const mention = container.querySelector('[data-mention="bot1"]');
    expect(mention?.textContent).toBe("@Alice Bot");
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  test("detects workspace file paths and emits workspace:openPath on click", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const { subscribeWebAction } = await import("../src/stores/webEventHub.ts");

    const opened: Array<{ workspaceId: string; path: string; line?: number; column?: number }> = [];
    const unsub = subscribeWebAction("workspace:openPath", (payload) => {
      opened.push(payload);
    });

    try {
      const { getByRole } = rtl.render(
        <MarkdownRenderer
          text="Check src/app.ts:12:4 and `README.md` for details."
          workspacePath="/repo/project"
          workspaceId="ws_1"
        />,
      );

      const btn = getByRole("button", { name: "Open src/app.ts:12:4" });
      rtl.fireEvent.click(btn);
      const readmeBtn = getByRole("button", { name: "Open README.md" });
      rtl.fireEvent.click(readmeBtn);

      expect(opened).toEqual([
        { workspaceId: "ws_1", path: "src/app.ts", line: 12, column: 4 },
        { workspaceId: "ws_1", path: "README.md", line: undefined, column: undefined },
      ]);
    } finally {
      unsub();
    }
  });

  test("prioritizes markdown.codeBlocks slots over default CodeBlock and falls back on error", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useSlotStore.getState().register("markdown.codeBlocks", {
      id: "mermaid",
      pluginId: "diagrams",
      label: "Mermaid",
      component: (props) => (
        <div data-testid="custom-mermaid-slot">
          {String(props.language)}:{String(props.source)}
        </div>
      ),
    });

    const { getByTestId } = rtl.render(
      <MarkdownRenderer
        text={"```mermaid\ngraph TD; A-->B;\n```"}
        token="tok"
        orgId="org_1"
        projectId="prj_1"
      />,
    );

    expect(getByTestId("custom-mermaid-slot").textContent).toContain("mermaid:graph TD; A-->B;");
  });

  test("lazy-loads Prism code block and supports copying code", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
      configurable: true,
    });

    const { getByTestId, getByRole } = rtl.render(
      <MarkdownRenderer text={"```ts\nconst answer = 42;\n```"} />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("code-block-shell")).toBeTruthy();
      expect(getByTestId("code-block").textContent).toContain("const answer = 42;");
    });

    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 2000) {
        fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout;
    try {
      rtl.fireEvent.click(getByRole("button", { name: "Copy code" }));
      await rtl.waitFor(() => {
        expect(copied).toEqual(["const answer = 42;"]);
      });
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test("covers language aliases, relative links, error boundary fallback, and displayMentionLabels", async () => {
    const { normalizeCodeLanguage } = await import("../src/components/chat/markdownPlugins.ts");
    const { displayMentionLabels, MarkdownRenderer } = await import(
      "../src/components/chat/MarkdownRenderer.tsx"
    );
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    expect(normalizeCodeLanguage("zsh")).toBe("bash");
    expect(normalizeCodeLanguage("dockerfile")).toBe("docker");
    expect(normalizeCodeLanguage("c++")).toBe("cpp");
    expect(normalizeCodeLanguage("c#")).toBe("csharp");
    expect(normalizeCodeLanguage("make")).toBe("makefile");
    expect(normalizeCodeLanguage("tf")).toBe("hcl");
    expect(normalizeCodeLanguage("plaintext")).toBe("text");
    expect(normalizeCodeLanguage("mmd")).toBe("mermaid");
    expect(displayMentionLabels("Hi @alice", { alice: "Alice" })).toBe("Hi @Alice");
    expect(displayMentionLabels("Hi @alice")).toBe("Hi @alice");

    useSlotStore.getState().register("markdown.codeBlocks", {
      id: "broken",
      pluginId: "p_broken",
      label: "Broken",
      component: () => {
        throw new Error("boom");
      },
    });

    const origErr = console.error;
    console.error = () => {};
    try {
      const { getByText, container } = rtl.render(
        <MarkdownRenderer
          text={[
            "[Open file](src/index.ts:3)",
            "[External](https://example.com)",
            "```broken",
            "fallback content",
            "```",
          ].join("\n\n")}
          workspacePath="/repo/project"
          workspaceId="ws_1"
        />,
      );
      expect(getByText("Open file")).toBeTruthy();
      expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull();
      expect(getByText("fallback content")).toBeTruthy();
    } finally {
      console.error = origErr;
    }

    // Exercise all supported Prism language loaders, aliases, and workspace path variants
    const { ensurePrismLanguage, loadPrismBundle, SUPPORTED_PRISM_LANGUAGES } = await import(
      "../src/components/chat/markdownPlugins.ts"
    );
    const { splitWorkspacePathTargets, parseWorkspacePathTarget } = await import(
      "../src/components/chat/workspacePaths.ts"
    );
    const { SyntaxHighlighter } = await loadPrismBundle();
    await Promise.all(
      SUPPORTED_PRISM_LANGUAGES.map((lang) => ensurePrismLanguage(SyntaxHighlighter, lang)),
    );
    expect(normalizeCodeLanguage("shell-session")).toBe("bash");
    expect(normalizeCodeLanguage("console")).toBe("bash");
    expect(normalizeCodeLanguage("terminal")).toBe("bash");

    expect(parseWorkspacePathTarget("/repo/project/src/app.ts:4", "/repo/project")).toEqual({
      label: "/repo/project/src/app.ts:4",
      path: "src/app.ts",
      lineNumber: 4,
      column: 1,
    });
    expect(parseWorkspacePathTarget("./src/app.ts", "/repo/project")?.path).toBe("src/app.ts");
    expect(parseWorkspacePathTarget("../secret.ts", "/repo/project")).toBeNull();
    expect(parseWorkspacePathTarget("https://example.com/a.ts", "/repo/project")).toBeNull();
    expect(
      splitWorkspacePathTargets("See /repo/project/README.md now.", "/repo/project").length,
    ).toBeGreaterThan(1);
  });

  test("sanitizes XSS vectors (script, iframe, object, embed, style, meta, form, on*, javascript:) while keeping GFM and KaTeX", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const malicious = [
      "<script>window.__xss=1</script>",
      '<iframe src="https://evil.example"></iframe>',
      '<object data="https://evil.example"></object>',
      '<embed src="https://evil.example">',
      "<style>body{display:none}</style>",
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<form action="https://evil.example"><input type="text"></form>',
      '<img src="https://example.com/a.png" onerror="alert(1)">',
      '<div onclick="alert(2)">Safe text</div>',
      '<a href="javascript:alert(3)">Raw JS</a>',
      "[MD JS](javascript:alert(4))",
      "[Safe link](https://example.com)",
      "",
      "Math $E=mc^2$ and `inline`",
    ].join("\n\n");

    const { container, getByText } = rtl.render(<MarkdownRenderer text={malicious} />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("object")).toBeNull();
    expect(container.querySelector("embed")).toBeNull();
    expect(container.querySelector("style")).toBeNull();
    expect(container.querySelector("meta")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();

    const div = getByText("Safe text");
    expect(div.getAttribute("onclick")).toBeNull();
    const img = container.querySelector("img");
    expect(img?.getAttribute("onerror")).toBeNull();

    const links = Array.from(container.querySelectorAll("a"));
    for (const a of links) {
      const href = a.getAttribute("href") ?? "";
      expect(href.toLowerCase()).not.toContain("javascript:");
    }
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  test("theme.css renders light-mode markdown bold in black rather than muted gray", async () => {
    const css = await Bun.file(new URL("../src/styles/theme.css", import.meta.url)).text();
    const proseBlock = css.match(/^\.prose\s*\{[\s\S]*?\}/m)?.[0] ?? "";
    expect(proseBlock).toContain("--tw-prose-bold: #000;");
    expect(proseBlock).not.toContain("--tw-prose-bold: var(--muted-foreground);");
  });
});
