import { beforeAll, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let layoutMod: typeof import("../src/stores/layoutStore.ts");
let prefsMod: typeof import("../src/stores/preferencesStore.ts");

beforeAll(async () => {
  layoutMod = await import("../src/stores/layoutStore.ts");
  prefsMod = await import("../src/stores/preferencesStore.ts");
});

describe("layoutStore & preferencesStore (TDD)", () => {
  test("layoutStore defaults theme to dark and syncs agentx.theme + DOM .dark class", () => {
    layoutMod.useLayoutStore.getState().reset();
    expect(layoutMod.useLayoutStore.getState().theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(localStorage.getItem("agentx.theme")).toBe("dark");

    layoutMod.useLayoutStore.getState().toggleTheme();
    expect(layoutMod.useLayoutStore.getState().theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(localStorage.getItem("agentx.theme")).toBe("light");

    layoutMod.useLayoutStore.getState().setTheme("dark");
    expect(layoutMod.useLayoutStore.getState().theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    localStorage.setItem("agentx.theme", "light");
    expect(layoutMod.readInitialTheme()).toBe("light");
    localStorage.setItem("agentx.theme", "dark");
    expect(layoutMod.readInitialTheme()).toBe("dark");
  });

  test("layoutStore manages docks, overlays, command palette, and panel dimensions", () => {
    const store = layoutMod.useLayoutStore.getState();
    store.reset();

    expect(layoutMod.useLayoutStore.getState().bottomDockId).toBeNull();
    expect(layoutMod.useLayoutStore.getState().activeOverlayId).toBeNull();
    expect(layoutMod.useLayoutStore.getState().commandPaletteOpen).toBe(false);

    store.setBottomDock("terminal");
    expect(layoutMod.useLayoutStore.getState().bottomDockId).toBe("terminal");

    store.setActiveOverlay("workspace-files");
    expect(layoutMod.useLayoutStore.getState().activeOverlayId).toBe("workspace-files");

    store.toggleCommandPalette();
    expect(layoutMod.useLayoutStore.getState().commandPaletteOpen).toBe(true);
    store.setCommandPaletteOpen(false);
    expect(layoutMod.useLayoutStore.getState().commandPaletteOpen).toBe(false);

    store.setSidebarWidth(320);
    store.setRightPanelWidth(420);
    store.setBottomDockHeight(280);
    store.setRightPanel("members");
    store.setSidebarOpen(false);
    expect(layoutMod.useLayoutStore.getState().sidebarWidth).toBe(320);
    expect(layoutMod.useLayoutStore.getState().rightPanelWidth).toBe(420);
    expect(layoutMod.useLayoutStore.getState().bottomDockHeight).toBe(280);
    expect(layoutMod.useLayoutStore.getState().rightPanelId).toBe("members");
    expect(layoutMod.useLayoutStore.getState().sidebarOpen).toBe(false);
  });

  test("preferencesStore defaults and updates user preferences cleanly", () => {
    const store = prefsMod.usePreferencesStore.getState();
    store.reset();

    expect(prefsMod.usePreferencesStore.getState().preferences).toEqual({
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
      density: "comfortable",
    });

    store.updatePreferences({ showTtft: false, density: "compact", theme: "light" });
    expect(prefsMod.usePreferencesStore.getState().preferences).toEqual({
      showTtft: false,
      showTps: true,
      hideAvatars: false,
      theme: "light",
      density: "compact",
    });
    expect(layoutMod.useLayoutStore.getState().theme).toBe("light");

    store.setPreferences({
      showTtft: true,
      showTps: false,
      hideAvatars: true,
      theme: "dark",
      density: "comfortable",
    });
    expect(prefsMod.usePreferencesStore.getState().preferences.showTps).toBe(false);
    expect(prefsMod.usePreferencesStore.getState().preferences.hideAvatars).toBe(true);
    expect(layoutMod.useLayoutStore.getState().theme).toBe("dark");

    store.updatePreferences({ theme: "system" });
    expect(layoutMod.useLayoutStore.getState().theme).toBe("light");
  });
});
