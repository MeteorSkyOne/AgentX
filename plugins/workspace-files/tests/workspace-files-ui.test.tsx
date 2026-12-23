import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  installDomTestEnvironment,
  stubFetch,
} from "../../../packages/web-core/tests/setup-dom.ts";
import type { MonacoDiffEditorProps, MonacoEditorProps } from "../src/web/monacoContext.tsx";

installDomTestEnvironment();

let ReactMod: typeof import("react");
let rtl: typeof import("@testing-library/react/pure");
let userEventMod: typeof import("@testing-library/user-event");
let webCore: typeof import("@agentx/web-core");

const testSpies = {
  editorDisposed: 0,
  diffDisposed: 0,
  revealedPos: null as { lineNumber: number; column: number } | null,
  lastDiffOriginal: "",
  lastDiffModified: "",
  goToDiffCalls: [] as string[],
  diffLifecycleEvents: [] as string[],
  lastKeepCurrentModels: {
    original: undefined as boolean | undefined,
    modified: undefined as boolean | undefined,
  },
  editorOptionsRefs: [] as Array<MonacoEditorProps["options"]>,
  diffOptionsRefs: [] as Array<MonacoDiffEditorProps["options"]>,
  lastSaveCommand: null as (() => void) | null,
  disposedModelUris: [] as string[],
};

// Workspace downloads use detached anchors, so document click handlers cannot see them.
function captureFileDownloads() {
  const clicks: { name: string; url: string }[] = [];
  const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicks.push({ name: this.download, url: this.href });
  });
  return { clicks, restore: () => click.mockRestore() };
}

function runSaveCommand() {
  if (!testSpies.lastSaveCommand) throw new Error("Editor did not register its save command");
  testSpies.lastSaveCommand();
}

const fakeModelRegistry = new Map<
  string,
  { uri: { toString: () => string }; isDisposed: () => boolean; dispose: () => void }
>();

function ensureFakeModel(uriStr: string) {
  let existing = fakeModelRegistry.get(uriStr);
  if (!existing || existing.isDisposed()) {
    let disposed = false;
    existing = {
      uri: { toString: () => uriStr },
      isDisposed: () => disposed,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        testSpies.disposedModelUris.push(uriStr);
      },
    };
    fakeModelRegistry.set(uriStr, existing);
  }
  return existing;
}

function FakeMonacoEditor(props: MonacoEditorProps) {
  testSpies.editorOptionsRefs.push(props.options);
  if (props.path) ensureFakeModel(props.path);
  const onMountRef = ReactMod.useRef(props.onMount);
  onMountRef.current = props.onMount;

  ReactMod.useEffect(() => {
    const disposeCallbacks: Array<() => void> = [];
    const instance = {
      getModel: () => ({
        getLineCount: () => 50,
        getLineMaxColumn: () => 80,
      }),
      setPosition: (pos: { lineNumber: number; column: number }) => {
        testSpies.revealedPos = pos;
      },
      revealPositionInCenter: () => {},
      focus: () => {},
      addCommand: (_key: number, cb: () => void) => {
        testSpies.lastSaveCommand = cb;
        return 0;
      },
      onDidDispose: (cb: () => void) => {
        disposeCallbacks.push(cb);
        return { dispose: () => {} };
      },
    };
    const monacoStub = {
      KeyMod: { CtrlCmd: 2048 },
      KeyCode: { KeyS: 49 },
      Uri: {
        parse: (u: string) => ({ toString: () => u }),
      },
      editor: {
        getModel: (uri: { toString: () => string }) =>
          fakeModelRegistry.get(uri.toString()) ?? null,
        getModels: () => Array.from(fakeModelRegistry.values()),
      },
    };
    onMountRef.current?.(instance, monacoStub);
    return () => {
      testSpies.editorDisposed += 1;
      for (const cb of disposeCallbacks) cb();
    };
  }, []);

  return (
    <textarea
      data-testid="mock-monaco-editor"
      data-language={props.language ?? ""}
      value={props.value ?? ""}
      onChange={(e) => props.onChange?.(e.target.value)}
    />
  );
}

function FakeMonacoDiffEditor(props: MonacoDiffEditorProps) {
  testSpies.diffOptionsRefs.push(props.options);
  testSpies.lastDiffOriginal = props.original ?? "";
  testSpies.lastDiffModified = props.modified ?? "";
  testSpies.lastKeepCurrentModels = {
    original: props.keepCurrentOriginalModel,
    modified: props.keepCurrentModifiedModel,
  };
  const onMountRef = ReactMod.useRef(props.onMount);
  onMountRef.current = props.onMount;

  ReactMod.useEffect(() => {
    const disposeCallbacks: Array<() => void> = [];
    let originalDisposed = false;
    let modifiedDisposed = false;
    const models = {
      original: {
        isDisposed: () => originalDisposed,
        dispose: () => {
          originalDisposed = true;
          testSpies.diffLifecycleEvents.push("model:original:dispose");
        },
      },
      modified: {
        isDisposed: () => modifiedDisposed,
        dispose: () => {
          modifiedDisposed = true;
          testSpies.diffLifecycleEvents.push("model:modified:dispose");
        },
      },
    };
    const instance = {
      getLineChanges: () => [{ originalStartLineNumber: 1 }],
      getModel: () => models,
      onDidUpdateDiff: () => ({ dispose: () => {} }),
      onDidDispose: (cb: () => void) => {
        disposeCallbacks.push(cb);
        return { dispose: () => {} };
      },
      goToDiff: (dir: string) => {
        testSpies.goToDiffCalls.push(dir);
      },
    };
    onMountRef.current?.(instance, {});
    return () => {
      testSpies.diffDisposed += 1;
      testSpies.diffLifecycleEvents.push("diffEditor:dispose");
      for (const cb of disposeCallbacks) cb();
    };
  }, []);

  return (
    <div data-testid="mock-monaco-diff">
      <span>{props.original}</span>
      <span>{props.modified}</span>
    </div>
  );
}

function MenuHarness(props: {
  FileTreeContextMenu: typeof import("../src/web/FileTreeContextMenu.tsx").FileTreeContextMenu;
  EntryActionDialog: typeof import("../src/web/FileTreeContextMenu.tsx").EntryActionDialog;
  onAction: (label: string) => void;
  shouldFailCreate: () => boolean;
}) {
  const { FileTreeContextMenu, EntryActionDialog, onAction, shouldFailCreate } = props;
  const [action, setAction] =
    ReactMod.useState<import("../src/web/FileTreeContextMenu.tsx").EntryActionDialogState>(null);
  return (
    <div>
      <FileTreeContextMenu
        entry={{ name: "file.ts", path: "src/file.ts", type: "file", size: 10, modifiedAt: 1 }}
        onStartAction={(a) => {
          onAction(a.kind);
          setAction(a);
        }}
        onDownload={(e) => onAction(`download:${e.path}`)}
      >
        <button type="button">TargetRow</button>
      </FileTreeContextMenu>
      <EntryActionDialog
        action={action}
        onClose={() => setAction(null)}
        onCreateEntry={async (p, t) => {
          if (shouldFailCreate()) throw new Error("Boom create");
          onAction(`create:${t}:${p}`);
        }}
        onMoveEntry={async (f, t) => {
          onAction(`move:${f}:${t}`);
        }}
        onDeleteEntry={async (p) => {
          onAction(`delete:${p}`);
        }}
      />
    </div>
  );
}

beforeAll(async () => {
  ReactMod = await import("react");
  rtl = await import("@testing-library/react/pure");
  userEventMod = await import("@testing-library/user-event");
  webCore = await import("@agentx/web-core");
}, 60_000);

function FakeDirectWsEditor({
  value,
  onChange,
}: {
  value?: string;
  onChange?: (val: string) => void;
}) {
  return (
    <textarea
      data-testid="fake-monaco-ws-agent"
      value={value ?? ""}
      onChange={(e) => onChange?.(e.target.value)}
    />
  );
}

function FakeDirectWsDiff() {
  return <div data-testid="fake-monaco-diff" />;
}

function FakeRaceEditor(props: MonacoEditorProps) {
  return (
    <div data-testid="race-editor" data-path={props.path}>
      {props.value}
    </div>
  );
}

