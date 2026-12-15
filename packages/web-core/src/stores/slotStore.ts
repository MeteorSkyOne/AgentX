import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { create } from "zustand";
import { ALL_UI_SLOT_IDS, type UiSlotEntry } from "./slotTypes.ts";

export type { UiSlotEntry } from "./slotTypes.ts";

export type WorkspaceFileFetcher = (workspaceId: string, path: string) => Promise<Blob>;

export interface WorkspaceBrowserProps {
  token?: string | null;
  workspaceId: string;
  workspacePath?: string;
  initialPath?: string;
  compact?: boolean;
}

export type WorkspaceBrowserComponent = ComponentType<WorkspaceBrowserProps>;

export interface SlotState {
  rawSlots: Record<UiSlotId, UiSlotEntry[]>;
  inactivePluginIds: ReadonlySet<string>;
  slots: Record<UiSlotId, UiSlotEntry[]>;
  badges: Record<string, number | string>;
  workspaceFileFetcher: WorkspaceFileFetcher | null;
  workspaceBrowser: WorkspaceBrowserComponent | null;
  register(slotId: UiSlotId, entry: UiSlotEntry): Disposer;
  registerWorkspaceFileFetcher(fetcher: WorkspaceFileFetcher): Disposer;
  registerWorkspaceBrowser(component: WorkspaceBrowserComponent): Disposer;
  unregisterPlugin(pluginId: string): void;
  setInactivePluginIds(pluginIds: Iterable<string>): void;
  setBadge(key: string, value: number | string | undefined): void;
  getSlot(slotId: UiSlotId): UiSlotEntry[];
  clear(): void;
}

function emptySlots(): Record<UiSlotId, UiSlotEntry[]> {
  const result = {} as Record<UiSlotId, UiSlotEntry[]>;
  for (const slotId of ALL_UI_SLOT_IDS) {
    result[slotId] = [];
  }
  return result;
}

function filterVisibleSlots(
  rawSlots: Record<UiSlotId, UiSlotEntry[]>,
  inactivePluginIds: ReadonlySet<string>,
): Record<UiSlotId, UiSlotEntry[]> {
  if (inactivePluginIds.size === 0) {
    return { ...rawSlots };
  }
  const filtered = emptySlots();
  for (const key of ALL_UI_SLOT_IDS) {
    filtered[key] = rawSlots[key].filter((item) => !inactivePluginIds.has(item.pluginId));
  }
  return filtered;
}

export const useSlotStore = create<SlotState>((set, get) => ({
  rawSlots: emptySlots(),
  inactivePluginIds: new Set<string>(),
  slots: emptySlots(),
  badges: {},
  workspaceFileFetcher: null,
  workspaceBrowser: null,
  register(slotId, entry) {
    set((state) => {
      const current = state.rawSlots[slotId].filter(
        (item) => !(item.pluginId === entry.pluginId && item.id === entry.id),
      );
      const nextList = [...current, entry].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
      const nextRaw = { ...state.rawSlots, [slotId]: nextList };
      return {
        rawSlots: nextRaw,
        slots: filterVisibleSlots(nextRaw, state.inactivePluginIds),
      };
    });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set((state) => {
        const nextRaw = {
          ...state.rawSlots,
          [slotId]: state.rawSlots[slotId].filter(
            (item) => !(item.pluginId === entry.pluginId && item.id === entry.id),
          ),
        };
        return {
          rawSlots: nextRaw,
          slots: filterVisibleSlots(nextRaw, state.inactivePluginIds),
        };
      });
    };
  },
  registerWorkspaceFileFetcher(fetcher) {
    set({ workspaceFileFetcher: fetcher });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set((state) =>
        state.workspaceFileFetcher === fetcher ? { workspaceFileFetcher: null } : state,
      );
    };
  },
  registerWorkspaceBrowser(component) {
    set({ workspaceBrowser: component });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set((state) => (state.workspaceBrowser === component ? { workspaceBrowser: null } : state));
    };
  },
  unregisterPlugin(pluginId) {
    set((state) => {
      const nextRaw = { ...state.rawSlots };
      for (const key of ALL_UI_SLOT_IDS) {
        nextRaw[key] = nextRaw[key].filter((item) => item.pluginId !== pluginId);
      }
      return {
        rawSlots: nextRaw,
        slots: filterVisibleSlots(nextRaw, state.inactivePluginIds),
      };
    });
  },
  setInactivePluginIds(pluginIds) {
    const nextInactive = new Set(pluginIds);
    set((state) => {
      if (
        nextInactive.size === state.inactivePluginIds.size &&
        Array.from(nextInactive).every((id) => state.inactivePluginIds.has(id))
      ) {
        return state;
      }
      return {
        inactivePluginIds: nextInactive,
        slots: filterVisibleSlots(state.rawSlots, nextInactive),
      };
    });
  },
  setBadge(key, value) {
    set((state) => {
      const nextBadges = { ...state.badges };
      if (value === undefined) {
        delete nextBadges[key];
      } else {
        nextBadges[key] = value;
      }
      return { badges: nextBadges };
    });
  },
  getSlot(slotId) {
    return get().slots[slotId];
  },
  clear: () =>
    set({
      rawSlots: emptySlots(),
      inactivePluginIds: new Set<string>(),
      slots: emptySlots(),
      badges: {},
      workspaceFileFetcher: null,
      workspaceBrowser: null,
    }),
}));
