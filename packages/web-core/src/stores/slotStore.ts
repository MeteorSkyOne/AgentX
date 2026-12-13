import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { create } from "zustand";

export interface UiSlotEntry {
  id: string;
  pluginId: string;
  label: string;
  order?: number;
  component: ComponentType<Record<string, unknown>>;
}

export interface SlotState {
  rawSlots: Record<UiSlotId, UiSlotEntry[]>;
  inactivePluginIds: ReadonlySet<string>;
  slots: Record<UiSlotId, UiSlotEntry[]>;
  register(slotId: UiSlotId, entry: UiSlotEntry): Disposer;
  unregisterPlugin(pluginId: string): void;
  setInactivePluginIds(pluginIds: Iterable<string>): void;
  getSlot(slotId: UiSlotId): UiSlotEntry[];
  clear(): void;
}

function emptySlots(): Record<UiSlotId, UiSlotEntry[]> {
  return {
    "nav.projectViews": [],
    "conversation.headerActions": [],
    "conversation.rightPanels": [],
    "composer.actions": [],
    "composer.banners": [],
    "message.renderers": [],
    "markdown.codeBlocks": [],
    "settings.sections": [],
  };
}

function filterVisibleSlots(
  rawSlots: Record<UiSlotId, UiSlotEntry[]>,
  inactivePluginIds: ReadonlySet<string>,
): Record<UiSlotId, UiSlotEntry[]> {
  if (inactivePluginIds.size === 0) {
    return { ...rawSlots };
  }
  const filtered = emptySlots();
  for (const key of Object.keys(rawSlots) as UiSlotId[]) {
    filtered[key] = rawSlots[key].filter((item) => !inactivePluginIds.has(item.pluginId));
  }
  return filtered;
}

export const useSlotStore = create<SlotState>((set, get) => ({
  rawSlots: emptySlots(),
  inactivePluginIds: new Set<string>(),
  slots: emptySlots(),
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
  unregisterPlugin(pluginId) {
    set((state) => {
      const nextRaw = { ...state.rawSlots };
      for (const key of Object.keys(nextRaw) as UiSlotId[]) {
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
  getSlot(slotId) {
    return get().slots[slotId];
  },
  clear: () =>
    set({
      rawSlots: emptySlots(),
      inactivePluginIds: new Set<string>(),
      slots: emptySlots(),
    }),
}));
