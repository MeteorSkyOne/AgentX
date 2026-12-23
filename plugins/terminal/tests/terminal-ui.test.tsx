import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  installDomTestEnvironment,
  stubFetch,
} from "../../../packages/web-core/tests/setup-dom.ts";

installDomTestEnvironment();

// Xterm and WebSocket install callbacks during render. Fail if the expected binding is missing.
function capture<T>(name: string) {
  let value: T | undefined;
  return {
    set(next: T) {
      value = next;
    },
    get(): T {
      if (value === undefined) throw new Error(`Missing terminal binding: ${name}`);
      return value;
    },
  };
}

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
});

describe("@agentx/plugin-terminal UI (TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    webCore.useSlotStore.getState().clear();
    webCore.useLayoutStore.getState().reset();
  });

  test("mounts xterm test double over WS, handles input/resize/Ctrl+Shift+C/V, multi-tab, TerminalDock, terminal:open, and disposes cleanly", async () => {
    const xtermCtx = await import("../src/web/xtermContext.tsx");
    const termMod = await import("../src/web/index.ts");

    let disposedCount = 0;
    let fitCalls = 0;
    const writtenText: string[] = [];
    const sentFrames: Array<Record<string, unknown>> = [];
    let closedWsCount = 0;
    const activeOnData = capture<(d: string) => void>("activeOnData");
    const activeOnBinary = capture<(d: string) => void>("activeOnBinary");
    const activeKeyHandler = capture<(e: KeyboardEvent) => boolean>("activeKeyHandler");
    const currentSelection = "selected-output";

    class FakeXterm {
      cols = 80;
      rows = 24;
      options: Record<string, unknown> = {};
      constructor(opts?: Record<string, unknown>) {
        if (opts) this.options = opts;
      }
      loadAddon() {}
      open() {}
      focus() {}
      write(data: string | Uint8Array) {
        writtenText.push(typeof data === "string" ? data : new TextDecoder("utf-8").decode(data));
      }
      writeln(line: string) {
        writtenText.push(`${line}\n`);
      }
      onData(cb: (d: string) => void) {
        activeOnData.set(cb);
        return { dispose: () => {} };
      }
      onBinary(cb: (d: string) => void) {
        activeOnBinary.set(cb);
        return { dispose: () => {} };
      }
      attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
        activeKeyHandler.set(fn);
      }
      hasSelection() {
        return currentSelection.length > 0;
      }
      getSelection() {
        return currentSelection;
      }
      dispose() {
        disposedCount += 1;
      }
    }

    class FakeFitAddon {
      fit() {
        fitCalls += 1;
      }
    }

    const lastWs = capture<FakeWs>("lastWs");
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      private listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor(public readonly url: string) {
        lastWs.set(this);
        const sessionId = new URL(url).pathname.split("/").at(-1);
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "replay",
              session: {
                id: sessionId,
                orgId: "org_1",
                workspaceId: "ws_1",
                title: sessionId === "trm_1" ? "Terminal 1" : "Terminal 2",
                shell: "/bin/sh",
                cwd: "/repo",
                status: "running",
                cols: 80,
                rows: 24,
                exitCode: null,
                createdAt: 1,
                updatedAt: 1,
                lastActiveAt: 1,
                exitedAt: null,
                latestSeq: 1,
              },
              historyTruncated: false,
              history: [{ seq: 1, data: btoa("hello-replay\r\n") }],
            }),
          });
        });
      }
      addEventListener(type: string, cb: (ev: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(cb);
      }
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        this.listeners.get(type)?.delete(cb);
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {
        closedWsCount += 1;
      }
      emit(type: string, ev: unknown) {
        for (const cb of this.listeners.get(type) ?? []) cb(ev);
      }
    }

    let createdCounter = 1;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/projects/prj_1/workspace")) {
        return Response.json({
          workspace: { id: "ws_1", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      if (url.pathname.endsWith("/workspaces/ws_1/sessions") && method === "GET") {
        return Response.json({
          workspaceId: "ws_1",
          sessions: [
            {
              id: "trm_1",
              orgId: "org_1",
              workspaceId: "ws_1",
              title: "Terminal 1",
              shell: "/bin/sh",
              cwd: "/repo",
              status: "running",
              cols: 80,
              rows: 24,
              exitCode: null,
              createdAt: 1,
              updatedAt: 1,
              lastActiveAt: 1,
              exitedAt: null,
              latestSeq: 1,
            },
          ],
        });
      }
      if (url.pathname.endsWith("/workspaces/ws_1/sessions") && method === "POST") {
        createdCounter += 1;
        return Response.json(
          {
            session: {
              id: `trm_${createdCounter}`,
              orgId: "org_1",
              workspaceId: "ws_1",
              title: `Terminal ${createdCounter}`,
              shell: "/bin/sh",
              cwd: "/repo",
              status: "running",
              cols: 80,
              rows: 24,
              exitCode: null,
              createdAt: createdCounter,
              updatedAt: createdCounter,
              lastActiveAt: createdCounter,
              exitedAt: null,
              latestSeq: 0,
            },
          },
          { status: 201 },
        );
      }
      if (url.pathname.includes("/sessions/") && method === "DELETE") {
        return Response.json({ ok: true });
      }
      if (url.pathname.includes("/sessions/") && method === "PATCH") {
        return Response.json({
          session: {
            id: "trm_2",
            orgId: "org_1",
            workspaceId: "ws_1",
            title: JSON.parse(String(init?.body)).title,
            shell: "/bin/sh",
            cwd: "/repo",
            status: "running",
            cols: 120,
            rows: 36,
            exitCode: null,
            createdAt: 2,
            updatedAt: 3,
            lastActiveAt: 3,
            exitedAt: null,
            latestSeq: 0,
          },
        });
      }
      if (url.pathname.endsWith("/resize") && method === "POST") {
        return Response.json({
          session: {
            id: "trm_2",
            orgId: "org_1",
            workspaceId: "ws_1",
            title: "Build Shell",
            shell: "/bin/sh",
            cwd: "/repo",
            status: "running",
            cols: 99,
            rows: 29,
            exitCode: null,
            createdAt: 2,
            updatedAt: 4,
            lastActiveAt: 4,
            exitedAt: null,
            latestSeq: 0,
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // 1. Register slots
    const disposePlugin = termMod.registerTerminalWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .some((s) => s.id === "terminal"),
    ).toBe(true);
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("shell.bottomDocks")
        .some((s) => s.id === "terminal"),
    ).toBe(true);
    expect(
      webCore.useSlotStore.getState().getSlot("conversation.headerActions").length,
    ).toBeGreaterThan(0);

    // 2. Render TerminalView with xterm test provider
    const view = rtl.render(
      <xtermCtx.XtermTestProvider
        createTerminal={(opts) => new FakeXterm(opts) as never}
        createFitAddon={() => new FakeFitAddon() as never}
        createWebSocket={(url) => new FakeWs(url) as unknown as WebSocket}
      >
        <termMod.TerminalView token="tok_1" orgId="org_1" projectId="prj_1" />
      </xtermCtx.XtermTestProvider>,
    );

    await rtl.waitFor(() => {
      expect(view.getByTestId("terminal-view")).toBeDefined();
      expect(view.getByTestId("terminal-output")).toBeDefined();
      expect(writtenText.join("")).toContain("hello-replay");
    });

    expect(view.getByTestId("terminal-status").textContent).toBe("connected");
    expect(fitCalls).toBeGreaterThanOrEqual(1);

    // User input via xterm onData & onBinary -> WS input frame
    activeOnData.get()("ls -la\n");
    activeOnBinary.get()("\x01");
    expect(sentFrames.some((f) => f.type === "input")).toBe(true);

    // Resize button -> WS resize frame
    rtl.fireEvent.change(view.getByLabelText("Terminal cols"), { target: { value: "120" } });
    rtl.fireEvent.change(view.getByLabelText("Terminal rows"), { target: { value: "36" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Resize" }));
    expect(sentFrames.some((f) => f.type === "resize" && f.cols === 120 && f.rows === 36)).toBe(
      true,
    );

    // Ctrl+C passes through to xterm (returns true), Ctrl+Shift+C copies selection (returns false)
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          copiedText = t;
        },
        readText: async () => "pasted-cmd",
      },
    });
    const ctrlC = new KeyboardEvent("keydown", { key: "c", ctrlKey: true });
    expect(activeKeyHandler.get()(ctrlC)).toBe(true);
    const ctrlShiftC = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true });
    expect(activeKeyHandler.get()(ctrlShiftC)).toBe(false);
    await rtl.waitFor(() => expect(copiedText).toBe("selected-output"));

    // Create new tab, switch back to Terminal 1, switch to trm_2, rename trm_2, then close Terminal 1
    rtl.fireEvent.click(view.getByRole("button", { name: "+ New Terminal" }));
    await rtl.waitFor(() => {
      expect(view.getByTestId("terminal-tab-trm_2")).toBeDefined();
    });
    const connected = () => new URL(lastWs.get().url).pathname;
    await rtl.waitFor(() => expect(connected()).toEndWith("/sessions/trm_2"));
    rtl.fireEvent.click(view.getByTestId("terminal-tab-trm_1"));
    await rtl.waitFor(() => expect(connected()).toEndWith("/sessions/trm_1"));
    rtl.fireEvent.click(view.getByTestId("terminal-tab-trm_2"));
    await rtl.waitFor(() => expect(connected()).toEndWith("/sessions/trm_2"));
    rtl.fireEvent.click(view.getByRole("button", { name: "Rename Terminal 2" }));
    const renameInput = await rtl.waitFor(() => view.getByLabelText("Name"));
    rtl.fireEvent.change(renameInput, { target: { value: "Build Shell" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => expect(view.getByText(/Build Shell/)).toBeDefined());

    const closeBtn = view.getByRole("button", { name: "Close Terminal 1" });
    rtl.fireEvent.click(closeBtn);
    await rtl.waitFor(() => {
      const el = view.queryByTestId("terminal-tab-trm_1");
      expect(el === null).toBe(true);
    });

    // Live WS output frame arrives
    lastWs.get().emit("message", {
      data: JSON.stringify({ type: "output", seq: 2, data: btoa("LIVE_WS") }),
    });
    expect(writtenText.join("")).toContain("LIVE_WS");

    // Unmount disposes xterm & closes WS
    view.unmount();
    expect(disposedCount).toBeGreaterThanOrEqual(1);
    expect(closedWsCount).toBeGreaterThanOrEqual(1);

    // terminal:open opens bottomDock
    webCore.emitWebAction("terminal:open", {
      workspaceId: "ws_1",
      command: "echo hi\n",
      title: "Runner",
    });
    expect(webCore.useLayoutStore.getState().bottomDockId).toBe("terminal");

    await disposePlugin();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
  });

  test("covers TerminalDock, TerminalHeaderAction, Ctrl+Shift+V paste, Ctrl+C button, rename dialog, exit/error frames, and light theme", async () => {
    const xtermCtx = await import("../src/web/xtermContext.tsx");
    const termMod = await import("../src/web/index.ts");
    const { TerminalHeaderAction } = await import("../src/web/TerminalDock.tsx");
    const { terminalTheme } = await import("../src/web/theme.ts");

    expect(terminalTheme("light").background).toBe("#f8fafc");
    expect(terminalTheme("dark").background).toBe("#111315");

    const sent: Array<Record<string, unknown>> = [];
    const written: string[] = [];
    const keyHandler = capture<(e: KeyboardEvent) => boolean>("keyHandler");
    const activeWs = capture<MockDockWs>("activeWs");

    class MockDockXterm {
      cols = 80;
      rows = 24;
      options: Record<string, unknown> = {};
      loadAddon() {}
      open() {}
      focus() {}
      write(d: string | Uint8Array) {
        written.push(typeof d === "string" ? d : new TextDecoder().decode(d));
      }
      writeln(line: string) {
        written.push(`${line}\n`);
      }
      onData() {
        return { dispose: () => {} };
      }
      onBinary() {
        return { dispose: () => {} };
      }
      attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
        keyHandler.set(fn);
      }
      hasSelection() {
        return false;
      }
      getSelection() {
        return "";
      }
      dispose() {}
    }

    class MockDockWs {
      readyState = 1;
      private listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor() {
        activeWs.set(this);
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "replay",
              session: {
                id: "trm_dock",
                orgId: "org_1",
                workspaceId: "ws_1",
                title: "Dock Shell",
                shell: "/bin/sh",
                cwd: "/repo",
                status: "running",
                cols: 80,
                rows: 24,
                exitCode: null,
                createdAt: 1,
                updatedAt: 1,
                lastActiveAt: 1,
                exitedAt: null,
                latestSeq: 0,
              },
              historyTruncated: true,
              history: [],
            }),
          });
        });
      }
      addEventListener(type: string, cb: (ev: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(cb);
      }
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {}
      emit(type: string, ev: unknown) {
        for (const cb of this.listeners.get(type) ?? []) cb(ev);
      }
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/projects/prj_1/workspace")) {
        return Response.json({
          workspace: { id: "ws_1", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      if (url.pathname.endsWith("/workspaces/ws_1/sessions") && method === "GET") {
        return Response.json({
          workspaceId: "ws_1",
          sessions: [
            {
              id: "trm_dock",
              orgId: "org_1",
              workspaceId: "ws_1",
              title: "Dock Shell",
              shell: "/bin/sh",
              cwd: "/repo",
              status: "running",
              cols: 80,
              rows: 24,
              exitCode: null,
              createdAt: 1,
              updatedAt: 1,
              lastActiveAt: 1,
              exitedAt: null,
              latestSeq: 0,
            },
          ],
        });
      }
      if (url.pathname.includes("/sessions/") && method === "PATCH") {
        return Response.json({
          session: {
            id: "trm_dock",
            orgId: "org_1",
            workspaceId: "ws_1",
            title: JSON.parse(String(init?.body)).title,
            shell: "/bin/sh",
            cwd: "/repo",
            status: "running",
            cols: 80,
            rows: 24,
            exitCode: null,
            createdAt: 1,
            updatedAt: 2,
            lastActiveAt: 2,
            exitedAt: null,
            latestSeq: 0,
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {},
        readText: async () => "pasted-line\n",
      },
    });

    // Empty state
    const emptyView = rtl.render(<termMod.TerminalView token="tok_1" projectId={null} />);
    expect(emptyView.getByText(/Select a project/)).toBeDefined();
    emptyView.unmount();

    // HeaderAction role & workspace gating + toggle
    const noWsHeader = rtl.render(<TerminalHeaderAction orgRole="admin" hasWorkspace={false} />);
    expect(noWsHeader.queryByRole("button", { name: "Toggle Terminal Dock" })).toBeNull();
    noWsHeader.unmount();

    const memberHeader = rtl.render(<TerminalHeaderAction orgRole="member" hasWorkspace={true} />);
    expect(memberHeader.queryByRole("button", { name: "Toggle Terminal Dock" })).toBeNull();
    memberHeader.unmount();

    const nullRoleHeader = rtl.render(<TerminalHeaderAction orgRole={null} hasWorkspace={true} />);
    expect(nullRoleHeader.queryByRole("button", { name: "Toggle Terminal Dock" })).toBeNull();
    nullRoleHeader.unmount();

    const headerAction = rtl.render(<TerminalHeaderAction orgRole="admin" hasWorkspace={true} />);
    rtl.fireEvent.click(headerAction.getByRole("button", { name: "Toggle Terminal Dock" }));
    expect(webCore.useLayoutStore.getState().bottomDockId).toBe("terminal");
    rtl.fireEvent.click(headerAction.getByRole("button", { name: "Toggle Terminal Dock" }));
    expect(webCore.useLayoutStore.getState().bottomDockId).toBeNull();
    headerAction.unmount();

    // TerminalDock + Ctrl+Shift+V + Ctrl+C button + exit frame
    const dockView = rtl.render(
      <xtermCtx.XtermTestProvider
        createTerminal={() => new MockDockXterm() as never}
        createFitAddon={() => ({ fit: () => {} })}
        createWebSocket={() => new MockDockWs() as unknown as WebSocket}
      >
        <termMod.TerminalDock token="tok_1" orgId="org_1" projectId="prj_1" />
      </xtermCtx.XtermTestProvider>,
    );

    await rtl.waitFor(() => {
      expect(dockView.getByTestId("terminal-dock")).toBeDefined();
      expect(written.join("")).toContain("truncated");
    });

    const pasteEvt = new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true });
    expect(keyHandler.get()(pasteEvt)).toBe(false);
    await rtl.waitFor(() =>
      expect(sent.some((f) => f.type === "input" && f.data === "pasted-line\n")).toBe(true),
    );

    rtl.fireEvent.click(dockView.getByRole("button", { name: "Ctrl+C" }));
    expect(sent.some((f) => f.type === "input" && f.data === "\x03")).toBe(true);

    activeWs
      .get()
      .emit("message", { data: JSON.stringify({ type: "resized", cols: 90, rows: 30 }) });
    activeWs.get().emit("message", {
      data: JSON.stringify({ type: "error", code: "e", message: "boom" }),
    });
    await rtl.waitFor(() => expect(dockView.getByRole("alert").textContent).toBe("boom"));

    // Rename terminal inside TerminalDock (via context menu & double-click)
    const dockTab = dockView.getByTestId("terminal-tab-trm_dock");
    rtl.fireEvent.contextMenu(dockTab);
    const renameCtxItem = await rtl.waitFor(() => dockView.getByText("Rename terminal"));
    rtl.fireEvent.click(renameCtxItem);
    const dockRenameInput = await rtl.waitFor(() => dockView.getByLabelText("Name"));
    rtl.fireEvent.change(dockRenameInput, { target: { value: "Renamed Dock" } });
    rtl.fireEvent.click(dockView.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() =>
      expect(dockView.getByTestId("terminal-tab-trm_dock").textContent).toContain("Renamed Dock"),
    );

    rtl.fireEvent.doubleClick(dockView.getByTestId("terminal-tab-trm_dock"));
    const dblRenameInput = await rtl.waitFor(() => dockView.getByLabelText("Name"));
    expect((dblRenameInput as HTMLInputElement).value).toBe("Renamed Dock");
    rtl.fireEvent.click(dockView.getByRole("button", { name: "Cancel" }));
    await rtl.waitFor(() => expect(dockView.queryByLabelText("Name")).toBeNull());

    activeWs.get().emit("message", { data: JSON.stringify({ type: "exit", exitCode: 0 }) });
    await rtl.waitFor(() =>
      expect(dockView.getByTestId("terminal-status").textContent).toBe("exited (0)"),
    );

    dockView.unmount();
  });

  test("prevents Ctrl+Shift+V double-paste, syncs initial resize on WS open, applies light-mode background, and covers wsClient + TerminalView error/fallback branches", async () => {
    const xtermCtx = await import("../src/web/xtermContext.tsx");
    const termMod = await import("../src/web/index.ts");
    const { connectTerminalWs } = await import("../src/web/wsClient.ts");

    // 1. wsClient branches: ready, malformed JSON, sendRename, close 1008 vs reconnect
    const mockSock = capture<{
      readyState: number;
      sent: string[];
      closed: boolean;
      emit: (t: string, ev: unknown) => void;
    }>("mockSock");
    const wsEvents: string[] = [];
    const handle = connectTerminalWs({
      sessionId: "trm_ws",
      workspaceId: "ws_1",
      token: "tok_1",
      cols: 80,
      rows: 24,
      createWebSocket: () => {
        const listeners = new Map<string, Set<(ev: unknown) => void>>();
        const sent: string[] = [];
        const sock = {
          readyState: 1,
          sent,
          closed: false,
          addEventListener: (t: string, cb: (ev: unknown) => void) => {
            let s = listeners.get(t);
            if (!s) {
              s = new Set();
              listeners.set(t, s);
            }
            s.add(cb);
          },
          send: (d: string) => sent.push(d),
          close: () => {
            sock.closed = true;
          },
          emit: (t: string, ev: unknown) => {
            for (const cb of listeners.get(t) ?? []) cb(ev);
          },
        };
        mockSock.set(sock);
        return sock as unknown as WebSocket;
      },
      onReplay: (s) => wsEvents.push(`replay:${s.id}`),
      onOutput: (seq) => wsEvents.push(`out:${seq}`),
      onResized: (c, r) => wsEvents.push(`resized:${c}x${r}`),
      onExit: (code) => wsEvents.push(`exit:${code}`),
      onError: (msg) => wsEvents.push(`err:${msg}`),
      onConnectionState: (st) => wsEvents.push(`conn:${st}`),
    });

    const s1 = mockSock.get();
    s1.emit("open", {});
    expect(handle.sendRename("New Title")).toBe(true);
    expect(JSON.parse(s1.sent[0] ?? "{}")).toEqual({ type: "rename", title: "New Title" });
    s1.emit("message", {
      data: JSON.stringify({
        type: "ready",
        session: {
          id: "trm_ws",
          orgId: "org_1",
          workspaceId: "ws_1",
          title: "Ready",
          shell: "/bin/sh",
          cwd: "/repo",
          status: "running",
          cols: 80,
          rows: 24,
          exitCode: null,
          createdAt: 1,
          updatedAt: 1,
          lastActiveAt: 1,
          exitedAt: null,
          latestSeq: 0,
        },
        historyTruncated: false,
      }),
    });
    s1.emit("message", { data: "{not-json" });
    s1.emit("close", { code: 1008 });
    expect(wsEvents).toContain("replay:trm_ws");
    expect(wsEvents).toContain("err:Malformed terminal frame");
    expect(wsEvents).toContain("conn:closed");
    handle.close();

    // 2. TerminalPane fixes: no double paste on keyup/keypress, delayed WS open resize sync, light-mode bg
    webCore.useLayoutStore.getState().setTheme("light");

    let clipboardReads = 0;
    const clipboardWrites: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          clipboardWrites.push(text);
        },
        readText: async () => {
          clipboardReads += 1;
          return "once\n";
        },
      },
    });

    const paneSent: Array<Record<string, unknown>> = [];
    const paneKeyHandler = capture<(e: KeyboardEvent) => boolean>("paneKeyHandler");
    const paneWs = capture<{
      readyState: number;
      emit: (type: string, ev: unknown) => void;
    }>("paneWs");
    let paneFitCount = 0;
    const httpResizes: unknown[] = [];
    const failedRenames: unknown[] = [];
    let createCalls = 0;

    class MockPaneXterm {
      cols = 0;
      rows = 0;
      options: Record<string, unknown> = {};
      loadAddon() {}
      open() {}
      focus() {}
      write() {}
      writeln() {}
      onData() {
        return { dispose: () => {} };
      }
      onBinary(cb: (d: string) => void) {
        cb("\x41");
        return { dispose: () => {} };
      }
      attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
        paneKeyHandler.set(fn);
      }
      hasSelection() {
        return true;
      }
      getSelection() {
        return "copied-text";
      }
      dispose() {}
    }

    const mockTerm = new MockPaneXterm();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/projects/prj_1/workspace")) {
        return Response.json({
          workspace: { id: "ws_1", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      if (url.pathname.endsWith("/workspaces/ws_1/sessions") && method === "GET") {
        return Response.json({
          workspaceId: "ws_1",
          sessions: [
            {
              id: "trm_pane",
              orgId: "org_1",
              workspaceId: "ws_1",
              title: "Pane Shell",
              shell: "/bin/sh",
              cwd: "/repo",
              status: "running",
              cols: 80,
              rows: 24,
              exitCode: null,
              createdAt: 1,
              updatedAt: 1,
              lastActiveAt: 1,
              exitedAt: null,
              latestSeq: 0,
            },
          ],
        });
      }
      if (url.pathname.endsWith("/workspaces/ws_1/sessions") && method === "POST") {
        createCalls += 1;
        if (createCalls === 1) {
          return Response.json(
            {
              session: {
                id: "trm_cmd",
                orgId: "org_1",
                workspaceId: "ws_1",
                title: "Cmd",
                shell: "/bin/sh",
                cwd: "/repo",
                status: "running",
                cols: 80,
                rows: 24,
                exitCode: null,
                createdAt: 1,
                updatedAt: 1,
                lastActiveAt: 1,
                exitedAt: null,
                latestSeq: 0,
              },
            },
            { status: 201 },
          );
        }
        return new Response("boom", { status: 500 });
      }
      if (url.pathname.endsWith("/resize") && method === "POST") {
        httpResizes.push(JSON.parse(String(init?.body)));
        return Response.json({
          session: {
            id: "trm_pane",
            orgId: "org_1",
            workspaceId: "ws_1",
            title: "Pane Shell",
            shell: "/bin/sh",
            cwd: "/repo",
            status: "running",
            cols: 111,
            rows: 33,
            exitCode: null,
            createdAt: 1,
            updatedAt: 2,
            lastActiveAt: 2,
            exitedAt: null,
            latestSeq: 0,
          },
        });
      }
      if (method === "PATCH" && url.pathname.endsWith("/sessions/trm_pane")) {
        failedRenames.push(JSON.parse(String(init?.body)));
      }
      return new Response("boom", { status: 500 });
    }) as typeof fetch;

    const view = rtl.render(
      <xtermCtx.XtermTestProvider
        createTerminal={() => mockTerm as never}
        createFitAddon={() => ({
          fit: () => {
            paneFitCount += 1;
            mockTerm.cols = 132;
            mockTerm.rows = 42;
          },
        })}
        createWebSocket={() => {
          const listeners = new Map<string, Set<(ev: unknown) => void>>();
          const ws = {
            readyState: 0,
            addEventListener: (t: string, cb: (ev: unknown) => void) => {
              let s = listeners.get(t);
              if (!s) {
                s = new Set();
                listeners.set(t, s);
              }
              s.add(cb);
            },
            send: (raw: string) => paneSent.push(JSON.parse(raw) as Record<string, unknown>),
            close: () => {
              ws.readyState = 3;
            },
            emit: (t: string, ev: unknown) => {
              for (const cb of listeners.get(t) ?? []) cb(ev);
            },
          };
          paneWs.set(ws);
          return ws as unknown as WebSocket;
        }}
      >
        <termMod.TerminalView token="tok_1" orgId="org_1" projectId="prj_1" />
      </xtermCtx.XtermTestProvider>,
    );

    const outputEl = await rtl.waitFor(() => view.getByTestId("terminal-output"));
    await rtl.waitFor(() => expect(paneFitCount).toBeGreaterThanOrEqual(1));
    // WS is still CONNECTING (readyState = 0), so no resize should be marked sent yet
    expect(paneSent.filter((f) => f.type === "resize")).toEqual([]);
    // Light theme background applied to container instead of hardcoded dark
    expect(outputEl.style.backgroundColor).toMatch(/(#f8fafc|rgb\(248,\s*250,\s*252\))/i);

    // WS opens -> fitAndSync runs automatically and delivers initial resize
    paneWs.get().readyState = 1;
    paneWs.get().emit("open", {});
    await rtl.waitFor(() =>
      expect(paneSent).toContainEqual({ type: "resize", cols: 132, rows: 42 }),
    );

    // Ctrl+Shift+V only pastes on keydown (keypress and keyup are ignored)
    expect(
      paneKeyHandler.get()(
        new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(
      paneKeyHandler.get()(
        new KeyboardEvent("keypress", { key: "V", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(true);
    expect(
      paneKeyHandler.get()(new KeyboardEvent("keyup", { key: "V", ctrlKey: true, shiftKey: true })),
    ).toBe(true);
    await rtl.waitFor(() => expect(clipboardReads).toBe(1));
    await Bun.sleep(20);
    expect(clipboardReads).toBe(1);

    // Ctrl+Shift+C copies only on keydown
    expect(
      paneKeyHandler.get()(new KeyboardEvent("keyup", { key: "C", ctrlKey: true, shiftKey: true })),
    ).toBe(true);
    expect(clipboardWrites).toEqual([]);
    expect(
      paneKeyHandler.get()(
        new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(clipboardWrites).toEqual(["copied-text"]);

    // When WS is closed, Resize button falls back to HTTP resize
    paneWs.get().readyState = 3;
    rtl.fireEvent.change(view.getByLabelText("Terminal cols"), { target: { value: "111" } });
    rtl.fireEvent.change(view.getByLabelText("Terminal rows"), { target: { value: "33" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Resize" }));
    await rtl.waitFor(() => expect(httpResizes).toEqual([{ cols: 111, rows: 33 }]));

    // + New Terminal error branch & rename error/cancel branch
    webCore.emitWebAction("terminal:open", {
      workspaceId: "ws_1",
      command: "echo hi",
      title: "Cmd",
    });
    await rtl.waitFor(() => expect(view.getByTestId("terminal-tab-trm_cmd")).toBeDefined());
    paneWs.get().readyState = 1;
    paneWs.get().emit("message", {
      data: JSON.stringify({
        type: "replay",
        session: {
          id: "trm_cmd",
          orgId: "org_1",
          workspaceId: "ws_1",
          title: "Cmd",
          shell: "/bin/sh",
          cwd: "/repo",
          status: "running",
          cols: 80,
          rows: 24,
          exitCode: null,
          createdAt: 1,
          updatedAt: 1,
          lastActiveAt: 1,
          exitedAt: null,
          latestSeq: 0,
        },
        historyTruncated: false,
        history: [],
      }),
    });
    await rtl.waitFor(() =>
      expect(paneSent).toContainEqual({ type: "input", data: "echo hi\n", encoding: "utf8" }),
    );

    rtl.fireEvent.click(view.getByRole("button", { name: "+ New Terminal" }));
    await rtl.waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain("Failed to create terminal (500)"),
    );
    rtl.fireEvent.click(view.getByRole("button", { name: "Rename Pane Shell" }));
    const renameField = await rtl.waitFor(() => view.getByLabelText("Name"));
    rtl.fireEvent.change(renameField, { target: { value: "Bad Rename" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() =>
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        "Failed to rename terminal (500)",
      ),
    );
    expect(failedRenames).toEqual([{ title: "Bad Rename" }]);
    rtl.fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    await rtl.waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain("Failed to rename terminal (500)"),
    );

    view.unmount();

    // Workspace resolve 500 error & sessions list 500 error branches
    globalThis.fetch = stubFetch(async () => new Response("fail", { status: 500 }));
    const wsErrView = rtl.render(<termMod.TerminalView token="tok_1" projectId="prj_err" />);
    await rtl.waitFor(() =>
      expect(wsErrView.getByRole("alert").textContent).toContain(
        "Failed to resolve workspace (500)",
      ),
    );
    wsErrView.unmount();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/workspace")) {
        return Response.json({
          workspace: { id: "ws_err", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      return new Response("fail", { status: 500 });
    }) as typeof fetch;
    const sessErrView = rtl.render(<termMod.TerminalView token="tok_1" projectId="prj_err2" />);
    await rtl.waitFor(() =>
      expect(sessErrView.getByRole("alert").textContent).toContain(
        "Failed to load terminals (500)",
      ),
    );
    sessErrView.unmount();
  });

  test("split-pane TerminalView supports Split button, context menu split, per-pane switch, and compact on close", async () => {
    const xtermCtx = await import("../src/web/xtermContext.tsx");
    const termMod = await import("../src/web/index.ts");
    const sess1 = {
      id: "trm_s1",
      orgId: "org_1",
      workspaceId: "ws_split",
      title: "Shell 1",
      shell: "/bin/sh",
      cwd: "/repo",
      status: "running" as const,
      cols: 80,
      rows: 24,
      exitCode: null,
      createdAt: 1,
      updatedAt: 1,
      lastActiveAt: 1,
      exitedAt: null,
      latestSeq: 0,
    };
    const sess2 = { ...sess1, id: "trm_s2", title: "Shell 2", createdAt: 2, updatedAt: 2 };
    let sessionList = [sess1];
    let createdSeq = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/workspace")) {
        return Response.json({
          workspace: { id: "ws_split", orgId: "org_1", name: "Repo", path: "/repo" },
        });
      }
      if (url.pathname.endsWith("/sessions") && method === "GET") {
        return Response.json({ sessions: sessionList });
      }
      if (url.pathname.endsWith("/sessions") && method === "POST") {
        createdSeq += 1;
        const created = createdSeq === 1 ? sess2 : { ...sess1, id: `trm_s${createdSeq + 1}` };
        sessionList = [...sessionList, created];
        return Response.json({ session: created }, { status: 201 });
      }
      if (url.pathname.includes("/sessions/") && method === "DELETE") {
        const sid = url.pathname.split("/").pop() ?? "";
        sessionList = sessionList.filter((s) => s.id !== sid);
        return Response.json({ deleted: true });
      }
      return Response.json({});
    }) as typeof fetch;

    class MockSplitWs {
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      send() {}
      close() {}
    }

    class MockSplitXterm {
      cols = 80;
      rows = 24;
      options: Record<string, unknown> = {};
      loadAddon() {}
      open() {}
      focus() {}
      write() {}
      writeln() {}
      getSelection() {
        return "";
      }
      onData() {
        return { dispose() {} };
      }
      onBinary() {
        return { dispose() {} };
      }
      attachCustomKeyEventHandler() {}
      dispose() {}
    }

    const view = rtl.render(
      <xtermCtx.XtermTestProvider
        createTerminal={() => new MockSplitXterm() as never}
        createFitAddon={() => ({ fit: () => {} })}
        createWebSocket={() => new MockSplitWs() as unknown as WebSocket}
      >
        <termMod.TerminalView token="tok_1" projectId="prj_split" />
      </xtermCtx.XtermTestProvider>,
    );

    await rtl.waitFor(() => expect(view.getByText("Shell 1")).toBeDefined());
    expect(view.queryAllByTestId("terminal-pane-group")).toHaveLength(0);
    // Mobile quick-key bar is rendered for active running session
    expect(view.getByTestId("terminal-mobile-keys")).toBeDefined();
    expect(view.getByRole("button", { name: "Send Escape" })).toBeDefined();
    expect(view.getByRole("button", { name: "Send Tab" })).toBeDefined();

    // Clicking Split with 1 session creates Shell 2 directly into the right pane
    rtl.fireEvent.click(view.getByRole("button", { name: "Split terminal" }));
    await rtl.waitFor(() => expect(view.queryAllByTestId("terminal-pane-group")).toHaveLength(2));
    expect(view.getByText("Shell 2")).toBeDefined();

    // Right-click a tab in pane to open split context menu & split left
    const shell2Tabs = view.getAllByText("Shell 2");
    rtl.fireEvent.contextMenu(shell2Tabs[0] as HTMLElement);
    const splitLeftBtn = await rtl.waitFor(() =>
      view.getByRole("menuitem", { name: "Split left" }),
    );
    rtl.fireEvent.click(splitLeftBtn);
    expect(view.queryAllByTestId("terminal-pane-group")).toHaveLength(2);

    // Close Shell 2 -> compacts back to single pane (only Shell 1 remains)
    rtl.fireEvent.click(view.getByRole("button", { name: "Close Shell 2" }));
    await rtl.waitFor(() => expect(view.queryAllByTestId("terminal-pane-group")).toHaveLength(0));
    expect(view.getByText("Shell 1")).toBeDefined();
    view.unmount();
  });
});
