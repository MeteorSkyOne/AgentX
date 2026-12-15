import { createContext, type ReactNode, useContext } from "react";

export interface XtermLike {
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  loadAddon(addon: FitAddonLike): void;
  open(container: HTMLElement): void;
  focus(): void;
  write(data: string | Uint8Array): void;
  writeln(line: string): void;
  onData(cb: (data: string) => void): { dispose(): void };
  onBinary(cb: (data: string) => void): { dispose(): void };
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  hasSelection(): boolean;
  getSelection(): string;
  dispose(): void;
}

export interface FitAddonLike {
  fit(): void;
}

export interface XtermTestOverrides {
  createTerminal?: (opts: Record<string, unknown>) => XtermLike;
  createFitAddon?: () => FitAddonLike;
  createWebSocket?: (url: string) => WebSocket;
}

const XtermTestContext = createContext<XtermTestOverrides | null>(null);

export function XtermTestProvider({
  createTerminal,
  createFitAddon,
  createWebSocket,
  children,
}: XtermTestOverrides & { children: ReactNode }) {
  return (
    <XtermTestContext.Provider value={{ createTerminal, createFitAddon, createWebSocket }}>
      {children}
    </XtermTestContext.Provider>
  );
}

export function useXtermTestOverrides(): XtermTestOverrides | null {
  return useContext(XtermTestContext);
}