describe("@agentx/plugin-workspace-files UI (TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    webCore.useAuthStore.getState().clearSession();
    webCore.useSlotStore.getState().clear();
    webCore.useLayoutStore.getState().reset();
    testSpies.editorDisposed = 0;
    testSpies.diffDisposed = 0;
    testSpies.revealedPos = null;
    testSpies.lastDiffOriginal = "";
    testSpies.lastDiffModified = "";
    testSpies.goToDiffCalls = [];
  });

  test("renders tree, opens tabs, edits & saves via Monaco double, switches search/git diff, handles workspace:openPath, overlays, and disposes on unmount", async () => {
    const monacoCtx = await import("../src/web/monacoContext.tsx");
    const wsMod = await import("../src/web/index.ts");

    const filesMap = new Map<string, string>([
      ["src/app.ts", "export const v = 1;\n"],
      ["README.md", "# Readme\n"],
      ["bin.dat", ""],
    ]);
    const savedCalls: Array<{ path: string; content: string }> = [];
    const createdCalls: Array<{ path: string; type: string }> = [];
    const searchQueries: string[] = [];
    let treeRequests = 0;
    let holdDiff: Promise<void> | undefined;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url = new URL(urlStr, "http://localhost");
      const p = url.pathname;

      if (p.endsWith("/projects/prj_1/workspace")) {
        return Response.json({
          workspace: { id: "ws_1", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      if (p.endsWith("/workspaces/ws_1/tree")) {
        treeRequests += 1;
        return Response.json({
          workspaceId: "ws_1",
          path: "",
          truncated: false,
          entries: [
            { name: "README.md", path: "README.md", type: "file", size: 9, modifiedAt: 1 },
            { name: "bin.dat", path: "bin.dat", type: "file", size: 4, modifiedAt: 1 },
            {
              name: "src",
              path: "src",
              type: "directory",
              size: 0,
              modifiedAt: 1,
              hasChildren: true,
            },
            { name: "src/app.ts", path: "src/app.ts", type: "file", size: 20, modifiedAt: 1 },
          ],
        });
      }
      if (p.endsWith("/workspaces/ws_1/files") && method === "GET") {
        const filePath = url.searchParams.get("path") ?? "";
        const isBin = filePath === "bin.dat";
        const content = filesMap.get(filePath) ?? "";
        return Response.json({
          workspaceId: "ws_1",
          path: filePath,
          name: filePath.split("/").pop() ?? filePath,
          size: isBin ? 4 : content.length,
          modifiedAt: 1,
          contentType: isBin ? "application/octet-stream" : "text/plain",
          isBinary: isBin,
          editable: !isBin,
          encoding: isBin ? "binary" : "utf-8",
          hasBom: false,
          lineEnding: "lf",
          content,
        });
      }
      if (p.endsWith("/workspaces/ws_1/files") && method === "PUT") {
        const rawBody = init?.body ?? (input instanceof Request ? await input.text() : "");
        const body = JSON.parse(String(rawBody)) as { path: string; content: string };
        filesMap.set(body.path, body.content);
        savedCalls.push(body);
        return Response.json({
          workspaceId: "ws_1",
          path: body.path,
          name: body.path.split("/").pop() ?? body.path,
          size: body.content.length,
          modifiedAt: 2,
          contentType: "text/plain",
          isBinary: false,
          editable: true,
          encoding: "utf-8",
          hasBom: false,
          lineEnding: "lf",
          content: body.content,
        });
      }
      if (p.endsWith("/workspaces/ws_1/entries") && method === "POST") {
        const rawBody = init?.body ?? (input instanceof Request ? await input.text() : "");
        const body = JSON.parse(String(rawBody)) as { path: string; type: string };
        createdCalls.push(body);
        return Response.json(
          { name: body.path, path: body.path, type: body.type, size: 0, modifiedAt: 1 },
          { status: 201 },
        );
      }
      if (p.endsWith("/workspaces/ws_1/search")) {
        searchQueries.push(url.searchParams.toString());
        return Response.json({
          workspaceId: "ws_1",
          query: url.searchParams.get("q") ?? "",
          mode: "content",
          truncated: false,
          results: [
            {
              path: "src/app.ts",
              name: "app.ts",
              line: 1,
              column: 8,
              preview: "export const v = 1;",
            },
          ],
        });
      }
      if (p.endsWith("/workspaces/ws_1/git/status")) {
        return Response.json({
          workspaceId: "ws_1",
          isGitRepo: true,
          branch: "main",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [{ path: "src/app.ts", status: "M" }],
          untracked: [],
          branches: ["main", "feat/ui"],
        });
      }
      if (p.endsWith("/workspaces/ws_1/git/history")) {
        return Response.json({
          workspaceId: "ws_1",
          isGitRepo: true,
          offset: 0,
          hasMore: false,
          commits: [
            {
              hash: "abc1234",
              shortHash: "abc1234",
              author: "Alice",
              date: "2026-01-01",
              subject: "init",
            },
          ],
        });
      }
      if (p.endsWith("/workspaces/ws_1/git/diff")) {
        if (holdDiff) await holdDiff;
        return Response.json({
          workspaceId: "ws_1",
          isGitRepo: true,
          path: "src/app.ts",
          status: "modified",
          scope: "working_tree",
          staged: false,
          commit: "",
          original: "export const v = 1;\n",
          modified: "export const v = 2;\n",
          diff: "+export const v = 2;\n",
          isBinary: false,
          truncated: false,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // 1. Register slots
    const disposePlugin = wsMod.registerWorkspaceFilesWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .some((s) => s.id === "workspace-files"),
    ).toBe(true);
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("shell.overlays")
        .some((s) => s.id === "workspace-files"),
    ).toBe(true);
    expect(
      webCore.useSlotStore.getState().getSlot("conversation.headerActions").length,
    ).toBeGreaterThan(0);
    expect(webCore.useSlotStore.getState().getSlot("shell.commandPalette").length).toBeGreaterThan(
      0,
    );

    // 2. Header action toggles overlay
    const HeaderAction = webCore.useSlotStore
      .getState()
      .getSlot("conversation.headerActions")[0]?.component;
    expect(HeaderAction).toBeDefined();
    if (HeaderAction) {
      const headerView = rtl.render(<HeaderAction />);
      rtl.fireEvent.click(headerView.getByRole("button", { name: "Toggle Workspace Files" }));
      expect(webCore.useLayoutStore.getState().activeOverlayId).toBe("workspace-files");
      headerView.unmount();
    }

    // 3. Render WorkspaceFilesView with Monaco test provider
    const view = rtl.render(
      <monacoCtx.MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <wsMod.WorkspaceFilesView token="tok_1" orgId="org_1" projectId="prj_1" />
      </monacoCtx.MonacoTestProvider>,
    );

    await rtl.waitFor(() => {
      expect(view.getByTestId("workspace-files-view")).toBeDefined();
      expect(view.getByTestId("ws-entry-src/app.ts")).toBeDefined();
    });

    // Open file in tab, edit in Monaco, save
    rtl.fireEvent.click(view.getByTestId("ws-entry-src/app.ts"));
    const monacoInput = (await rtl.waitFor(() =>
      view.getByTestId("mock-monaco-editor"),
    )) as HTMLTextAreaElement;
    expect(view.getByTestId("ws-selected-file-path").textContent).toContain("src/app.ts");
    expect(monacoInput.getAttribute("data-language")).toBe("typescript");

    rtl.fireEvent.change(monacoInput, { target: { value: "export const v = 99;\n" } });
    expect(view.getByLabelText("Unsaved changes")).toBeDefined();
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => {
      expect(savedCalls.length).toBe(1);
    });
    expect(savedCalls[0]?.content).toBe("export const v = 99;\n");

    // Open binary file -> readonly badge
    rtl.fireEvent.click(view.getByTestId("ws-entry-bin.dat"));
    await rtl.waitFor(() => {
      expect(view.getByTestId("ws-file-readonly")).toBeDefined();
    });

    // Create new file via tree context menu dialog
    rtl.fireEvent.contextMenu(view.getByTestId("ws-entry-src/app.ts"));
    const newFileItem = await rtl.waitFor(() => view.getByText("New File"));
    rtl.fireEvent.click(newFileItem);
    const pathInput = await rtl.waitFor(() => view.getByLabelText("Entry path"));
    rtl.fireEvent.change(pathInput, { target: { value: "src/created.ts" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Confirm" }));
    await rtl.waitFor(() => {
      expect(createdCalls.length).toBe(1);
    });
    expect(createdCalls[0]?.path).toBe("src/created.ts");

    // Inline search with wholeWord
    const searchInput = view.getByLabelText("Search workspace");
    rtl.fireEvent.change(searchInput, { target: { value: "const" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Match whole word" }));
    // Let the automatic query finish. Enter must send another request on its own.
    await rtl.waitFor(() => expect(searchQueries.at(-1)).toContain("wholeWord=true"), {
      timeout: 2000,
    });
    const beforeEnter = searchQueries.length;
    rtl.fireEvent.keyDown(searchInput, { key: "Enter" });
    await rtl.waitFor(() => expect(searchQueries).toHaveLength(beforeEnter + 1));
    expect(searchQueries[beforeEnter]).toBe(searchQueries[beforeEnter - 1]);

    // Switch to Changes tab and inspect DiffEditor
    rtl.fireEvent.click(view.getByRole("button", { name: "Changes" }));
    const diffBtn = await rtl.waitFor(() => view.getByTestId("git-change-src/app.ts"));
    rtl.fireEvent.click(diffBtn);
    await rtl.waitFor(() => {
      expect(view.getByTestId("mock-monaco-diff")).toBeDefined();
      expect(
        (view.getByRole("button", { name: "Next change" }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    expect(testSpies.lastDiffOriginal).toContain("v = 1");
    expect(testSpies.lastDiffModified).toContain("v = 2");

    rtl.fireEvent.click(view.getByRole("button", { name: "Next change" }));
    expect(testSpies.goToDiffCalls).toEqual(["next"]);

    // workspace:openPath reveals line/col
    await rtl.act(async () => {
      webCore.emitWebAction("workspace:openPath", {
        workspaceId: "ws_1",
        path: "src/app.ts",
        line: 12,
        column: 4,
      });
    });
    await rtl.waitFor(() => {
      expect(testSpies.revealedPos).toEqual({ lineNumber: 12, column: 4 });
    });

    // Unmount disposes Monaco instances
    view.unmount();
    expect(testSpies.editorDisposed).toBeGreaterThanOrEqual(1);
    expect(testSpies.diffDisposed).toBeGreaterThanOrEqual(1);

    // A narrow configuration browser can return to the tree from files and diffs.
    const compact = rtl.render(
      <monacoCtx.MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <wsMod.WorkspaceFilesView
          token="tok_1"
          workspaceId="ws_1"
          initialPath="missing.md"
          compact
        />
      </monacoCtx.MonacoTestProvider>,
    );
    rtl.fireEvent.click(await compact.findByTestId("ws-entry-README.md"));
    await compact.findByTestId("mock-monaco-editor");
    rtl.fireEvent.click(compact.getByLabelText("Preview Markdown"));
    expect(compact.getByLabelText("Preview Markdown").getAttribute("aria-pressed")).toBe("true");
    const beforeRefresh = treeRequests;
    rtl.fireEvent.click(compact.getByLabelText("Refresh tree"));
    await rtl.waitFor(() => expect(treeRequests).toBeGreaterThan(beforeRefresh));
    rtl.fireEvent.change(compact.getByLabelText("File path"), { target: { value: "src/app.ts" } });
    rtl.fireEvent.click(compact.getByRole("button", { name: "Open" }));
    await rtl.waitFor(() =>
      expect(compact.getByTestId("ws-selected-file-path").textContent).toContain("src/app.ts"),
    );
    rtl.fireEvent.click(compact.getByRole("button", { name: "File tree" }));
    rtl.fireEvent.click(compact.getByRole("button", { name: "Changes" }));
    // Returning while the diff is in flight must win over its eventual response.
    const pending = Promise.withResolvers<void>();
    holdDiff = pending.promise;
    rtl.fireEvent.click(await compact.findByTestId("git-change-src/app.ts"));
    await compact.findByText("Loading diff…");
    rtl.fireEvent.click(compact.getByRole("button", { name: "Changes" }));
    expect(compact.getByTestId("project-file-tree-pane")).toBeTruthy();
    await rtl.act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(compact.getByTestId("project-file-tree-pane")).toBeTruthy();

    // An explicit request must still navigate to the editor, even for the same file.
    await rtl.act(async () => {
      webCore.emitWebAction("workspace:openDiff", {
        workspaceId: "ws_1",
        path: "src/app.ts",
        scope: "working_tree",
      });
    });
    await compact.findByTestId("mock-monaco-diff");
    rtl.fireEvent.click(compact.getByRole("button", { name: "Changes" }));
    expect(await compact.findByTestId("project-file-tree-pane")).toBeTruthy();
    compact.unmount();

    await disposePlugin();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
  });

  test("a completed save acknowledges only the current draft and workspace", async () => {
    const { useWorkspaceTabsState } = await import("../src/web/useWorkspaceTabsState.ts");
    const { createWorkspaceFilesClient } = await import("../src/web/client.ts");
    const client = createWorkspaceFilesClient();
    const path = "queued.txt";
    const response = (content: string) =>
      Response.json({
        path,
        content,
        editable: true,
        size: content.length,
        modifiedAt: 1,
        hasBom: false,
        lineEnding: "lf",
      });
    const firstBody = Promise.withResolvers<void>();
    const secondReply = Promise.withResolvers<Response>();
    const lateReply = Promise.withResolvers<Response>();
    const events: string[] = [];
    const notices: string[] = [];
    const errors: (string | null)[] = [];
    // fetch can resolve with headers while the body is still in flight.
    const firstReply = response("first");
    const readFirst = firstReply.json.bind(firstReply);
    firstReply.json = async () => {
      await firstBody.promise;
      const value = await readFirst();
      events.push("read first");
      return value;
    };
    const replies = [
      firstReply,
      secondReply.promise,
      new Response(null, { status: 503 }),
      lateReply.promise,
    ];
    globalThis.fetch = stubFetch(async (input, init) => {
      if (init?.method === "PUT") {
        const next = replies.shift();
        if (!next) throw new Error("Unexpected extra save");
        events.push(JSON.parse(String(init.body)).content);
        return next;
      }
      return response(String(input).includes("/ws_other/") ? "other" : "initial");
    });
    const onStatus = (message: string | null) => {
      if (message) notices.push(message);
    };
    const { result, rerender } = rtl.renderHook(
      (id: string) =>
        useWorkspaceTabsState(
          client,
          id,
          () => {},
          onStatus,
          (message) => errors.push(message),
        ),
      { initialProps: "ws_1" },
    );
    await rtl.act(async () => {
      await result.current.openFile("ws_1", path);
    });
    rtl.act(() => result.current.updateDraft(path, "first"));
    const first = result.current.handleSave();
    await rtl.waitFor(() => expect(events).toEqual(["first"]));
    rtl.act(() => result.current.updateDraft(path, "second"));
    const second = result.current.handleSave();
    await rtl.act(async () => {
      firstBody.resolve();
      await first;
    });
    expect(events).toEqual(["first", "read first", "second"]);
    expect(result.current.activeTab).toMatchObject({
      dirty: true,
      draftContent: "second",
      file: { content: "first" },
    });
    expect(notices).toEqual([]);
    await rtl.act(async () => {
      secondReply.resolve(response("second"));
      await second;
    });
    expect(result.current.activeTab).toMatchObject({ dirty: false, file: { content: "second" } });
    expect(notices).toEqual(["Saved queued.txt"]);

    rtl.act(() => result.current.updateDraft(path, "late"));
    await rtl.act(async () => {
      await result.current.handleSave();
    });
    expect(errors.at(-1)).toBe("Save failed (503)");
    expect(result.current.activeTab).toMatchObject({
      dirty: true,
      draftContent: "late",
      file: { content: "second" },
    });
    expect(notices).toEqual(["Saved queued.txt"]);

    // A late retry from another workspace must not update a same-named tab here.
    const late = result.current.handleSave();
    await rtl.waitFor(() => expect(events.slice(-2)).toEqual(["late", "late"]));
    rtl.act(() => result.current.resetTabs());
    rerender("ws_other");
    await rtl.act(async () => {
      await result.current.openFile("ws_other", path);
      lateReply.resolve(response("late"));
      await late;
    });
    expect(result.current.activeTab).toMatchObject({
      dirty: false,
      draftContent: "other",
      file: { content: "other" },
    });
    expect(notices).toEqual(["Saved queued.txt"]);
  });

  test("covers FilesOverlayHost, QuickOpen, image preview, tabs close, directory nav, search toggles, git scopes, and monaco helpers", async () => {
    const monacoCtx = await import("../src/web/monacoContext.tsx");
    const monacoSetup = await import("../src/web/monacoSetup.ts");
    const wsMod = await import("../src/web/index.ts");
    const { WorkspaceQuickOpenPaletteItem } = await import("../src/web/FilesOverlayHost.tsx");

    expect(monacoSetup.monacoLanguageForPath("Dockerfile")).toBe("dockerfile");
    expect(monacoSetup.monacoLanguageForPath("app.tsx")).toBe("typescript");
    expect(monacoSetup.monacoLanguageForPath("README")).toBe("plaintext");
    expect(monacoSetup.isImageFilePath("logo.png")).toBe(true);
    expect(monacoSetup.isImageFilePath("app.ts")).toBe(false);

    const movedCalls: Array<{ fromPath: string; toPath: string }> = [];
    const deletedCalls: string[] = [];
    const searches: Record<string, string>[] = [];
    const downloadRequests: string[] = [];
    const download = captureFileDownloads();
    const gitStatus: Record<string, string>[] = [];
    const gitDiffs: Record<string, string>[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjUrl = URL.createObjectURL;
    const origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:mock-img";
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };

    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        const url = new URL(urlStr, "http://localhost");
        const p = url.pathname;

        if (p.endsWith("/projects/prj_1/workspace")) {
          return Response.json({
            workspace: { id: "ws_1", orgId: "org_1", name: "Repo", path: "/repo" },
          });
        }
        if (p.endsWith("/workspaces/ws_1/tree")) {
          const dir = url.searchParams.get("path") ?? "";
          if (dir === "src" || dir === "src-link") {
            return Response.json({
              workspaceId: "ws_1",
              path: dir,
              truncated: false,
              entries: [
                { name: "app.ts", path: `${dir}/app.ts`, type: "file", size: 10, modifiedAt: 1 },
              ],
            });
          }
          return Response.json({
            workspaceId: "ws_1",
            path: "",
            truncated: false,
            entries: [
              {
                name: "src",
                path: "src",
                type: "directory",
                size: 0,
                modifiedAt: 1,
                hasChildren: true,
              },
              {
                name: "src-link",
                path: "src-link",
                type: "symlink",
                targetType: "directory",
                size: 0,
                modifiedAt: 1,
                hasChildren: true,
              },
              {
                name: "CLAUDE.md",
                path: "CLAUDE.md",
                type: "symlink",
                targetType: "file",
                size: 10,
                modifiedAt: 1,
              },
              {
                name: "escape.txt",
                path: "escape.txt",
                type: "symlink",
                size: 10,
                modifiedAt: 1,
              },
              { name: "logo.png", path: "logo.png", type: "file", size: 4, modifiedAt: 1 },
              { name: "mixed.txt", path: "mixed.txt", type: "file", size: 4, modifiedAt: 1 },
            ],
          });
        }
        if (p.endsWith("/workspaces/ws_1/files/content")) {
          if (url.searchParams.get("download") === "1")
            downloadRequests.push(url.searchParams.get("path") ?? "");
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (p.endsWith("/workspaces/ws_1/files") && method === "GET") {
          const fp = url.searchParams.get("path") ?? "";
          if (fp === "escape.txt") {
            return Response.json(
              { error: "Path resolves outside workspace root" },
              { status: 403 },
            );
          }
          return Response.json({
            workspaceId: "ws_1",
            path: fp,
            name: fp,
            size: 10,
            modifiedAt: 1,
            contentType: "text/plain",
            isBinary: false,
            editable: fp !== "mixed.txt",
            encoding: "utf-8",
            hasBom: false,
            lineEnding: fp === "mixed.txt" ? "mixed" : "lf",
            content: "a\r\nb\nc",
          });
        }
        if (p.endsWith("/workspaces/ws_1/entries") && method === "PATCH") {
          const raw = init?.body ?? (input instanceof Request ? await input.text() : "");
          movedCalls.push(JSON.parse(String(raw)) as { fromPath: string; toPath: string });
          return Response.json({ fromPath: "a", toPath: "b" });
        }
        if (p.endsWith("/workspaces/ws_1/entries") && method === "DELETE") {
          deletedCalls.push(url.searchParams.get("path") ?? "");
          return Response.json({ path: "a", deleted: true });
        }
        if (p.endsWith("/workspaces/ws_1/search")) {
          searches.push(Object.fromEntries(url.searchParams));
          return Response.json({
            workspaceId: "ws_1",
            query: url.searchParams.get("q") ?? "",
            mode: "files",
            truncated: false,
            results: [{ path: "src/app.ts", name: "app.ts" }],
          });
        }
        if (p.endsWith("/workspaces/ws_1/git/status")) {
          gitStatus.push(Object.fromEntries(url.searchParams));
          return Response.json({
            workspaceId: "ws_1",
            isGitRepo: true,
            branch: "main",
            ahead: 1,
            behind: 0,
            staged: [{ path: "src/app.ts", status: "M" }],
            unstaged: [],
            untracked: ["new.txt"],
            branches: ["main", "feat/ui"],
            changes: [{ path: "src/app.ts", status: "M" }],
          });
        }
        if (p.endsWith("/workspaces/ws_1/git/history")) {
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const hash = `c${offset + 1}`;
          return Response.json({
            workspaceId: "ws_1",
            isGitRepo: true,
            offset,
            hasMore: offset === 0,
            commits: [{ hash, shortHash: hash, author: "A", date: "2026-01-01", subject: hash }],
          });
        }
        if (p.endsWith("/workspaces/ws_1/git/diff")) {
          gitDiffs.push(Object.fromEntries(url.searchParams));
          return Response.json({
            workspaceId: "ws_1",
            isGitRepo: true,
            path: url.searchParams.get("path") ?? "",
            status: "modified",
            scope: (url.searchParams.get("scope") ?? "working_tree") as "working_tree",
            staged: false,
            commit: "",
            original: "old\n",
            modified: "new\n",
            diff: "+new\n",
            isBinary: false,
            truncated: false,
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      // Empty state without projectId
      const emptyView = rtl.render(<wsMod.WorkspaceFilesView token="tok_1" projectId={null} />);
      expect(emptyView.getByText(/Select a project/)).toBeDefined();
      emptyView.unmount();

      // QuickOpen palette item
      let paletteClosed = false;
      const paletteView = rtl.render(
        <WorkspaceQuickOpenPaletteItem
          query="app"
          token="tok_1"
          projectId="prj_1"
          onClose={() => {
            paletteClosed = true;
          }}
        />,
      );
      const quickItem = await rtl.waitFor(() => paletteView.getByText("src/app.ts"));
      rtl.fireEvent.click(quickItem);
      expect(paletteClosed).toBe(true);
      paletteView.unmount();

      // Overlay host + Escape + tree navigation + image + mixed EOL + tabs close + git branch/commit
      let overlayClosed = false;
      const overlayView = rtl.render(
        <monacoCtx.MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
          <wsMod.FilesOverlayHost
            token="tok_1"
            orgId="org_1"
            projectId="prj_1"
            onClose={() => {
              overlayClosed = true;
            }}
          />
        </monacoCtx.MonacoTestProvider>,
      );

      await rtl.waitFor(() => {
        expect(overlayView.getByTestId("files-overlay-host")).toBeDefined();
        expect(overlayView.getByTestId("ws-entry-src")).toBeDefined();
      });

      // Expand nested src directory and symlinked directory, click file symlink & escaping symlink
      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-src"));
      await rtl.waitFor(() => expect(overlayView.getByTestId("ws-entry-src/app.ts")).toBeDefined());
      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-src"));
      expect(overlayView.queryByTestId("ws-entry-src/app.ts")).toBeNull();

      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-src-link"));
      await rtl.waitFor(() =>
        expect(overlayView.getByTestId("ws-entry-src-link/app.ts")).toBeDefined(),
      );
      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-src-link"));
      expect(overlayView.queryByTestId("ws-entry-src-link/app.ts")).toBeNull();

      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-CLAUDE.md"));
      await rtl.waitFor(() =>
        expect(overlayView.getByTestId("ws-selected-file-path").textContent).toBe("CLAUDE.md"),
      );
      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-escape.txt"));
      await rtl.waitFor(() =>
        expect(overlayView.getByTestId("ws-file-load-error").textContent).toContain(
          "Path resolves outside workspace root",
        ),
      );
      // Close the error preview tab before continuing tab tests
      rtl.fireEvent.mouseDown(overlayView.getByTestId("ws-file-tab-escape.txt"), { button: 1 });
      expect(overlayView.queryByTestId("ws-file-tab-escape.txt")).toBeNull();
      expect(overlayView.queryByTestId("ws-file-load-error")).toBeNull();

      // Collapsible file tree & collapsible file path bar
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Hide project file tree" }));
      await rtl.waitFor(() =>
        expect(overlayView.getByRole("button", { name: "Show project file tree" })).toBeDefined(),
      );
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Show project file tree" }));
      await rtl.waitFor(() => expect(overlayView.getByTestId("ws-entry-logo.png")).toBeDefined());

      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Hide file path bar" }));
      await rtl.waitFor(() =>
        expect(overlayView.getByRole("button", { name: "Show file path bar" })).toBeDefined(),
      );
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Show file path bar" }));

      // Open image preview (double-click to pin tab) & mixed EOL & close/switch/context-menu tabs
      rtl.fireEvent.doubleClick(overlayView.getByTestId("ws-entry-logo.png"));
      await rtl.waitFor(() => expect(overlayView.getByAltText("logo.png")).toBeDefined());
      rtl.fireEvent.click(overlayView.getByTestId("ws-entry-mixed.txt"));
      await rtl.waitFor(() => expect(overlayView.getByTestId("ws-file-readonly")).toBeDefined());

      // Switch back to logo.png tab, click Download button, test keyboard tab select
      const logoTab = overlayView.getByTestId("ws-file-tab-logo.png");
      rtl.fireEvent.keyDown(logoTab, { key: "Enter" });
      await rtl.waitFor(() => expect(overlayView.getByAltText("logo.png")).toBeDefined());
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Download file" }));
      await rtl.waitFor(() =>
        expect(download.clicks).toEqual([{ name: "logo.png", url: "blob:mock-img" }]),
      );
      expect(downloadRequests).toEqual(["logo.png"]);

      // Context menu on tab: Close Others & Close All
      rtl.fireEvent.contextMenu(logoTab);
      const closeOthers = await rtl.waitFor(() => overlayView.getByText("Close Others"));
      rtl.fireEvent.click(closeOthers);
      await rtl.waitFor(() =>
        expect(overlayView.queryByTestId("ws-file-tab-mixed.txt") === null).toBe(true),
      );

      // Middle click closes tab
      rtl.fireEvent.mouseDown(overlayView.getByTestId("ws-file-tab-logo.png"), { button: 1 });
      await rtl.waitFor(() =>
        expect(overlayView.queryByTestId("ws-file-tab-logo.png") === null).toBe(true),
      );
      expect(revokedUrls).toContain("blob:mock-img");

      // Tree context menu: Rename & Delete
      rtl.fireEvent.contextMenu(overlayView.getByTestId("ws-entry-mixed.txt"));
      const renameItem = await rtl.waitFor(() => overlayView.getByText("Rename / Move"));
      rtl.fireEvent.click(renameItem);
      const renameInput = await rtl.waitFor(() => overlayView.getByLabelText("Entry path"));
      rtl.fireEvent.change(renameInput, { target: { value: "mixed-renamed.txt" } });
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Confirm" }));
      await rtl.waitFor(() =>
        expect(movedCalls).toEqual([{ fromPath: "mixed.txt", toPath: "mixed-renamed.txt" }]),
      );

      rtl.fireEvent.contextMenu(overlayView.getByTestId("ws-entry-mixed.txt"));
      const deleteItem = await rtl.waitFor(() => overlayView.getByText("Delete"));
      rtl.fireEvent.click(deleteItem);
      const confirmDelete = await rtl.waitFor(() =>
        overlayView.getByRole("button", { name: "Delete" }),
      );
      rtl.fireEvent.click(confirmDelete);
      await rtl.waitFor(() => expect(deletedCalls).toEqual(["mixed.txt"]));

      // Inline search toggles & mode
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Match case" }));
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Use regular expression" }));
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Show hidden files" }));
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Search filenames" }));
      rtl.fireEvent.change(overlayView.getByLabelText("Search workspace"), {
        target: { value: "app" },
      });
      await overlayView.findByText("src/app.ts", {}, { timeout: 2000 });
      const beforeSearch = searches.length;
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Run search" }));
      await rtl.waitFor(() => expect(searches).toHaveLength(beforeSearch + 1));
      expect(searches.at(-1)).toMatchObject({
        q: "app",
        mode: "files",
        caseSensitive: "true",
        regex: "true",
        includeHidden: "true",
      });
      await rtl.waitFor(() =>
        expect(overlayView.getByRole("button", { name: "Run search" })).toHaveProperty(
          "disabled",
          false,
        ),
      );
      rtl.fireEvent.click(overlayView.getByText("src/app.ts"));
      await rtl.waitFor(() =>
        expect(
          overlayView.getByTestId("ws-file-tab-src/app.ts").getAttribute("aria-selected"),
        ).toBe("true"),
      );
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Clear search" }));
      expect(overlayView.queryByRole("button", { name: "Clear search" })).toBeNull();

      // Git branch & commit scopes + raw patch toggle + workspace:openDiff
      await rtl.act(async () => {
        webCore.emitWebAction("workspace:openDiff", {
          workspaceId: "ws_1",
          path: "src/app.ts",
          scope: "branch",
        });
      });
      await rtl.waitFor(() => expect(overlayView.getByLabelText("Base branch")).toBeDefined());
      rtl.fireEvent.change(overlayView.getByLabelText("Git diff scope"), {
        target: { value: "commit" },
      });
      const commitBtn = await rtl.waitFor(() => overlayView.getByTestId("git-commit-c1"));
      rtl.fireEvent.click(commitBtn);
      await rtl.waitFor(() =>
        expect(gitStatus.at(-1)).toMatchObject({ scope: "commit", commit: "c1" }),
      );
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "More" }));
      await overlayView.findByTestId("git-commit-c2");
      expect(overlayView.getByTestId("git-commit-c1")).toBeTruthy();
      rtl.fireEvent.click(overlayView.getByTestId("git-change-src/app.ts"));
      await rtl.waitFor(() =>
        expect(gitDiffs.at(-1)).toMatchObject({
          scope: "commit",
          commit: "c1",
          path: "src/app.ts",
        }),
      );
      await rtl.waitFor(() =>
        expect(
          (overlayView.getByRole("button", { name: "Previous change" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false),
      );
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Previous change" }));
      expect(testSpies.goToDiffCalls).toEqual(["previous"]);
      rtl.fireEvent.click(overlayView.getByRole("button", { name: "Raw patch" }));
      await rtl.waitFor(() => expect(overlayView.getByText("+new")).toBeDefined());

      // Escape closes overlay
      rtl.fireEvent.keyDown(window, { key: "Escape" });
      expect(overlayClosed).toBe(true);
      overlayView.unmount();
    } finally {
      download.restore();
      URL.createObjectURL = origCreateObjUrl;
      URL.revokeObjectURL = origRevokeObjUrl;
    }
  });

  test("WorkspaceDiffView keeps diff models across widget dispose and suppresses Monaco Canceled rejections", async () => {
    const [
      { MonacoTestProvider },
      { WorkspaceDiffView },
      { isMonacoCancellationError, installMonacoCancellationGuard },
    ] = await Promise.all([
      import("../src/web/monacoContext.tsx"),
      import("../src/web/WorkspaceDiffView.tsx"),
      import("../src/web/monacoSetup.ts"),
    ]);

    testSpies.diffLifecycleEvents = [];
    testSpies.lastKeepCurrentModels = { original: undefined, modified: undefined };

    const view = rtl.render(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceDiffView
          diff={{
            workspaceId: "ws_1",
            isGitRepo: true,
            staged: false,
            truncated: false,
            commit: "",
            path: "src/app.ts",
            status: "M",
            scope: "working_tree",
            original: "const x = 1;\n",
            modified: "const x = 2;\n",
            diff: "@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n",
            isBinary: false,
          }}
        />
      </MonacoTestProvider>,
    );

    await rtl.waitFor(() => expect(view.getByTestId("mock-monaco-diff")).toBeDefined());
    expect(testSpies.lastKeepCurrentModels).toEqual({
      original: true,
      modified: true,
    });

    view.unmount();
    // Flush the microtask queued inside onDidDispose so model disposal runs after DiffEditor dispose.
    await Promise.resolve();
    await Promise.resolve();

    expect(testSpies.diffLifecycleEvents).toEqual([
      "diffEditor:dispose",
      "model:original:dispose",
      "model:modified:dispose",
    ]);

    // Verify Monaco cancellation rejection & error detection and guard behavior
    const monacoCanceled = new Error("Canceled");
    monacoCanceled.name = "Canceled";
    expect(isMonacoCancellationError(monacoCanceled)).toBe(true);
    expect(isMonacoCancellationError("Canceled")).toBe(true);
    expect(isMonacoCancellationError("Uncaught Canceled")).toBe(true);
    expect(isMonacoCancellationError({ type: "cancelation", msg: "Canceled" })).toBe(true);
    expect(isMonacoCancellationError(new Error("Boom"))).toBe(false);
    expect(isMonacoCancellationError(null)).toBe(false);

    const stopGuard = installMonacoCancellationGuard(0);
    const cancelEvt = new Event("unhandledrejection", {
      cancelable: true,
    }) as PromiseRejectionEvent;
    Object.defineProperty(cancelEvt, "reason", { value: monacoCanceled });
    window.dispatchEvent(cancelEvt);
    expect(cancelEvt.defaultPrevented).toBe(true);

    const cancelErrEvt = new Event("error", { cancelable: true }) as ErrorEvent;
    Object.defineProperty(cancelErrEvt, "error", { value: "Canceled" });
    window.dispatchEvent(cancelErrEvt);
    expect(cancelErrEvt.defaultPrevented).toBe(true);

    const cancelMsgErrEvt = new Event("error", { cancelable: true }) as ErrorEvent;
    Object.defineProperty(cancelMsgErrEvt, "message", { value: "Uncaught Canceled" });
    window.dispatchEvent(cancelMsgErrEvt);
    expect(cancelMsgErrEvt.defaultPrevented).toBe(true);

    const normalEvt = new Event("unhandledrejection", {
      cancelable: true,
    }) as PromiseRejectionEvent;
    Object.defineProperty(normalEvt, "reason", { value: new Error("Real error") });
    // A genuine rejection must still propagate to the browser.
    expect(window.dispatchEvent(normalEvt)).toBe(true);

    stopGuard();
  });

  test("covers FileTabsBar actions, FileTreeContextMenu, FilesOverlayHost Escape filtering, hoisted options, and TextModel disposal", async () => {
    const screen = rtl.within(document.body);
    const [
      { FileTabsBar },
      { EntryActionDialog, FileTreeContextMenu },
      { FilesOverlayHost },
      { WorkspaceEditorPanel },
      { MonacoTestProvider },
      {
        buildWorkspaceFileModelUri,
        disposeWorkspaceFileModel,
        disposeWorkspaceModels,
        setMonacoApi,
      },
    ] = await Promise.all([
      import("../src/web/FileTabsBar.tsx"),
      import("../src/web/FileTreeContextMenu.tsx"),
      import("../src/web/FilesOverlayHost.tsx"),
      import("../src/web/WorkspaceEditorPanel.tsx"),
      import("../src/web/monacoContext.tsx"),
      import("../src/web/monacoSetup.ts"),
    ]);

    testSpies.editorOptionsRefs = [];
    testSpies.lastSaveCommand = null;
    testSpies.disposedModelUris = [];
    fakeModelRegistry.clear();

    // 1. FileTabsBar: keyboard select, middle-click close, ContextMenu items, Copy Path
    let copiedPath = "";
    const tabEvents: string[] = [];
    const tabsView = rtl.render(
      <FileTabsBar
        tabs={[
          {
            path: "src/a.ts",
            name: "a.ts",
            file: null,
            revealSeq: 0,
            draftContent: "",
            dirty: true,
            loading: false,
            error: null,
          },
          {
            path: "src/b.ts",
            name: "b.ts",
            file: null,
            revealSeq: 0,
            draftContent: "",
            dirty: false,
            loading: false,
            error: null,
          },
        ]}
        activePath="src/a.ts"
        onSelectTab={(p) => tabEvents.push(`select:${p}`)}
        onCloseTab={(p) => tabEvents.push(`close:${p}`)}
        onCloseOtherTabs={(p) => tabEvents.push(`closeOthers:${p}`)}
        onCloseAllTabs={() => tabEvents.push("closeAll")}
      />,
    );

    const tabB = tabsView.getByTestId("ws-file-tab-src/b.ts");
    rtl.fireEvent.click(tabB);
    rtl.fireEvent.keyDown(tabB, { key: "Enter" });
    rtl.fireEvent.keyDown(tabB, { key: " " });
    rtl.fireEvent.mouseDown(tabB, { button: 1 });
    rtl.fireEvent.click(tabsView.getByRole("button", { name: "Close a.ts" }));
    const user = userEventMod.default.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (txt: string) => {
          copiedPath = txt;
        },
      },
    });
    await user.pointer({ target: tabB, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Close")).toBeDefined());
    await user.click(screen.getByText("Close"));
    await user.pointer({ target: tabB, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Close Others")).toBeDefined());
    await user.click(screen.getByText("Close Others"));
    await user.pointer({ target: tabB, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Close All")).toBeDefined());
    await user.click(screen.getByText("Close All"));
    await user.pointer({ target: tabB, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Copy Path")).toBeDefined());
    await user.click(screen.getByText("Copy Path"));

    // Mouse, Enter and Space must each select once. The close button must not also select.
    expect(tabEvents).toEqual([
      "select:src/b.ts",
      "select:src/b.ts",
      "select:src/b.ts",
      "close:src/b.ts",
      "close:src/a.ts",
      "close:src/b.ts",
      "closeOthers:src/b.ts",
      "closeAll",
    ]);
    expect(copiedPath).toBe("src/b.ts");
    tabsView.unmount();

    // 2. FileTreeContextMenu & EntryActionDialog error handling
    const ctxActions: string[] = [];
    let dialogErrMode = true;
    const menuView = rtl.render(
      <MenuHarness
        FileTreeContextMenu={FileTreeContextMenu}
        EntryActionDialog={EntryActionDialog}
        onAction={(label) => ctxActions.push(label)}
        shouldFailCreate={() => dialogErrMode}
      />,
    );
    const targetRow = menuView.getByRole("button", { name: "TargetRow" });
    await user.pointer({ target: targetRow, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("New File")).toBeDefined());
    await user.click(screen.getByText("New File"));
    await rtl.waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await rtl.waitFor(() => expect(screen.getByText("Boom create")).toBeDefined());
    dialogErrMode = false;
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.pointer({ target: targetRow, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("New Folder")).toBeDefined());
    await user.click(screen.getByText("New Folder"));
    await rtl.waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.pointer({ target: targetRow, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Rename / Move")).toBeDefined());
    await user.click(screen.getByText("Rename / Move"));
    await rtl.waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    await user.pointer({ target: targetRow, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Download")).toBeDefined());
    await user.click(screen.getByText("Download"));

    await user.pointer({ target: targetRow, keys: "[MouseRight]" });
    await rtl.waitFor(() => expect(screen.getByText("Delete")).toBeDefined());
    await user.click(screen.getByText("Delete"));
    await rtl.waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(ctxActions).toContain("create");
    expect(ctxActions).toContain("move:src/file.ts:src/file.ts");
    expect(ctxActions).toContain("download:src/file.ts");
    expect(ctxActions).toContain("delete:src/file.ts");
    menuView.unmount();

    // 3. WorkspaceEditorPanel hoisted options, Ctrl+S, Download, revealPosition, Markdown/PDF, and model disposal
    const { workspaceEditorCopyText } = await import("../src/web/fileTypes.ts");
    expect(
      workspaceEditorCopyText(
        {
          getModel: () => ({
            getLineContent: () => "const a = 1;",
            getValueInRange: () => "const a = 1;\nconst b = 2;",
          }),
          getSelections: () => [
            { startLineNumber: 2, endLineNumber: 3, endColumn: 10, isEmpty: () => false },
          ],
        } as never,
        true,
        "src/one.ts",
      ),
    ).toBe("src/one.ts:2-3\n2: const a = 1;\n3: const b = 2;");

    let saved = 0;
    let downloaded = "";
    const noopBlob = async () => new Blob(["ok"]);
    const editorView = rtl.render(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceEditorPanel
          workspaceId="ws_opt"
          activePath="src/one.ts"
          viewMode="edit"
          selectedFile={{
            workspaceId: "ws_opt",
            path: "src/one.ts",
            name: "one.ts",
            contentType: "text/plain",
            encoding: "utf-8",
            content: "const a = 1;",
            size: 12,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }}
          loadingFilePath={null}
          draftContent="const a = 1;"
          dirty={false}
          revealLine={2}
          revealColumn={3}
          revealSeq={1}
          onOpenPath={() => {}}
          onViewModeChange={() => {}}
          onRefreshTree={() => {}}
          onDraftChange={() => {}}
          onSave={() => {
            saved += 1;
          }}
          onDownload={(p) => {
            downloaded = p;
          }}
          onDeleteFile={async () => {}}
          fetchFileBlob={noopBlob}
        />
      </MonacoTestProvider>,
    );
    await rtl.waitFor(() => expect(editorView.getByTestId("mock-monaco-editor")).toBeDefined());
    runSaveCommand();
    rtl.fireEvent.click(editorView.getByRole("button", { name: "Download file" }));
    expect(saved).toBe(1);
    expect(downloaded).toBe("src/one.ts");
    expect(testSpies.revealedPos).toEqual({ lineNumber: 2, column: 3 });

    editorView.rerender(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceEditorPanel
          workspaceId="ws_opt"
          activePath="src/one.ts"
          viewMode="edit"
          selectedFile={{
            workspaceId: "ws_opt",
            path: "src/one.ts",
            name: "one.ts",
            contentType: "text/plain",
            encoding: "utf-8",
            content: "const a = 2;",
            size: 12,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }}
          loadingFilePath={null}
          draftContent="const a = 2;"
          dirty={true}
          revealLine={4}
          revealColumn={5}
          revealSeq={2}
          onOpenPath={() => {}}
          onViewModeChange={() => {}}
          onRefreshTree={() => {}}
          onDraftChange={() => {}}
          onSave={() => {
            saved += 1;
          }}
          onDownload={(p) => {
            downloaded = p;
          }}
          onDeleteFile={async () => {}}
          fetchFileBlob={noopBlob}
        />
      </MonacoTestProvider>,
    );
    expect(testSpies.editorOptionsRefs[0]).toBe(testSpies.editorOptionsRefs[1]);
    expect(testSpies.revealedPos).toEqual({ lineNumber: 4, column: 5 });

    // Markdown Split & Preview view modes
    editorView.rerender(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceEditorPanel
          workspaceId="ws_opt"
          activePath="README.md"
          viewMode="split"
          selectedFile={{
            workspaceId: "ws_opt",
            path: "README.md",
            name: "README.md",
            contentType: "text/markdown",
            encoding: "utf-8",
            content: "# Hello Markdown",
            size: 16,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }}
          loadingFilePath={null}
          draftContent="# Hello Markdown"
          dirty={false}
          onOpenPath={() => {}}
          onViewModeChange={() => {}}
          onRefreshTree={() => {}}
          onDraftChange={() => {}}
          onSave={() => {}}
          onDownload={() => {}}
          onDeleteFile={async () => {}}
          fetchFileBlob={noopBlob}
        />
      </MonacoTestProvider>,
    );
    await rtl.waitFor(() => {
      expect(editorView.getByTestId("workspace-file-markdown-preview")).toBeDefined();
      expect(editorView.getByRole("button", { name: "Preview Markdown" })).toBeDefined();
    });

    // Dispose single model & workspace models
    ensureFakeModel(buildWorkspaceFileModelUri("ws_opt", "src/two.ts"));
    disposeWorkspaceFileModel("ws_opt", "src/one.ts");
    disposeWorkspaceModels("ws_opt");
    expect(testSpies.disposedModelUris).toEqual([
      "agentx://workspace/ws_opt/src/one.ts",
      "agentx://workspace/ws_opt/README.md",
      "agentx://workspace/ws_opt/src/two.ts",
    ]);
    setMonacoApi(null);
    editorView.unmount();

    // Image fetch error branch & PDF preview in WorkspaceEditorPanel
    const imgErrView = rtl.render(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceEditorPanel
          workspaceId="ws_opt"
          activePath="assets/missing.png"
          viewMode="edit"
          selectedFile={{
            workspaceId: "ws_opt",
            path: "assets/missing.png",
            name: "missing.png",
            contentType: "image/png",
            encoding: "binary",
            content: "",
            size: 0,
            modifiedAt: 1,
            isBinary: true,
            editable: false,
            hasBom: false,
            lineEnding: "lf",
          }}
          loadingFilePath={null}
          draftContent=""
          dirty={false}
          onOpenPath={() => {}}
          onViewModeChange={() => {}}
          onRefreshTree={() => {}}
          onDraftChange={() => {}}
          onSave={() => {}}
          onDownload={() => {}}
          onDeleteFile={async () => {}}
          fetchFileBlob={async () => {
            throw new Error("HTTP 404");
          }}
        />
      </MonacoTestProvider>,
    );
    await rtl.waitFor(() => expect(imgErrView.getByText("HTTP 404")).toBeDefined());
    imgErrView.unmount();

    const origObjUrl = URL.createObjectURL;
    const origRevUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:mock-pdf";
    URL.revokeObjectURL = () => {};
    try {
      const pdfView = rtl.render(
        <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
          <WorkspaceEditorPanel
            workspaceId="ws_opt"
            activePath="docs/spec.pdf"
            viewMode="edit"
            selectedFile={{
              workspaceId: "ws_opt",
              path: "docs/spec.pdf",
              name: "spec.pdf",
              contentType: "application/pdf",
              encoding: "binary",
              content: "",
              size: 120,
              modifiedAt: 1,
              isBinary: true,
              editable: false,
              hasBom: false,
              lineEnding: "lf",
            }}
            loadingFilePath={null}
            draftContent=""
            dirty={false}
            onOpenPath={() => {}}
            onViewModeChange={() => {}}
            onRefreshTree={() => {}}
            onDraftChange={() => {}}
            onSave={() => {}}
            onDownload={() => {}}
            onDeleteFile={async () => {}}
            fetchFileBlob={async () => new Blob(["%PDF-1.4"], { type: "application/pdf" })}
          />
        </MonacoTestProvider>,
      );
      await rtl.waitFor(() =>
        expect(pdfView.getByTestId("workspace-file-pdf-frame")).toBeDefined(),
      );
      pdfView.unmount();
    } finally {
      URL.createObjectURL = origObjUrl;
      URL.revokeObjectURL = origRevUrl;
    }

    // 4. FilesOverlayHost Escape ignores .monaco-editor, [role="dialog"], [role="menu"], and defaultPrevented
    let overlayCloses = 0;
    const escapeOverlay = rtl.render(
      <FilesOverlayHost token="tok" projectId={null} onClose={() => (overlayCloses += 1)} />,
    );
    const monacoDiv = document.createElement("div");
    monacoDiv.className = "monaco-editor";
    const monacoInput = document.createElement("input");
    monacoDiv.appendChild(monacoInput);
    document.body.appendChild(monacoDiv);

    const dialogDiv = document.createElement("div");
    dialogDiv.setAttribute("role", "dialog");
    const dialogBtn = document.createElement("button");
    dialogDiv.appendChild(dialogBtn);
    document.body.appendChild(dialogDiv);

    // The overlay must not consume Escape in nested editors or dialogs.
    expect(rtl.fireEvent.keyDown(monacoInput, { key: "Escape" })).toBe(true);
    expect(overlayCloses).toBe(0);
    expect(rtl.fireEvent.keyDown(dialogBtn, { key: "Escape" })).toBe(true);
    expect(overlayCloses).toBe(0);

    const preventedEvt = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    preventedEvt.preventDefault();
    expect(window.dispatchEvent(preventedEvt)).toBe(false);
    expect(overlayCloses).toBe(0);

    rtl.fireEvent.keyDown(window, { key: "Escape" });
    expect(overlayCloses).toBe(1);

    monacoDiv.remove();
    dialogDiv.remove();
    escapeOverlay.unmount();
  });

  test("covers D-47(d) WorkspaceMarkdownPreview relative image/link resolution, D-49 explicit workspaceId mode, and plugin seam registration/disposal", async () => {
    const webCore = await import("@agentx/web-core");
    const { MonacoTestProvider } = await import("../src/web/monacoContext.tsx");
    const { WorkspaceMarkdownPreview } = await import("../src/web/WorkspaceMediaPreview.tsx");
    const { WorkspaceFilesView, registerWorkspaceFilesWebPlugin } = await import(
      "../src/web/index.ts"
    );

    const origObjUrl = URL.createObjectURL;
    const origRevUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:mock-md-img";
    URL.revokeObjectURL = () => {};

    try {
      const fetchedPaths: string[] = [];
      const openedTargets: Array<{ path: string; label: string }> = [];
      const mdPreview = rtl.render(
        <WorkspaceMarkdownPreview
          content={"![Chart](./pic.png)\n\n[See spec](./spec.md)"}
          workspaceId="ws_md"
          workspacePath="/repo"
          relativeLinkBasePath="docs/guide.md"
          onFetchWorkspaceFile={async (path) => {
            fetchedPaths.push(path);
            return new Blob(["png"], { type: "image/png" });
          }}
          onOpenWorkspacePath={(target) => openedTargets.push(target)}
        />,
      );

      await rtl.waitFor(() => {
        expect(fetchedPaths).toContain("docs/pic.png");
        const img = mdPreview.container.querySelector("img");
        expect(img?.getAttribute("src")).toBe("blob:mock-md-img");
      });

      const link = mdPreview.getByText("See spec");
      rtl.fireEvent.click(link);
      expect(openedTargets).toEqual([{ path: "docs/spec.md", label: "docs/spec.md" }]);
      mdPreview.unmount();
    } finally {
      URL.createObjectURL = origObjUrl;
      URL.revokeObjectURL = origRevUrl;
    }

    // Explicit workspaceId mode (used by AgentDetailsPanel Files tab via registerWorkspaceBrowser)
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(urlStr);
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname === "/api/plugins/workspace-files/workspaces/ws_agent/tree") {
        return new Response(
          JSON.stringify({
            entries: [
              {
                name: "AGENTS.md",
                path: "AGENTS.md",
                type: "file",
                size: 10,
                modifiedAt: 1,
                isHidden: false,
              },
            ],
            gitAvailable: false,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/plugins/workspace-files/workspaces/ws_agent/files") {
        return new Response(
          JSON.stringify({
            path: "AGENTS.md",
            name: "AGENTS.md",
            contentType: "text/markdown",
            encoding: "utf8",
            content: "# Agent rules",
            size: 13,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as unknown as typeof fetch;

    const directView = rtl.render(
      <MonacoTestProvider Editor={FakeDirectWsEditor} DiffEditor={FakeDirectWsDiff}>
        <WorkspaceFilesView token="tok_1" workspaceId="ws_agent" initialPath="AGENTS.md" />
      </MonacoTestProvider>,
    );
    await rtl.waitFor(() => {
      expect(seenUrls.some((u) => u.includes("/workspaces/ws_agent/tree"))).toBe(true);
      expect(seenUrls.some((u) => u.includes("/workspaces/ws_agent/files"))).toBe(true);
    });
    expect(seenUrls.some((u) => u.includes("/projects/"))).toBe(false);
    directView.unmount();

    seenUrls.length = 0;
    const missingDefault = rtl.render(
      <WorkspaceFilesView token="tok_1" workspaceId="ws_agent" initialPath="README.md" compact />,
    );
    expect(await missingDefault.findByTestId("ws-entry-AGENTS.md")).toBeTruthy();
    expect(seenUrls.some((u) => u.includes("/workspaces/ws_agent/files"))).toBe(false);
    missingDefault.unmount();

    // Plugin registration wires workspaceFileFetcher & workspaceBrowser seams, and disposal cleans up
    webCore.useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",

      createdAt: 1,
      updatedAt: 1,
    });
    const dispose = registerWorkspaceFilesWebPlugin({
      registerSlot: () => () => {},
    });
    expect(webCore.useSlotStore.getState().workspaceFileFetcher).not.toBeNull();
    expect(webCore.useSlotStore.getState().workspaceBrowser).not.toBeNull();
    await dispose();
    expect(webCore.useSlotStore.getState().workspaceFileFetcher).toBeNull();
    expect(webCore.useSlotStore.getState().workspaceBrowser).toBeNull();
  });

  test("D-49 regression: WorkspaceFilesView drops stale openFile response when workspaceId switches between agents", async () => {
    const { WorkspaceFilesView } = await import("../src/web/index.ts");
    const { MonacoTestProvider } = await import("../src/web/monacoContext.tsx");

    let resolveWs1File!: (res: Response) => void;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/tree")) {
        return new Response(
          JSON.stringify({
            entries: [
              {
                name: "CLAUDE.md",
                path: "CLAUDE.md",
                type: "file",
                size: 10,
                modifiedAt: 1,
                isHidden: false,
              },
            ],
            gitAvailable: false,
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/plugins/workspace-files/workspaces/ws_cfg_1/files") {
        return new Promise<Response>((r) => {
          resolveWs1File = r;
        });
      }
      if (url.pathname === "/api/plugins/workspace-files/workspaces/ws_cfg_2/files") {
        return new Response(
          JSON.stringify({
            path: "CLAUDE.md",
            name: "CLAUDE.md",
            contentType: "text/markdown",
            encoding: "utf8",
            content: "AGENT_2_CONTENT",
            size: 15,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as unknown as typeof fetch;

    const view = rtl.render(
      <MonacoTestProvider Editor={FakeRaceEditor}>
        <WorkspaceFilesView
          token="tok_1"
          workspaceId="ws_cfg_1"
          workspacePath="/ws1"
          initialPath="CLAUDE.md"
        />
      </MonacoTestProvider>,
    );

    await rtl.waitFor(() => expect(typeof resolveWs1File).toBe("function"));

    view.rerender(
      <MonacoTestProvider Editor={FakeRaceEditor}>
        <WorkspaceFilesView
          token="tok_1"
          workspaceId="ws_cfg_2"
          workspacePath="/ws2"
          initialPath="CLAUDE.md"
        />
      </MonacoTestProvider>,
    );

    await rtl.waitFor(() =>
      expect(view.getByTestId("race-editor").textContent).toBe("AGENT_2_CONTENT"),
    );

    await rtl.act(async () => {
      resolveWs1File(
        new Response(
          JSON.stringify({
            path: "CLAUDE.md",
            name: "CLAUDE.md",
            contentType: "text/markdown",
            encoding: "utf8",
            content: "STALE_AGENT_1_CONTENT",
            size: 21,
            modifiedAt: 1,
            isBinary: false,
            editable: true,
            hasBom: false,
            lineEnding: "lf",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(view.getByTestId("race-editor").textContent).toBe("AGENT_2_CONTENT");
    view.unmount();

    // Compact mode with initialPath switches to editor pane instead of hiding behind tree
    const compactView = rtl.render(
      <MonacoTestProvider Editor={FakeRaceEditor}>
        <WorkspaceFilesView
          token="tok_1"
          workspaceId="ws_cfg_2"
          workspacePath="/ws2"
          initialPath="CLAUDE.md"
          compact
        />
      </MonacoTestProvider>,
    );
    await rtl.waitFor(() =>
      expect(compactView.getByTestId("race-editor").textContent).toBe("AGENT_2_CONTENT"),
    );
    // Collapsing editor header in compact mode still keeps the File tree back button accessible
    rtl.fireEvent.click(compactView.getByRole("button", { name: "Hide file path bar" }));
    expect(compactView.getByRole("button", { name: "Show file path bar" })).toBeTruthy();
    expect(compactView.queryByLabelText("File path")).toBeNull();
    expect(compactView.getByRole("button", { name: "File tree" })).toBeTruthy();
    rtl.fireEvent.click(compactView.getByRole("button", { name: "File tree" }));
    await rtl.waitFor(() => expect(compactView.queryByTestId("race-editor")).toBeNull());
    compactView.unmount();
  });

  test("uploadFiles helpers handle folder entries, DataTransfer fallbacks, ancestor expansion, and client/server errors", async () => {
    const {
      UploadConflictError,
      ancestorDirsToExpand,
      extractDroppedUploadItems,
      filesFromInputList,
      hasDraggedExternalFiles,
      postWorkspaceUpload,
    } = await import("../src/web/uploadFiles.ts");

    expect(hasDraggedExternalFiles(null, false)).toBe(false);
    expect(hasDraggedExternalFiles({ types: ["Files"] } as unknown as DataTransfer, true)).toBe(
      false,
    );
    expect(hasDraggedExternalFiles({ types: ["Files"] } as unknown as DataTransfer, false)).toBe(
      true,
    );
    expect(
      hasDraggedExternalFiles({ types: ["text/plain"] } as unknown as DataTransfer, false),
    ).toBe(false);

    expect(filesFromInputList(null)).toEqual([]);
    const relFile = new File(["nested"], "icon.svg");
    Object.defineProperty(relFile, "webkitRelativePath", { value: "pkg/icon.svg" });
    expect(filesFromInputList([relFile])[0]?.relativePath).toBe("pkg/icon.svg");

    expect(await extractDroppedUploadItems(null)).toEqual([]);

    const plainFile = new File(["abc"], "plain.txt");
    const fallbackItems = await extractDroppedUploadItems({
      files: [plainFile],
      items: [],
    } as unknown as DataTransfer);
    expect(fallbackItems.map((i) => i.relativePath)).toEqual(["plain.txt"]);

    const synthFile = new File(["synth"], "synth.md");
    const synthItems = await extractDroppedUploadItems({
      files: [synthFile],
      items: [{ kind: "file", webkitGetAsEntry: () => null, getAsFile: () => synthFile }],
    } as unknown as DataTransfer);
    expect(synthItems.map((i) => i.relativePath)).toEqual(["synth.md"]);

    const nestedA = new File(["a"], "a.ts");
    const nestedB = new File(["b"], "b.ts");
    let rootReadCount = 0;
    let subReadCount = 0;
    const fakeDirEntry = {
      isFile: false,
      isDirectory: true,
      name: "pkg",
      createReader: () => ({
        readEntries: (cb: (entries: unknown[]) => void) => {
          rootReadCount += 1;
          if (rootReadCount === 1) {
            cb([
              {
                isFile: true,
                isDirectory: false,
                name: "a.ts",
                file: (ok: (f: File) => void) => ok(nestedA),
              },
            ]);
          } else if (rootReadCount === 2) {
            cb([
              {
                isFile: false,
                isDirectory: true,
                name: "sub",
                createReader: () => ({
                  readEntries: (subCb: (entries: unknown[]) => void) => {
                    subReadCount += 1;
                    if (subReadCount === 1) {
                      subCb([
                        {
                          isFile: true,
                          isDirectory: false,
                          name: "b.ts",
                          file: (ok: (f: File) => void) => ok(nestedB),
                        },
                      ]);
                    } else {
                      subCb([]);
                    }
                  },
                }),
              },
            ]);
          } else {
            cb([]);
          }
        },
      }),
    };
    const folderItems = await extractDroppedUploadItems({
      files: [],
      items: [
        { kind: "string" },
        { kind: "file", webkitGetAsEntry: () => fakeDirEntry, getAsFile: () => null },
      ],
    } as unknown as DataTransfer);
    expect(folderItems.map((i) => i.relativePath)).toEqual(["pkg/a.ts", "pkg/sub/b.ts"]);

    expect(ancestorDirsToExpand("src/ui", ["src/ui/icons/star.svg"])).toEqual([
      "src",
      "src/ui",
      "src/ui/icons",
    ]);

    const itemA = { file: new File(["123456"], "a.txt"), relativePath: "a.txt" };
    await expect(
      postWorkspaceUpload({
        workspaceId: "ws_1",
        targetDir: "",
        items: [itemA, itemA],
        maxFiles: 1,
      }),
    ).rejects.toThrow("Cannot upload more than 1");
    await expect(
      postWorkspaceUpload({
        workspaceId: "ws_1",
        targetDir: "",
        items: [itemA],
        maxFileBytes: 3,
      }),
    ).rejects.toThrow("exceeds 3 byte");
    await expect(
      postWorkspaceUpload({
        workspaceId: "ws_1",
        targetDir: "",
        items: [itemA, itemA],
        maxFileBytes: 10,
        maxBatchBytes: 8,
      }),
    ).rejects.toThrow("Upload batch exceeds 8 byte");

    globalThis.fetch = (async () =>
      Response.json(
        { error: "already_exists", conflicts: ["a.txt", "b.txt"] },
        { status: 409 },
      )) as unknown as typeof fetch;
    let caughtConflict: unknown;
    try {
      await postWorkspaceUpload({ workspaceId: "ws_1", targetDir: "", items: [itemA] });
    } catch (err) {
      caughtConflict = err;
    }
    expect(caughtConflict).toBeInstanceOf(UploadConflictError);
    expect((caughtConflict as InstanceType<typeof UploadConflictError>).conflicts).toEqual([
      "a.txt",
      "b.txt",
    ]);

    globalThis.fetch = (async () =>
      Response.json({ error: "file_too_large" }, { status: 413 })) as unknown as typeof fetch;
    await expect(
      postWorkspaceUpload({ workspaceId: "ws_1", targetDir: "", items: [itemA] }),
    ).rejects.toThrow("file_too_large");
  });

  test("supports dragging & dropping files onto tree root and folders, toolbar/context-menu upload, conflict dialog (cancel & replace with tab reload), internal tree drag-move, and search/git sidebar interactions", async () => {
    const screen = rtl.within(document.body);
    const { MonacoTestProvider } = await import("../src/web/monacoContext.tsx");
    const { WorkspaceFilesView } = await import("../src/web/WorkspaceFilesView.tsx");
    const { WorkspaceUploadConflictDialog } = await import("../src/web/WorkspaceUploadWidgets.tsx");

    const disk = new Map<string, string>([
      ["README.md", "# Initial\n"],
      ["src/app.ts", "export const x = 1;\n"],
    ]);
    const moved: Array<{ fromPath: string; toPath: string }> = [];
    let failNextUpload = false;
    const searches: string[] = [];
    const statusRequests: Record<string, string>[] = [];
    const commitQueries: string[] = [];

    const listDirEntries = (dir: string) => {
      const dirs = new Set<string>();
      const files: Array<{
        name: string;
        path: string;
        type: "file";
        size: number;
        modifiedAt: number;
      }> = [];
      for (const [path, body] of disk.entries()) {
        if (dir && !path.startsWith(`${dir}/`)) continue;
        const rest = dir ? path.slice(dir.length + 1) : path;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          dirs.add(rest.slice(0, slash));
        } else {
          files.push({
            name: rest,
            path,
            type: "file",
            size: body.length,
            modifiedAt: 1,
          });
        }
      }
      return [
        ...Array.from(dirs)
          .sort()
          .map((d) => ({
            name: d,
            path: dir ? `${dir}/${d}` : d,
            type: "directory" as const,
            size: 0,
            modifiedAt: 1,
            hasChildren: true,
          })),
        ...files.sort((a, b) => a.name.localeCompare(b.name)),
      ];
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url = new URL(urlStr, "http://localhost");
      const p = url.pathname;

      if (p.endsWith("/projects/prj_up/workspace")) {
        return Response.json({
          workspace: { id: "ws_up", orgId: "org_1", name: "UploadRepo", path: "/repo" },
        });
      }
      if (p.endsWith("/workspaces/ws_up/tree")) {
        const dir = url.searchParams.get("path") ?? "";
        return Response.json({
          workspaceId: "ws_up",
          path: dir,
          truncated: false,
          entries: listDirEntries(dir),
        });
      }
      if (p.endsWith("/workspaces/ws_up/files") && method === "GET") {
        const fp = url.searchParams.get("path") ?? "";
        const content = disk.get(fp) ?? "";
        return Response.json({
          workspaceId: "ws_up",
          path: fp,
          name: fp.split("/").pop() ?? fp,
          size: content.length,
          modifiedAt: 2,
          contentType: "text/plain",
          isBinary: false,
          editable: true,
          encoding: "utf-8",
          hasBom: false,
          lineEnding: "lf",
          content,
        });
      }
      if (p.endsWith("/workspaces/ws_up/files/content")) {
        return new Response("raw-bytes", { status: 200 });
      }
      if (p.endsWith("/workspaces/ws_up/upload") && method === "POST") {
        if (failNextUpload) {
          failNextUpload = false;
          return Response.json({ message: "Disk quota exceeded" }, { status: 507 });
        }
        const form = (init?.body as FormData) ?? (await (input as Request).formData());
        const targetDir = String(form.get("targetDir") ?? "");
        const overwrite = form.get("overwrite") === "true";
        const files = form.getAll("files") as File[];
        const paths = form.getAll("paths") as string[];
        const conflicts: string[] = [];
        const entries: Array<{
          name: string;
          path: string;
          type: "file";
          size: number;
          modifiedAt: number;
        }> = [];
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (!f) continue;
          const rel = paths[i] || f.name;
          const fullRel = targetDir ? `${targetDir}/${rel}` : rel;
          if (!overwrite && disk.has(fullRel)) {
            conflicts.push(fullRel);
          }
        }
        if (conflicts.length > 0) {
          return Response.json(
            { error: "already_exists", message: "Already exists", conflicts },
            { status: 409 },
          );
        }
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (!f) continue;
          const rel = paths[i] || f.name;
          const fullRel = targetDir ? `${targetDir}/${rel}` : rel;
          const txt = await f.text();
          disk.set(fullRel, txt);
          entries.push({
            name: fullRel.split("/").pop() ?? fullRel,
            path: fullRel,
            type: "file",
            size: txt.length,
            modifiedAt: 3,
          });
        }
        return Response.json({ workspaceId: "ws_up", targetDir, entries }, { status: 201 });
      }
      if (p.endsWith("/workspaces/ws_up/entries") && method === "PATCH") {
        const raw = init?.body ?? (input instanceof Request ? await input.text() : "");
        const body = JSON.parse(String(raw)) as { fromPath: string; toPath: string };
        moved.push(body);
        const old = disk.get(body.fromPath) ?? "";
        disk.delete(body.fromPath);
        disk.set(body.toPath, old);
        return Response.json(body);
      }
      if (p.endsWith("/workspaces/ws_up/entries") && method === "POST") {
        const raw = init?.body ?? (input instanceof Request ? await input.text() : "");
        const body = JSON.parse(String(raw)) as { path: string; type: string };
        if (body.type === "directory") disk.set(`${body.path}/.keep`, "");
        else disk.set(body.path, "");
        return Response.json(
          { name: body.path, path: body.path, type: body.type, size: 0, modifiedAt: 1 },
          { status: 201 },
        );
      }
      if (p.endsWith("/workspaces/ws_up/search")) {
        const q = url.searchParams.get("q") ?? "";
        searches.push(q);
        if (q === "boom") {
          return Response.json({ error: "search_failed" }, { status: 500 });
        }
        if (q === "nothing") {
          return Response.json({
            workspaceId: "ws_up",
            query: url.searchParams.get("q") ?? "",
            mode: url.searchParams.get("mode") ?? "content",
            truncated: false,
            results: [],
          });
        }
        return Response.json({
          workspaceId: "ws_up",
          query: url.searchParams.get("q") ?? "",
          mode: url.searchParams.get("mode") ?? "content",
          truncated: true,
          results: [{ path: "src/app.ts", name: "app.ts", line: 1, preview: "const x = 1;" }],
        });
      }
      if (p.endsWith("/workspaces/ws_up/git/status")) {
        statusRequests.push(Object.fromEntries(url.searchParams));
        return Response.json({
          workspaceId: "ws_up",
          isGitRepo: true,
          branch: "main",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [{ path: "README.md", status: "M" }],
          untracked: [],
          branches: ["main", "dev", "release"],
        });
      }
      if (p.endsWith("/workspaces/ws_up/git/history")) {
        commitQueries.push(url.searchParams.get("q") ?? "");
        return Response.json({
          workspaceId: "ws_up",
          isGitRepo: true,
          offset: 0,
          hasMore: false,
          commits: [{ hash: "h1", shortHash: "h1", author: "A", date: "2026-01-01", subject: "s" }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const view = rtl.render(
      <MonacoTestProvider Editor={FakeMonacoEditor} DiffEditor={FakeMonacoDiffEditor}>
        <WorkspaceFilesView token="tok_up" orgId="org_1" projectId="prj_up" />
      </MonacoTestProvider>,
    );

    try {
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-entry-README.md")).toBeDefined();
        expect(view.getByTestId("ws-entry-src")).toBeDefined();
      });

      // 1. Drag external file over root dropzone, verify hint & dragLeave, then drop to upload
      const dropzone = view.getByTestId("ws-tree-dropzone");
      const rootDropped = new File(["hello from drag"], "dragged.txt", { type: "text/plain" });
      const dtRoot = {
        types: ["Files"],
        files: [rootDropped],
        items: [{ kind: "file", webkitGetAsEntry: () => null, getAsFile: () => rootDropped }],
        dropEffect: "none",
      };

      rtl.fireEvent.dragOver(dropzone, { dataTransfer: dtRoot });
      expect(view.getByTestId("ws-tree-drop-hint").textContent).toContain(
        "Drop files to upload to /",
      );
      rtl.fireEvent.dragLeave(dropzone, { relatedTarget: document.body });
      expect(view.queryByTestId("ws-tree-drop-hint")).toBeNull();

      rtl.fireEvent.drop(dropzone, { dataTransfer: dtRoot });
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-entry-dragged.txt")).toBeDefined();
        expect(view.getByTestId("ws-upload-status").textContent).toContain("Uploaded dragged.txt");
      });
      rtl.fireEvent.click(view.getByRole("button", { name: "Dismiss upload message" }));
      expect(view.queryByTestId("ws-upload-status")).toBeNull();

      // 2. Drag external multi-files onto collapsed folder 'src' -> auto-expands 'src' and shows uploaded children
      const srcRow = view.getByTestId("ws-entry-src");
      const subFile1 = new File(["one"], "one.ts");
      const subFile2 = new File(["two"], "two.ts");
      const dtFolder = {
        types: ["Files"],
        files: [subFile1, subFile2],
        items: [
          { kind: "file", webkitGetAsEntry: () => null, getAsFile: () => subFile1 },
          { kind: "file", webkitGetAsEntry: () => null, getAsFile: () => subFile2 },
        ],
        dropEffect: "none",
      };
      rtl.fireEvent.dragOver(srcRow, { dataTransfer: dtFolder });
      expect(view.getByTestId("ws-tree-drop-hint").textContent).toContain(
        "Drop files to upload to src/",
      );
      rtl.fireEvent.drop(srcRow, { dataTransfer: dtFolder });
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-entry-src/one.ts")).toBeDefined();
        expect(view.getByTestId("ws-entry-src/two.ts")).toBeDefined();
        expect(view.getByTestId("ws-upload-status").textContent).toContain(
          "Uploaded 2 files to src",
        );
      });

      // 3. Upload failure shows alert banner
      failNextUpload = true;
      const errFile = new File(["fail"], "quota.bin");
      rtl.fireEvent.drop(dropzone, {
        dataTransfer: { types: ["Files"], files: [errFile], items: [], dropEffect: "none" },
      });
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-upload-error").textContent).toContain("Disk quota exceeded");
      });
      rtl.fireEvent.click(view.getByRole("button", { name: "Dismiss upload message" }));
      expect(view.queryByTestId("ws-upload-error")).toBeNull();

      // 4. Conflict flow: open README.md in editor -> drop conflicting README.md -> Cancel -> Escape -> Replace reloads open tab
      rtl.fireEvent.click(view.getByTestId("ws-entry-README.md"));
      await rtl.waitFor(() =>
        expect((view.getByTestId("mock-monaco-editor") as HTMLTextAreaElement).value).toBe(
          "# Initial\n",
        ),
      );

      const replacementReadme = new File(["# Replaced via drag\n"], "README.md");
      const dtConflict = {
        types: ["Files"],
        files: [replacementReadme],
        items: [],
        dropEffect: "none",
      };
      rtl.fireEvent.drop(dropzone, { dataTransfer: dtConflict });
      await rtl.waitFor(() => {
        expect(screen.getByText("Replace existing file?")).toBeDefined();
      });
      rtl.fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await rtl.waitFor(() => {
        expect(screen.queryByText("Replace existing file?")).toBeNull();
      });
      expect(disk.get("README.md")).toBe("# Initial\n");

      rtl.fireEvent.drop(dropzone, { dataTransfer: dtConflict });
      await rtl.waitFor(() => {
        expect(screen.getByText("Replace existing file?")).toBeDefined();
      });
      rtl.fireEvent.click(screen.getByRole("button", { name: "Replace" }));
      await rtl.waitFor(() => {
        expect(disk.get("README.md")).toBe("# Replaced via drag\n");
        expect((view.getByTestId("mock-monaco-editor") as HTMLTextAreaElement).value).toBe(
          "# Replaced via drag\n",
        );
      });

      // 5. Toolbar "Upload files" button & input onChange while on Changes tab -> switches back to Files tab
      rtl.fireEvent.click(view.getByRole("button", { name: "Changes" }));
      await rtl.waitFor(() => expect(view.getByTestId("git-change-README.md")).toBeDefined());
      const statusCount = statusRequests.length;
      rtl.fireEvent.click(view.getByRole("button", { name: "Refresh git status" }));
      await rtl.waitFor(() => expect(statusRequests[statusCount]?.scope).toBe("working_tree"));
      rtl.fireEvent.change(view.getByLabelText("Git diff scope"), { target: { value: "branch" } });
      await rtl.waitFor(() => expect(view.getByLabelText("Base branch")).toBeDefined());
      rtl.fireEvent.change(view.getByLabelText("Base branch"), { target: { value: "dev" } });
      await rtl.waitFor(() =>
        expect(statusRequests.at(-1)).toMatchObject({ scope: "branch", target: "dev" }),
      );
      rtl.fireEvent.change(view.getByLabelText("Compare branch"), { target: { value: "release" } });
      await rtl.waitFor(() =>
        expect(statusRequests.at(-1)).toMatchObject({
          scope: "branch",
          target: "dev",
          compare: "release",
        }),
      );
      rtl.fireEvent.change(view.getByLabelText("Git diff scope"), { target: { value: "commit" } });
      await rtl.waitFor(() => expect(view.getByLabelText("Filter commits")).toBeDefined());
      rtl.fireEvent.change(view.getByLabelText("Filter commits"), {
        target: { value: "init" },
      });

      await rtl.waitFor(() => expect(commitQueries.at(-1)).toBe("init"));
      const uploadInput = view.getByTestId("ws-upload-input") as HTMLInputElement;
      let pickerOpens = 0;
      uploadInput.addEventListener("click", () => {
        pickerOpens++;
      });
      rtl.fireEvent.click(view.getByRole("button", { name: "Upload files" }));
      expect(pickerOpens).toBe(1);
      const pickedFile = new File(["picked"], "from-picker.txt");
      Object.defineProperty(uploadInput, "files", { configurable: true, value: [pickedFile] });
      rtl.fireEvent.change(uploadInput);
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-entry-from-picker.txt")).toBeDefined();
      });

      // 6. Long-press must pick the directory before a native contextmenu event arrives.
      rtl.fireEvent.pointerDown(view.getByTestId("ws-entry-src"), {
        pointerType: "touch",
        pointerId: 1,
      });
      const uploadMenuItem = await screen.findByText("Upload Files", {}, { timeout: 2500 });
      rtl.fireEvent.click(uploadMenuItem);
      expect(pickerOpens).toBe(2);
      const ctxPicked = new File(["ctx"], "ctx-uploaded.ts");
      Object.defineProperty(uploadInput, "files", { configurable: true, value: [ctxPicked] });
      rtl.fireEvent.change(uploadInput);
      await rtl.waitFor(() => {
        expect(view.getByTestId("ws-entry-src/ctx-uploaded.ts")).toBeDefined();
      });

      rtl.fireEvent.contextMenu(view.getByTestId("ws-entry-src"));
      const newFolderItem = await rtl.waitFor(() => screen.getByText("New Folder"));
      rtl.fireEvent.click(newFolderItem);
      const folderInput = await rtl.waitFor(() => screen.getByLabelText("Entry path"));
      rtl.fireEvent.change(folderInput, { target: { value: "src/sub" } });
      rtl.fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      await rtl.waitFor(() => expect(view.getByTestId("ws-entry-src/sub")).toBeDefined());

      const origCreateObjUrl = URL.createObjectURL;
      const origRevokeObjUrl = URL.revokeObjectURL;
      const revoked: string[] = [];
      const download = captureFileDownloads();
      URL.createObjectURL = () => "blob:dl";
      URL.revokeObjectURL = (url) => {
        revoked.push(url);
      };
      try {
        rtl.fireEvent.contextMenu(view.getByTestId("ws-entry-README.md"));
        const dlItem = await rtl.waitFor(() => screen.getByText("Download"));
        rtl.fireEvent.click(dlItem);
        await rtl.waitFor(() => expect(revoked).toContain("blob:dl"));
        expect(download.clicks).toEqual([{ name: "README.md", url: "blob:dl" }]);
      } finally {
        download.restore();
        URL.createObjectURL = origCreateObjUrl;
        URL.revokeObjectURL = origRevokeObjUrl;
      }

      // 7. Internal tree entry drag-and-drop move (dragged.txt -> src/dragged.txt)
      const dtMove = new DataTransfer();
      rtl.fireEvent.dragStart(view.getByTestId("ws-entry-dragged.txt"), { dataTransfer: dtMove });
      expect(dtMove.getData("text/plain")).toBe("dragged.txt");
      // Testing Library copies DataTransfer into each event. Check the actual drop target's effect.
      // Switching to Changes and back remounted the tree. The old dropzone is detached.
      const currentRoot = view.getByTestId("ws-tree-dropzone");
      const sameDir = rtl.createEvent.dragOver(currentRoot, { dataTransfer: dtMove });
      expect(rtl.fireEvent(currentRoot, sameDir)).toBe(true);
      expect(sameDir).toHaveProperty("dataTransfer.dropEffect", "none");
      const dest = view.getByTestId("ws-entry-src");
      const moveOver = rtl.createEvent.dragOver(dest, { dataTransfer: dtMove });
      rtl.fireEvent(dest, moveOver);
      expect(moveOver.defaultPrevented).toBe(true);
      expect(moveOver).toHaveProperty("dataTransfer.dropEffect", "move");
      rtl.fireEvent.drop(dest, { dataTransfer: dtMove });
      await rtl.waitFor(() => {
        expect(moved).toContainEqual({ fromPath: "dragged.txt", toPath: "src/dragged.txt" });
      });

      // 8. Search controls & results states (debounced search, error, empty, Escape clear, mode toggle)
      const searchInput = view.getByLabelText("Search workspace");
      rtl.fireEvent.click(view.getByRole("button", { name: "Search filenames" }));
      expect(searchInput).toHaveProperty("placeholder", "Search files");
      rtl.fireEvent.click(view.getByRole("button", { name: "Search file content" }));
      expect(searchInput).toHaveProperty("placeholder", "Search content");

      // Exercise the debounce alone. Explicit Enter and Run search are covered separately.
      rtl.fireEvent.change(searchInput, { target: { value: "boom" } });
      await view.findByText("Search failed", {}, { timeout: 2000 });
      rtl.fireEvent.change(searchInput, { target: { value: "nothing" } });
      await view.findByText("No results.", {}, { timeout: 2000 });
      rtl.fireEvent.change(searchInput, { target: { value: "const" } });
      await view.findByText(/1 result \(limited\)/, {}, { timeout: 2000 });
      expect(searches).toEqual(["boom", "nothing", "const"]);
      rtl.fireEvent.keyDown(searchInput, { key: "Escape" });
      expect((searchInput as HTMLInputElement).value).toBe("");
    } finally {
      view.unmount();
    }

    // Multi-file conflict dialog (>5 items summary)
    const dlg = rtl.render(
      <WorkspaceUploadConflictDialog
        conflict={{
          targetDir: "",
          items: [],
          conflicts: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
        }}
        uploading={false}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByText("Replace existing files?")).toBeDefined();
    expect(screen.getByText(/and 1 more/)).toBeDefined();
    dlg.unmount();
  });
});
