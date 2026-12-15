import type { UserPreferences } from "@agentx/protocol";
import { create } from "zustand";
import { useLayoutStore } from "./layoutStore.ts";

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  showTtft: true,
  showTps: true,
  hideAvatars: false,
  theme: "dark",
  density: "comfortable",
};

function applyThemePreference(theme: UserPreferences["theme"]): void {
  if (theme === "light" || theme === "dark") {
    useLayoutStore.getState().setTheme(theme);
  } else if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    useLayoutStore.getState().setTheme(prefersDark ? "dark" : "light");
  }
}

function applyDensityPreference(density: UserPreferences["density"]): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.density = density;
  }
}

export interface PreferencesState {
  preferences: UserPreferences;
  setPreferences(preferences: UserPreferences): void;
  updatePreferences(patch: Partial<UserPreferences>): void;
  reset(): void;
}

export const usePreferencesStore = create<PreferencesState>((set) => ({
  preferences: { ...DEFAULT_USER_PREFERENCES },
  setPreferences: (preferences) => {
    const merged = { ...DEFAULT_USER_PREFERENCES, ...preferences };
    applyThemePreference(merged.theme);
    applyDensityPreference(merged.density);
    set({ preferences: merged });
  },
  updatePreferences: (patch) =>
    set((state) => {
      const next = { ...state.preferences, ...patch };
      if (patch.theme !== undefined) {
        applyThemePreference(next.theme);
      }
      if (patch.density !== undefined) {
        applyDensityPreference(next.density);
      }
      return { preferences: next };
    }),
  reset: () => {
    applyDensityPreference(DEFAULT_USER_PREFERENCES.density);
    set({ preferences: { ...DEFAULT_USER_PREFERENCES } });
  },
}));
