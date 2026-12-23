import { useLayoutStore } from "@agentx/web-core";
import { Button, cn, copyTextToClipboard, Input } from "@agentx/web-core/ui";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type MutableRefObject, useEffect, useRef, useState } from "react";
import type { TerminalSessionSummary } from "../schema.ts";
import { terminalTheme } from "./theme.ts";
import {
  base64ToBytes,
  bytesToBase64,
  connectTerminalWs,
  type TerminalConnState,
  type TerminalWsConnectionHandle,
} from "./wsClient.ts";
import { useXtermTestOverrides, type XtermLike } from "./xtermContext.tsx";

export interface TerminalPaneControls {
  sendCtrlC: () => void;
  sendInput: (data: string) => void;
  sendResize: (cols: number, rows: number) => void;
}

export interface TerminalPaneProps {
  workspaceId: string;
  token: string;
  session: TerminalSessionSummary;
  colsInput: string;
  rowsInput: string;
  compact?: boolean;
  hideToolbar?: boolean;
  initialCommand?: string;
  controlsRef?: MutableRefObject<TerminalPaneControls | null>;
  onConnStateChange?: (state: TerminalConnState) => void;
  onColsChange: (val: string) => void;
  onRowsChange: (val: string) => void;
  onSessionUpdate: (session: TerminalSessionSummary) => void;
  onResized: (cols: number, rows: number) => void;
  onExit: (exitCode: number | null, error?: string) => void;
  onError: (msg: string) => void;
  onHttpResize: (cols: number, rows: number) => void;
  onInitialCommandSent?: () => void;
}

