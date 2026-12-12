import { create } from "zustand";

export interface LayoutState {
  theme: "light" | "dark";
  rightPanelId: string | null;
  sidebarOpen: boolean;
  toggleTheme(): void;
  setRightPanel(panelId: string | null): void;
  setSidebarOpen(open: boolean): void;
}

export const useLayoutStore = create<LayoutState>((set) => ({
  theme: "light",
  rightPanelId: null,
  sidebarOpen: true,
  toggleTheme: () => set((s) => ({ theme: s.theme === "light" ? "dark" : "light" })),
  setRightPanel: (rightPanelId) => set({ rightPanelId }),
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
}));
