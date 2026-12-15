import { create } from "zustand";

export type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "agentx.theme";

export function readInitialTheme(): ThemeMode {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (stored === "light" || stored === "dark") {
        return stored;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return "dark";
}

function syncThemeToDom(theme: ThemeMode): void {
  try {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.documentElement.style.colorScheme = theme;
    }
  } catch {
    // Ignore DOM sync errors
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {
    // Ignore storage write errors
  }
}

export interface LayoutState {
  theme: ThemeMode;
  rightPanelId: string | null;
  sidebarOpen: boolean;
  bottomDockId: string | null;
  activeOverlayId: string | null;
  commandPaletteOpen: boolean;
  sidebarWidth: number;
  rightPanelWidth: number;
  bottomDockHeight: number;
  setTheme(theme: ThemeMode): void;
  toggleTheme(): void;
  setRightPanel(panelId: string | null): void;
  setSidebarOpen(open: boolean): void;
  setBottomDock(dockId: string | null): void;
  setActiveOverlay(overlayId: string | null): void;
  setCommandPaletteOpen(open: boolean): void;
  toggleCommandPalette(): void;
  setSidebarWidth(width: number): void;
  setRightPanelWidth(width: number): void;
  setBottomDockHeight(height: number): void;
  reset(): void;
}

const DEFAULT_SIDEBAR_WIDTH = 280;
const DEFAULT_RIGHT_PANEL_WIDTH = 360;
const DEFAULT_BOTTOM_DOCK_HEIGHT = 260;

export const useLayoutStore = create<LayoutState>((set) => ({
  theme: readInitialTheme(),
  rightPanelId: null,
  sidebarOpen: true,
  bottomDockId: null,
  activeOverlayId: null,
  commandPaletteOpen: false,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  rightPanelWidth: DEFAULT_RIGHT_PANEL_WIDTH,
  bottomDockHeight: DEFAULT_BOTTOM_DOCK_HEIGHT,
  setTheme: (theme) => {
    syncThemeToDom(theme);
    set({ theme });
  },
  toggleTheme: () =>
    set((state) => {
      const next: ThemeMode = state.theme === "light" ? "dark" : "light";
      syncThemeToDom(next);
      return { theme: next };
    }),
  setRightPanel: (rightPanelId) => set({ rightPanelId }),
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  setBottomDock: (bottomDockId) => set({ bottomDockId }),
  setActiveOverlay: (activeOverlayId) => set({ activeOverlayId }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  toggleCommandPalette: () => set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),
  setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
  setRightPanelWidth: (rightPanelWidth) => set({ rightPanelWidth }),
  setBottomDockHeight: (bottomDockHeight) => set({ bottomDockHeight }),
  reset: () => {
    syncThemeToDom("dark");
    set({
      theme: "dark",
      rightPanelId: null,
      sidebarOpen: true,
      bottomDockId: null,
      activeOverlayId: null,
      commandPaletteOpen: false,
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      rightPanelWidth: DEFAULT_RIGHT_PANEL_WIDTH,
      bottomDockHeight: DEFAULT_BOTTOM_DOCK_HEIGHT,
    });
  },
}));