export function TerminalPane({
  workspaceId,
  token,
  session,
  colsInput,
  rowsInput,
  compact = false,
  hideToolbar = false,
  initialCommand,
  controlsRef,
  onConnStateChange,
  onColsChange,
  onRowsChange,
  onSessionUpdate,
  onResized,
  onExit,
  onError,
  onHttpResize,
  onInitialCommandSent,
}: TerminalPaneProps) {
  const theme = useLayoutStore((s) => s.theme);
  const overrides = useXtermTestOverrides();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XtermLike | null>(null);
  const wsRef = useRef<TerminalWsConnectionHandle | null>(null);
  const [connState, setConnState] = useState<TerminalConnState>("connecting");

  const callbacksRef = useRef({
    onConnStateChange,
    onSessionUpdate,
    onResized,
    onExit,
    onError,
    onColsChange,
    onRowsChange,
    onHttpResize,
    onInitialCommandSent,
  });
  callbacksRef.current = {
    onConnStateChange,
    onSessionUpdate,
    onResized,
    onExit,
    onError,
    onColsChange,
    onRowsChange,
    onHttpResize,
    onInitialCommandSent,
  };
  const controlsTargetRef = useRef(controlsRef);
  controlsTargetRef.current = controlsRef;
  const initialCmdRef = useRef(initialCommand);
  initialCmdRef.current = initialCommand;
  const initialColsRef = useRef(session.cols);
  const initialRowsRef = useRef(session.rows);
  const initialThemeRef = useRef(theme);
  initialColsRef.current = session.cols;
  initialRowsRef.current = session.rows;

  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = terminalTheme(theme);
    }
  }, [theme]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialTheme = terminalTheme(initialThemeRef.current);
    const term: XtermLike = overrides?.createTerminal
      ? overrides.createTerminal({
          cursorBlink: true,
          fontSize: 13,
          scrollback: 10000,
          theme: initialTheme,
        })
      : (new XTerm({
          cursorBlink: true,
          convertEol: false,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: 13,
          scrollback: 10000,
          scrollOnEraseInDisplay: true,
          macOptionClickForcesSelection: true,
          theme: initialTheme,
        }) as unknown as XtermLike);

    const fitAddon = overrides?.createFitAddon ? overrides.createFitAddon() : new FitAddon();

    terminalRef.current = term;
    term.loadAddon(fitAddon);
    term.open(container);
    term.focus();

    let lastSentCols = 0;
    let lastSentRows = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let triggerFitAndSync: ((forceReset?: boolean) => void) | null = null;

    setConnState("connecting");
    callbacksRef.current.onConnStateChange?.("connecting");

    const wsHandle = connectTerminalWs({
      sessionId: session.id,
      workspaceId,
      token,
      cols: initialColsRef.current,
      rows: initialRowsRef.current,
      createWebSocket: overrides?.createWebSocket,
      onConnectionState: (state) => {
        setConnState(state);
        callbacksRef.current.onConnStateChange?.(state);
        if (state === "connected") {
          triggerFitAndSync?.(true);
        }
      },
      onReplay: (sess, truncated, history) => {
        callbacksRef.current.onSessionUpdate(sess);
        callbacksRef.current.onColsChange(String(sess.cols));
        callbacksRef.current.onRowsChange(String(sess.rows));
        if (truncated) {
          term.writeln("\r\n\x1b[33m[terminal history truncated]\x1b[0m");
        }
        for (const h of history) {
          term.write(base64ToBytes(h.data));
        }
        const pendingCmd = initialCmdRef.current;
        if (pendingCmd && sess.status === "running") {
          initialCmdRef.current = undefined;
          wsHandle.sendInput(pendingCmd.endsWith("\n") ? pendingCmd : `${pendingCmd}\n`, "utf8");
          callbacksRef.current.onInitialCommandSent?.();
        }
      },
      onOutput: (_seq, bytes) => {
        term.write(bytes);
      },
      onResized: (cols, rows) => {
        callbacksRef.current.onColsChange(String(cols));
        callbacksRef.current.onRowsChange(String(rows));
        callbacksRef.current.onResized(cols, rows);
      },
      onExit: (exitCode, error) => {
        callbacksRef.current.onExit(exitCode, error);
        const label =
          error ?? (typeof exitCode === "number" ? `exited with status ${exitCode}` : "exited");
        term.writeln(`\r\n\x1b[90m[terminal ${label}]\x1b[0m`);
      },
      onError: (msg) => {
        callbacksRef.current.onError(msg);
      },
    });
    wsRef.current = wsHandle;
    if (controlsTargetRef.current) {
      controlsTargetRef.current.current = {
        sendCtrlC: () => {
          wsHandle.sendInput("\x03", "utf8");
        },
        sendInput: (data) => {
          wsHandle.sendInput(data, "utf8");
        },
        sendResize: (cols, rows) => {
          if (!wsHandle.sendResize(cols, rows)) {
            callbacksRef.current.onHttpResize(cols, rows);
          }
        },
      };
    }

    const fitAndSync = (forceReset = false) => {
      if (forceReset) {
        lastSentCols = 0;
        lastSentRows = 0;
      }
      try {
        fitAddon.fit();
        if (
          term.cols > 0 &&
          term.rows > 0 &&
          (term.cols !== lastSentCols || term.rows !== lastSentRows)
        ) {
          if (wsHandle.sendResize(term.cols, term.rows)) {
            lastSentCols = term.cols;
            lastSentRows = term.rows;
          }
        }
      } catch {
        // Container not measurable yet.
      }
    };
    triggerFitAndSync = fitAndSync;
    fitAndSync();

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (resizeTimer !== null) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
              resizeTimer = null;
              fitAndSync();
            }, 50);
          })
        : null;
    observer?.observe(container);

    const dataSub = term.onData((data) => {
      wsHandle.sendInput(bytesToBase64(new TextEncoder().encode(data)), "base64");
    });
    const binarySub = term.onBinary((data) => {
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
      wsHandle.sendInput(bytesToBase64(bytes), "base64");
    });

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const isCtrlShift = event.ctrlKey && event.shiftKey && !event.altKey;
      if (isCtrlShift && event.key.toLowerCase() === "c") {
        const selected = term.getSelection();
        if (selected) void copyTextToClipboard(selected).catch(() => {});
        return false;
      }
      if (isCtrlShift && event.key.toLowerCase() === "v") {
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) wsHandle.sendInput(text, "utf8");
          })
          .catch(() => {});
        return false;
      }
      return true;
    });

    return () => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      observer?.disconnect();
      dataSub.dispose();
      binarySub.dispose();
      wsHandle.close();
      wsRef.current = null;
      if (controlsTargetRef.current) controlsTargetRef.current.current = null;
      term.dispose();
      terminalRef.current = null;
    };
  }, [session.id, workspaceId, token, overrides]);

  const disabled = session.status !== "running";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!hideToolbar ? (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-sidebar px-2 text-xs text-muted-foreground">
          <span
            data-testid="terminal-status"
            className="rounded-full border border-border bg-background/60 px-2 py-0.5 font-mono text-[10px] font-semibold"
          >
            {session.status === "exited" ? `exited (${session.exitCode ?? "?"})` : connState}
          </span>
          {!compact ? (
            <>
              <label htmlFor="terminal-cols-input" className="flex items-center gap-1 text-[11px]">
                <span>Cols</span>
                <Input
                  id="terminal-cols-input"
                  aria-label="Terminal cols"
                  value={colsInput}
                  onChange={(e) => onColsChange(e.target.value)}
                  className="h-6 w-14 px-1.5 text-[11px]"
                />
              </label>
              <label htmlFor="terminal-rows-input" className="flex items-center gap-1 text-[11px]">
                <span>Rows</span>
                <Input
                  id="terminal-rows-input"
                  aria-label="Terminal rows"
                  value={rowsInput}
                  onChange={(e) => onRowsChange(e.target.value)}
                  className="h-6 w-14 px-1.5 text-[11px]"
                />
              </label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={disabled}
                onClick={() => {
                  const cols = Number.parseInt(colsInput, 10);
                  const rows = Number.parseInt(rowsInput, 10);
                  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
                  if (!wsRef.current?.sendResize(cols, rows)) {
                    onHttpResize(cols, rows);
                  }
                }}
              >
                Resize
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 px-2 text-[11px]"
            disabled={disabled}
            onClick={() => {
              wsRef.current?.sendInput("\x03", "utf8");
            }}
          >
            Ctrl+C
          </Button>
        </div>
      ) : null}

      <section
        ref={containerRef}
        data-testid="terminal-output"
        aria-label={`Terminal ${session.title}`}
        style={{ backgroundColor: terminalTheme(theme).background }}
        // FitAddon reads the computed height. Exclude padding so the last row fits.
        className={cn(
          "min-h-0 flex-1 overflow-hidden max-md:box-content",
          compact ? "p-1" : "p-1.5",
        )}
      />
    </div>
  );
}
