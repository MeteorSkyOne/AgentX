import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "../../../packages/web-core/tests/setup-dom.ts";
import type { DiagramRecord } from "../src/schema.ts";

const { downloads } = installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@agentx/plugin-diagrams UI (TDD)", () => {
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let urlCounter = 1;

  async function expectSvgDownload(index: number) {
    const url = createdUrls[index];
    if (!url) throw new Error("Missing SVG download URL");
    // The preview has its own URL. Wait for this download's deferred cleanup before restoring URL.
    await rtl.waitFor(() => expect(revokedUrls).toContain(url));
    expect(downloads).toEqual(["diagram-mermaid.svg"]);
  }

  beforeEach(async () => {
    createdUrls = [];
    revokedUrls = [];
    URL.createObjectURL = () => {
      const next = `blob:test-diagram-${urlCounter++}`;
      createdUrls.push(next);
      return next;
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    const { clearDiagramCodeBlockCache, resetDiagramsWebState } = await import(
      "../src/web/index.ts"
    );
    const { resetMermaidClientForTests } = await import("../src/web/mermaidClient.ts");
    clearDiagramCodeBlockCache();
    resetDiagramsWebState();
    resetMermaidClientForTests();
    webCore.useLayoutStore.getState().setTheme("dark");
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    const { clearDiagramCodeBlockCache, resetDiagramsWebState } = await import(
      "../src/web/index.ts"
    );
    const { resetMermaidClientForTests } = await import("../src/web/mermaidClient.ts");
    clearDiagramCodeBlockCache();
    resetDiagramsWebState();
    resetMermaidClientForTests();
    webCore.useLayoutStore.getState().reset();
  });

  test("renders empty project guard when token or projectId is missing", async () => {
    const { DiagramsView } = await import("../src/web/DiagramsView.tsx");
    const { getByTestId } = rtl.render(<DiagramsView token={null} projectId={null} />);
    expect(getByTestId("diagrams-view").textContent).toContain(
      "Select a project to manage diagrams",
    );
  });

  test("DiagramsView supports CRUD, preview zoom, source toggle, SVG download, fullscreen modal, and 409 conflict reload", async () => {
    const { DiagramsView } = await import("../src/web/DiagramsView.tsx");
    const records: DiagramRecord[] = [
      {
        id: "dgm_1",
        orgId: "org_1",
        projectId: "prj_1",
        title: "Arch Flow",
        format: "mermaid" as const,
        source: "flowchart LR\n  A --> B",
        description: "Initial desc",
        version: 1,
        createdBy: "usr_1",
        updatedBy: "usr_1",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];
    let triggerConflictOnNextPatch = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/projects/prj_1/diagrams")) {
        return jsonResponse({
          projectId: "prj_1",
          diagrams: records,
          totalCount: records.length,
          offset: 0,
          hasMore: false,
        });
      }
      if (method === "POST" && url.includes("/projects/prj_1/diagrams")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          title: string;
          format: "mermaid" | "d2";
          source: string;
          description: string;
        };
        const created = {
          id: `dgm_${records.length + 1}`,
          orgId: "org_1",
          projectId: "prj_1",
          title: body.title,
          format: body.format,
          source: body.source,
          description: body.description,
          version: 1,
          createdBy: "usr_1",
          updatedBy: "usr_1",
          createdAt: 2000,
          updatedAt: 2000,
        };
        records.unshift(created);
        return jsonResponse({ diagram: created }, 201);
      }
      if (method === "GET" && url.includes("/diagrams/dgm_")) {
        const id = url.split("/").at(-1) ?? "";
        const found = records.find((r) => r.id === id);
        return found ? jsonResponse({ diagram: found }) : jsonResponse({ error: "not_found" }, 404);
      }
      if (method === "PATCH" && url.includes("/diagrams/dgm_")) {
        const id = url.split("/").at(-1) ?? "";
        const found = records.find((r) => r.id === id);
        if (!found) return jsonResponse({ error: "not_found" }, 404);
        if (triggerConflictOnNextPatch) {
          triggerConflictOnNextPatch = false;
          const serverLatest = { ...found, version: found.version + 1, description: "Remote edit" };
          records[records.indexOf(found)] = serverLatest;
          return jsonResponse(
            {
              error: "version_conflict",
              message: "Diagram was modified by another user",
              current: serverLatest,
            },
            409,
          );
        }
        const patch = JSON.parse(String(init?.body ?? "{}")) as {
          title?: string;
          description?: string;
          source?: string;
        };
        const updated = {
          ...found,
          title: patch.title ?? found.title,
          description: patch.description ?? found.description,
          source: patch.source ?? found.source,
          version: found.version + 1,
        };
        records[records.indexOf(found)] = updated;
        return jsonResponse({ diagram: updated });
      }
      if (method === "DELETE" && url.includes("/diagrams/dgm_")) {
        const id = url.split("/").at(-1) ?? "";
        const idx = records.findIndex((r) => r.id === id);
        if (idx >= 0) records.splice(idx, 1);
        return jsonResponse({ ok: true, id });
      }
      if (method === "POST" && url.endsWith("/render")) {
        return jsonResponse({
          format: "mermaid",
          svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60"/></svg>',
          cached: false,
        });
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole, getByTestId, queryByTestId } = rtl.render(
      <DiagramsView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("diagrams-count").textContent).toContain("1 diagram(s)");
      expect(getByTestId("diagram-editor-heading").textContent).toBe("Arch Flow");
    });

    // Wait for Blob preview image
    await rtl.waitFor(() => {
      const img = getByTestId("diagram-studio-image") as HTMLImageElement;
      expect(img.src.startsWith("blob:")).toBe(true);
    });

    // Zoom controls
    rtl.fireEvent.click(getByLabelText("Zoom in diagram"));
    expect(getByTestId("diagram-studio-zoom-label").textContent).toBe("125%");
    rtl.fireEvent.click(getByLabelText("Reset diagram zoom"));
    expect(getByTestId("diagram-studio-zoom-label").textContent).toBe("100%");

    // Source toggle
    rtl.fireEvent.click(getByLabelText("Toggle diagram source"));
    expect(getByTestId("diagram-studio-source").textContent).toContain("flowchart LR");
    rtl.fireEvent.click(getByLabelText("Toggle diagram source"));
    expect(queryByTestId("diagram-studio-source")).toBeNull();

    // SVG download creates a blob URL and cleans it up
    const beforeUrls = createdUrls.length;
    rtl.fireEvent.click(getByLabelText("Download SVG"));
    await expectSvgDownload(beforeUrls);

    // Fullscreen modal opens & has exact single Close button
    rtl.fireEvent.click(getByLabelText("Expand diagram preview"));
    expect(getByTestId("diagram-studio-modal")).toBeDefined();
    rtl.fireEvent.click(getByRole("button", { name: "Close" }));
    expect(queryByTestId("diagram-studio-modal")).toBeNull();

    // Create new diagram with explicit format & description
    rtl.fireEvent.change(getByLabelText("New diagram title"), { target: { value: "New Seq" } });
    rtl.fireEvent.change(getByLabelText("New diagram format"), { target: { value: "d2" } });
    rtl.fireEvent.change(getByLabelText("New diagram description"), {
      target: { value: "Seq desc" },
    });
    rtl.fireEvent.change(getByLabelText("New diagram source"), {
      target: { value: "A -> B: Hi" },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Create Diagram" }));

    await rtl.waitFor(() => {
      expect(getByTestId("diagrams-count").textContent).toContain("2 diagram(s)");
      expect(getByTestId("diagram-editor-heading").textContent).toBe("New Seq");
    });

    expect(records[0]).toMatchObject({
      title: "New Seq",
      format: "d2",
      description: "Seq desc",
      source: "A -> B: Hi",
    });

    // Conflict handling & Reload latest
    rtl.fireEvent.change(getByLabelText("Edit diagram description"), {
      target: { value: "Local conflict edit" },
    });
    triggerConflictOnNextPatch = true;
    rtl.fireEvent.click(getByTestId("diagram-save-btn"));

    await rtl.waitFor(() => {
      expect(getByTestId("diagram-conflict-banner").textContent).toContain("Version conflict");
    });
    expect(getByLabelText("Edit diagram description")).toHaveProperty(
      "value",
      "Local conflict edit",
    );
    rtl.fireEvent.click(getByRole("button", { name: "Reload latest" }));
    expect((getByLabelText("Edit diagram description") as HTMLInputElement).value).toBe(
      "Remote edit",
    );

    // Select another diagram from the list
    rtl.fireEvent.click(getByTestId("diagram-item-dgm_1"));
    expect(getByTestId("diagram-editor-heading").textContent).toBe("Arch Flow");

    // Delete diagram
    rtl.fireEvent.click(getByTestId("diagram-delete-btn"));
    await rtl.waitFor(() => {
      expect(getByTestId("diagrams-count").textContent).toContain("1 diagram(s)");
    });
  });

  test("DiagramCodeBlock uses lazy client mermaid fallback on server unavailability and syncs dark/light theme", async () => {
    const { DiagramCodeBlock } = await import("../src/web/DiagramCodeBlock.tsx");
    const { setMermaidLoaderForTests } = await import("../src/web/mermaidClient.ts");

    const initCalls: Array<{ theme?: string; securityLevel?: string }> = [];
    const renderCalls: Array<{ id: string; source: string }> = [];

    setMermaidLoaderForTests(async () => ({
      initialize: (cfg) => {
        initCalls.push({ theme: cfg.theme, securityLevel: cfg.securityLevel });
      },
      render: async (id, src) => {
        renderCalls.push({ id, source: src });
        return {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><text>${initCalls.at(-1)?.theme ?? "none"}</text></svg>`,
        };
      },
    }));

    globalThis.fetch = (async () =>
      jsonResponse(
        {
          error: "diagrams_renderer_unavailable",
          message: "Server renderer temporarily unavailable",
        },
        503,
      )) as unknown as typeof fetch;

    const { getByTestId } = rtl.render(
      <DiagramCodeBlock
        language="mermaid"
        source={"erDiagram\n  USER ||--o{ ORDER : places"}
        token="tok_1"
        projectId="prj_1"
      />,
    );

    await rtl.waitFor(() => {
      const img = getByTestId("chat-diagram-mermaid-image") as HTMLImageElement;
      expect(img.src.startsWith("blob:")).toBe(true);
    });
    expect(initCalls[0]).toEqual({ theme: "dark", securityLevel: "strict" });
    expect(renderCalls.length).toBe(1);

    // Toggle theme to light -> client fallback re-renders with default light theme
    webCore.useLayoutStore.getState().setTheme("light");
    await rtl.waitFor(() => {
      expect(initCalls.some((c) => c.theme === "default")).toBe(true);
    });
  });

  test("DiagramCodeBlock skips mermaid chunk on server success and surfaces HTTP 400 validation errors verbatim without client fallback", async () => {
    const { DiagramCodeBlock } = await import("../src/web/DiagramCodeBlock.tsx");
    const { setMermaidLoaderForTests } = await import("../src/web/mermaidClient.ts");

    let mermaidLoadedCount = 0;
    setMermaidLoaderForTests(async () => {
      mermaidLoadedCount += 1;
      return {
        initialize: () => {},
        render: async () => {
          throw new Error("Syntax error in text");
        },
      };
    });

    // 1) Server succeeds -> mermaid loader is NEVER invoked!
    globalThis.fetch = (async () =>
      jsonResponse({
        format: "mermaid",
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="20"></svg>',
        cached: false,
      })) as unknown as typeof fetch;

    const okView = rtl.render(
      <DiagramCodeBlock
        language="mermaid"
        source={"flowchart LR\n  A --> B"}
        token="tok_1"
        projectId="prj_1"
      />,
    );
    await rtl.waitFor(() => {
      expect(okView.getByTestId("chat-diagram-mermaid-image")).toBeDefined();
    });
    expect(mermaidLoadedCount).toBe(0);
    okView.unmount();

    // 2) Server HTTP 400 validation error (e.g. illegal XML control char) -> verbatim error, NO client fallback!
    globalThis.fetch = (async () =>
      jsonResponse(
        {
          error: "unsafe_svg_xml",
          message: "SVG contains illegal XML 1.0 control character (0x07)",
        },
        400,
      )) as unknown as typeof fetch;

    const err400View = rtl.render(
      <DiagramCodeBlock
        language="mermaid"
        source={'flowchart TD\n  A["bad\u0007ctrl"] --> B'}
        token="tok_1"
        projectId="prj_1"
      />,
    );
    await rtl.waitFor(() => {
      expect(err400View.getByTestId("chat-diagram-mermaid-error").textContent).toContain(
        "illegal XML",
      );
    });
    expect(mermaidLoadedCount).toBe(0);
    err400View.unmount();

    // 3) Network fetch error triggers client mermaid fallback and surfaces error if client also fails
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    const netErrView = rtl.render(
      <DiagramCodeBlock
        language="mermaid"
        source={"not a valid mermaid header %%%"}
        token="tok_1"
        projectId="prj_1"
      />,
    );
    await rtl.waitFor(() => {
      expect(netErrView.getByTestId("chat-diagram-mermaid-error").textContent).toContain(
        "Failed to fetch",
      );
    });
    expect(mermaidLoadedCount).toBe(1);
  });

  test("DiagramFullscreenModal supports wheel zoom, pointer pan, zoom buttons, and SVG download", async () => {
    const { DiagramPreview } = await import("../src/web/DiagramPreview.tsx");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>';
    const { getByLabelText, getByRole, getByTestId } = rtl.render(
      <DiagramPreview
        format="mermaid"
        source={"flowchart LR\n  A --> B"}
        svg={svg}
        loading={false}
        error={null}
        testIdPrefix="modal-test"
      />,
    );

    rtl.fireEvent.click(getByLabelText("Zoom out diagram"));
    expect(getByTestId("modal-test-zoom-label").textContent).toBe("80%");

    rtl.fireEvent.click(getByLabelText("Expand diagram preview"));
    const modal = getByTestId("modal-test-modal");
    expect(modal).toBeDefined();

    const modalImg = getByTestId("modal-test-modal-image");
    const panContainer = modalImg.parentElement?.parentElement as HTMLElement;
    const scale = () => Number(modalImg.style.transform.match(/scale\(([\d.]+)\)/)?.[1]);
    const initial = scale();
    rtl.fireEvent.wheel(panContainer, { deltaY: -120 });
    const wheelZoom = scale();
    expect(wheelZoom).toBeGreaterThan(initial);
    rtl.fireEvent.pointerDown(panContainer, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    rtl.fireEvent.pointerMove(panContainer, { pointerId: 1, clientX: 35, clientY: 25 });
    expect(modalImg.style.transform).toContain("translate(25px, 15px)");
    rtl.fireEvent.pointerUp(panContainer, { pointerId: 1 });
    rtl.fireEvent.pointerMove(panContainer, { pointerId: 1, clientX: 70, clientY: 60 });
    expect(modalImg.style.transform).toContain("translate(25px, 15px)");

    rtl.fireEvent.click(getByRole("button", { name: "Zoom In" }));
    expect(scale()).toBeGreaterThan(wheelZoom);
    rtl.fireEvent.click(getByRole("button", { name: "Zoom Out" }));
    expect(scale()).toBeCloseTo(wheelZoom, 2);
    rtl.fireEvent.click(getByRole("button", { name: "100%" }));
    expect(modalImg.style.transform).toContain("translate(0px, 0px) scale(1)");

    const beforeUrls = createdUrls.length;
    rtl.fireEvent.click(getByRole("button", { name: "SVG" }));
    await expectSvgDownload(beforeUrls);
    rtl.fireEvent.click(getByRole("button", { name: "Close" }));
    expect(modal.isConnected).toBe(false);
  });

  test("DiagramsView handles format filter, load more, D2 format switch, and studio client mermaid fallback", async () => {
    const { DiagramsView } = await import("../src/web/DiagramsView.tsx");
    const { setMermaidLoaderForTests } = await import("../src/web/mermaidClient.ts");
    const { registerDiagramsWebPlugin } = await import("../src/web/index.ts");

    // Verify plugin registration and disposer
    const slots: string[] = [];
    const disposer = registerDiagramsWebPlugin({
      registerSlot: (slotId, entry) => {
        slots.push(`${slotId}:${entry.id}`);
        return () => {};
      },
      onSessionReset: () => () => {},
    });
    expect(slots).toEqual([
      "nav.projectViews:diagrams",
      "markdown.codeBlocks:mermaid",
      "markdown.codeBlocks:mmd",
      "markdown.codeBlocks:d2",
    ]);
    disposer();

    setMermaidLoaderForTests(async () => ({
      initialize: () => {},
      render: async () => ({
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="45"></svg>',
      }),
    }));

    const records: DiagramRecord[] = [
      {
        id: "dgm_1",
        orgId: "org_1",
        projectId: "prj_1",
        title: "Alpha",
        format: "mermaid" as const,
        source: "erDiagram\n  A ||--o{ B : rel",
        description: "",
        version: 1,
        createdBy: "usr_1",
        updatedBy: "usr_1",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    let loadMoreCalls = 0;
    const filtered: string[] = [];
    const previews: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.includes("/projects/prj_1/diagrams")) {
        if (url.includes("format=mermaid")) {
          filtered.push(url);
          return jsonResponse({
            projectId: "prj_1",
            diagrams: records,
            totalCount: 1,
            offset: 0,
            hasMore: false,
          });
        }
        if (url.includes("limit=200")) {
          loadMoreCalls += 1;
          return jsonResponse({
            projectId: "prj_1",
            diagrams: [
              ...records,
              {
                ...records[0],
                id: "dgm_2",
                title: "Beta",
                format: "d2",
                source: "C -> D",
              },
            ],
            totalCount: 2,
            offset: 0,
            hasMore: false,
          });
        }
        return jsonResponse({
          projectId: "prj_1",
          diagrams: records,
          totalCount: 2,
          offset: 0,
          hasMore: true,
        });
      }
      if (method === "POST" && url.endsWith("/render")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { source?: string };
        previews.push(body);
        if (body.source?.includes("\u0007")) {
          return jsonResponse(
            {
              error: "unsafe_svg_xml",
              message: "SVG contains illegal XML 1.0 control character (0x07)",
            },
            400,
          );
        }
        return jsonResponse(
          { error: "diagrams_renderer_unavailable", message: "Unavailable" },
          503,
        );
      }
      return jsonResponse({ diagram: records[0] });
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole, getByTestId } = rtl.render(
      <DiagramsView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("diagrams-load-more")).toBeDefined();
      const img = getByTestId("diagram-studio-image") as HTMLImageElement;
      expect(img.src.startsWith("blob:")).toBe(true);
    });

    rtl.fireEvent.click(getByTestId("diagrams-load-more"));
    await rtl.waitFor(() => {
      expect(loadMoreCalls).toBe(1);
      expect(getByTestId("diagram-item-dgm_2")).toBeDefined();
    });

    rtl.fireEvent.change(getByLabelText("Filter diagram format"), { target: { value: "mermaid" } });
    await rtl.waitFor(() => {
      expect(filtered).toHaveLength(1);
      expect(rtl.within(document.body).queryByTestId("diagram-item-dgm_2")).toBeNull();
    });
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(filtered).toHaveLength(2));

    rtl.fireEvent.change(getByLabelText("Edit diagram format"), { target: { value: "d2" } });
    rtl.fireEvent.change(getByLabelText("Edit diagram source"), {
      target: { value: "A -> B" },
    });
    // Wait for the debounced D2 render before testing the manual retry.
    await rtl.waitFor(() =>
      expect(getByTestId("diagram-studio-error").textContent).toContain("Unavailable"),
    );
    expect(previews.at(-1)).toMatchObject({ format: "d2", source: "A -> B" });
    const attempts = previews.length;
    rtl.fireEvent.click(getByRole("button", { name: "Render Preview" }));
    await rtl.waitFor(() => {
      expect(previews).toHaveLength(attempts + 1);
      expect(previews.at(-1)).toMatchObject({ format: "d2", source: "A -> B" });
    });

    // Regression: HTTP 400 validation error in studio must surface verbatim without client mermaid fallback
    let clientFallbackInvoked = false;
    setMermaidLoaderForTests(async () => {
      clientFallbackInvoked = true;
      return {
        initialize: () => {},
        render: async () => ({ svg: "<svg></svg>" }),
      };
    });
    rtl.fireEvent.change(getByLabelText("Edit diagram format"), { target: { value: "mermaid" } });
    rtl.fireEvent.change(getByLabelText("Edit diagram source"), {
      target: { value: 'flowchart TD\n  A["bad\u0007ctrl"] --> B' },
    });
    await rtl.waitFor(() => {
      expect(getByTestId("diagram-studio-error").textContent).toContain("illegal XML");
    });
    expect(previews.at(-1)).toMatchObject({ format: "mermaid" });
    expect(clientFallbackInvoked).toBe(false);
  });

  test("covers save success, filter membership change, cross-mount events, pagination reconcile, and error paths", async () => {
    const { DiagramsView } = await import("../src/web/DiagramsView.tsx");
    const records: DiagramRecord[] = [
      {
        id: "dgm_1",
        orgId: "org_1",
        projectId: "prj_1",
        title: "First",
        format: "mermaid" as const,
        source: "flowchart LR\n  A --> B",
        description: "",
        version: 1,
        createdBy: "usr_1",
        updatedBy: "usr_1",
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: "dgm_2",
        orgId: "org_1",
        projectId: "prj_1",
        title: "Second",
        format: "mermaid" as const,
        source: "flowchart LR\n  C --> D",
        description: "",
        version: 1,
        createdBy: "usr_1",
        updatedBy: "usr_1",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    let failList = false;
    let failCreate = false;
    let failPatch409 = false;
    let failDelete = false;
    let failGetSingle404 = false;
    const singleLoads: string[] = [];
    let listHasMore = false;
    let pageLimit = 1;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/projects/prj_1/diagrams")) {
        if (failList) return jsonResponse({ error: "db_error", message: "List failed" }, 500);
        const isD2 = url.includes("format=d2");
        const isMmd = url.includes("format=mermaid");
        const pool = isD2
          ? records.filter((r) => r.format === "d2")
          : isMmd
            ? records.filter((r) => r.format === "mermaid")
            : records;
        const list = pool.slice(0, pageLimit);
        return jsonResponse({
          projectId: "prj_1",
          diagrams: list,
          totalCount: pool.length,
          offset: 0,
          hasMore: listHasMore,
        });
      }
      if (method === "POST" && url.includes("/projects/prj_1/diagrams")) {
        if (failCreate) return jsonResponse({ error: "bad", message: "Create rejected" }, 400);
        return jsonResponse({ diagram: records[0] }, 201);
      }
      if (method === "GET" && url.includes("/diagrams/dgm_")) {
        singleLoads.push(url);
        if (failGetSingle404) return jsonResponse({ error: "not_found", message: "Gone" }, 404);
        const id = url.split("/").at(-1) ?? "";
        const found = records.find((r) => r.id === id);
        return found ? jsonResponse({ diagram: found }) : jsonResponse({ error: "not_found" }, 404);
      }
      if (method === "PATCH" && url.includes("/diagrams/dgm_")) {
        const id = url.split("/").at(-1) ?? "";
        const found = records.find((r) => r.id === id);
        if (!found) return jsonResponse({ error: "not_found" }, 404);
        if (failPatch409) {
          failPatch409 = false;
          const latest = { ...found, version: found.version + 1, format: "mermaid" as const };
          records[records.indexOf(found)] = latest;
          return jsonResponse(
            { error: "version_conflict", message: "Conflict", current: latest },
            409,
          );
        }
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<(typeof records)[0]>;
        const updated = {
          ...found,
          ...patch,
          version: found.version + 1,
        };
        records[records.indexOf(found)] = updated;
        return jsonResponse({ diagram: updated });
      }
      if (method === "DELETE" && url.includes("/diagrams/dgm_")) {
        if (failDelete) return jsonResponse({ error: "err", message: "Delete denied" }, 500);
        const id = url.split("/").at(-1) ?? "";
        const idx = records.findIndex((r) => r.id === id);
        if (idx >= 0) records.splice(idx, 1);
        return jsonResponse({ ok: true, id });
      }
      if (method === "POST" && url.endsWith("/render")) {
        return jsonResponse({
          format: "mermaid",
          svg: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="20"></svg>',
          cached: false,
        });
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    // 1) Initial load error
    failList = true;
    const errMount = rtl.render(<DiagramsView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(errMount.getByTestId("diagrams-error-banner").textContent).toContain("List failed");
    });
    errMount.unmount();
    failList = false;

    // 2) Two simultaneous mounts for cross-mount settlement + save success + filter membership change
    const viewA = rtl.render(<DiagramsView token="tok_1" projectId="prj_1" />);
    const viewB = rtl.render(<DiagramsView token="tok_1" projectId="prj_1" />);
    const aScope = rtl.within(viewA.container);
    const bScope = rtl.within(viewB.container);

    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagram-editor-heading").textContent).toBe("First");
    });

    // Save on A (cross-mount save_succeeded updates B)
    rtl.fireEvent.change(aScope.getByLabelText("Edit diagram title"), {
      target: { value: "First Saved" },
    });
    rtl.fireEvent.click(aScope.getByTestId("diagram-save-btn"));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagrams-status-banner").textContent).toContain("First Saved");
    });

    await rtl.waitFor(() =>
      expect(bScope.getByTestId("diagram-editor-heading").textContent).toBe("First Saved"),
    );

    // Change filter to mermaid & save format change to d2 -> membershipChanged branch
    rtl.fireEvent.change(aScope.getByLabelText("Filter diagram format"), {
      target: { value: "mermaid" },
    });
    rtl.fireEvent.change(aScope.getByLabelText("Edit diagram format"), { target: { value: "d2" } });
    rtl.fireEvent.click(aScope.getByTestId("diagram-save-btn"));
    await rtl.waitFor(() => {
      expect(records[0]?.format).toBe("d2");
      expect(aScope.queryByTestId("diagram-item-dgm_1")).toBeNull();
    });

    // Reset filter to All, trigger 409 conflict (cross-mount save_failed)
    rtl.fireEvent.change(aScope.getByLabelText("Filter diagram format"), { target: { value: "" } });
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagram-editor-heading").textContent).toBe("First Saved");
    });
    failPatch409 = true;
    rtl.fireEvent.change(aScope.getByLabelText("Edit diagram description"), {
      target: { value: "Conflict" },
    });
    rtl.fireEvent.click(aScope.getByTestId("diagram-save-btn"));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagram-conflict-banner")).toBeDefined();
      expect(aScope.getByLabelText("Edit diagram description")).toHaveProperty("value", "Conflict");
    });
    rtl.fireEvent.click(aScope.getByRole("button", { name: "Reload latest" }));
    await rtl.waitFor(() => {
      expect(aScope.queryByTestId("diagram-conflict-banner") === null).toBe(true);
    });

    // Trigger create failure & delete failure
    failCreate = true;
    rtl.fireEvent.change(aScope.getByLabelText("New diagram title"), {
      target: { value: "Will Fail" },
    });
    rtl.fireEvent.click(aScope.getByRole("button", { name: "Create Diagram" }));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagrams-error-banner").textContent).toContain("Create rejected");
    });
    failCreate = false;

    failDelete = true;
    rtl.fireEvent.click(aScope.getByTestId("diagram-delete-btn"));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagrams-error-banner").textContent).toContain("Delete denied");
    });
    failDelete = false;

    // Trigger pagination reconcile (select Second on pageLimit=2, then drop to pageLimit=1 + pageHasMore=true -> getDiagram 200 then 404)
    pageLimit = 2;
    listHasMore = true;
    rtl.fireEvent.click(aScope.getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagram-item-dgm_2")).toBeDefined();
    });
    rtl.fireEvent.click(aScope.getByTestId("diagram-item-dgm_2"));
    pageLimit = 1;
    const previousLoads = singleLoads.length;
    rtl.fireEvent.click(aScope.getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => {
      expect(singleLoads[previousLoads]).toEndWith("/diagrams/dgm_2");
      expect(aScope.queryByTestId("diagram-item-dgm_2")).toBeNull();
      expect(aScope.getByTestId("diagram-editor-heading").textContent).toBe("Second");
    });
    failGetSingle404 = true;
    rtl.fireEvent.click(aScope.getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagram-editor-heading").textContent).toBe("First Saved");
    });

    // Delete triggers cross-mount deleted event
    rtl.fireEvent.click(aScope.getByTestId("diagram-delete-btn"));
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagrams-status-banner").textContent).toContain("Diagram deleted");
    });

    // Filter error
    failList = true;
    rtl.fireEvent.change(aScope.getByLabelText("Filter diagram format"), {
      target: { value: "d2" },
    });
    await rtl.waitFor(() => {
      expect(aScope.getByTestId("diagrams-error-banner").textContent).toContain("List failed");
    });

    viewB.unmount();
    viewA.unmount();
  });

  test("covers DiagramCodeBlock edge cases, DiagramPreview image decode errors, and session reset callback", async () => {
    const { DiagramCodeBlock } = await import("../src/web/DiagramCodeBlock.tsx");
    const { DiagramPreview } = await import("../src/web/DiagramPreview.tsx");
    const { registerDiagramsWebPlugin } = await import("../src/web/index.ts");
    const { setMermaidLoaderForTests } = await import("../src/web/mermaidClient.ts");

    let resetCb: (() => void) | undefined;
    const dispose = registerDiagramsWebPlugin({
      registerSlot: () => () => {},
      onSessionReset: (cb) => {
        resetCb = cb;
        return () => {};
      },
    });
    resetCb?.();
    dispose();

    setMermaidLoaderForTests(async () => ({
      initialize: () => {},
      render: async () => ({
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>',
      }),
    }));

    // Empty source
    const emptyBlock = rtl.render(<DiagramCodeBlock language="mermaid" source="   " token="tok" />);
    expect(emptyBlock.getByTestId("chat-diagram-mermaid-error").textContent).toContain(
      "Diagram source is required",
    );
    emptyBlock.unmount();

    // Unauthenticated D2 requires sign-in
    const unauthD2 = rtl.render(<DiagramCodeBlock language="d2" source="A -> B" token={null} />);
    expect(unauthD2.getByTestId("chat-diagram-d2-error").textContent).toContain(
      "Sign in to render diagrams",
    );
    unauthD2.unmount();

    // Unauthenticated Mermaid uses client fallback & caches on re-render
    const unauthMmd = rtl.render(
      <DiagramCodeBlock language="mermaid" source={"flowchart LR\n  X --> Y"} token={null} />,
    );
    await rtl.waitFor(() => {
      expect(unauthMmd.getByTestId("chat-diagram-mermaid-image")).toBeDefined();
    });
    unauthMmd.unmount();

    // Re-render hits client cache
    const cachedMmd = rtl.render(
      <DiagramCodeBlock language="mermaid" source={"flowchart LR\n  X --> Y"} token={null} />,
    );
    await rtl.waitFor(() => {
      expect(cachedMmd.getByTestId("chat-diagram-mermaid-image")).toBeDefined();
    });
    cachedMmd.unmount();

    // DiagramPreview image error & zero naturalWidth handling
    const preview = rtl.render(
      <DiagramPreview
        format="d2"
        source="A -> B"
        svg='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>'
        loading={false}
        error={null}
        testIdPrefix="err-prev"
      />,
    );
    const img = preview.getByTestId("err-prev-image");
    rtl.fireEvent.error(img);
    expect(preview.getByTestId("err-prev-error").textContent).toContain(
      "Failed to decode rendered SVG image",
    );
    preview.unmount();

    const preview2 = rtl.render(
      <DiagramPreview
        format="d2"
        source="A -> C"
        svg='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>'
        loading={false}
        error={null}
        testIdPrefix="zero-prev"
      />,
    );
    rtl.fireEvent.click(preview2.getByLabelText("Expand diagram preview"));
    const modalImg = preview2.getByTestId("zero-prev-modal-image");
    Object.defineProperty(modalImg, "naturalWidth", { value: 0, configurable: true });
    rtl.fireEvent.load(modalImg);
    expect(preview2.getByTestId("zero-prev-error")).toBeDefined();
    preview2.unmount();

    const preview3 = rtl.render(
      <DiagramPreview
        format="d2"
        source="A -> D"
        svg='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>'
        loading={false}
        error={null}
        testIdPrefix="esc-prev"
      />,
    );
    rtl.fireEvent.click(preview3.getByLabelText("Expand diagram preview"));
    const escModal = preview3.getByTestId("esc-prev-modal");
    rtl.fireEvent.keyDown(escModal, { key: "Escape" });
    expect(preview3.queryByTestId("esc-prev-modal") === null).toBe(true);
    preview3.unmount();

    // Empty list state & real mermaid loader invocation (throws parse error in happy-dom or succeeds)
    const { DiagramListPanel } = await import("../src/web/DiagramListPanel.tsx");
    const emptyList = rtl.render(
      <DiagramListPanel diagrams={[]} selectedId={null} onSelect={() => {}} />,
    );
    expect(emptyList.container.textContent).toContain("No diagrams yet.");
    emptyList.unmount();

    const { renderMermaidClient } = await import("../src/web/mermaidClient.ts");
    setMermaidLoaderForTests(async () => ({
      initialize: () => {},
      render: async () => ({ svg: "   " }),
    }));
    await expect(renderMermaidClient("flowchart LR\n  A --> B", "dark")).rejects.toThrow(
      "Mermaid returned empty SVG output",
    );
  });
});
