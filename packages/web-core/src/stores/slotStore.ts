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
  slots: Record<UiSlotId, UiSlotEntry[]>;
  register(slotId: UiSlotId, entry: UiSlotEntry): Disposer;
  unregisterPlugin(pluginId: string): void;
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

export const useSlotStore = create<SlotState>((set, get) => ({
  slots: emptySlots(),
  register(slotId, entry) {
    set((state) => {
      const current = state.slots[slotId].filter(
        (item) => !(item.pluginId === entry.pluginId && item.id === entry.id),
      );
      const next = [...current, entry].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
      return { slots: { ...state.slots, [slotId]: next } };
    });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set((state) => ({
        slots: {
          ...state.slots,
          [slotId]: state.slots[slotId].filter(
            (item) => !(item.pluginId === entry.pluginId && item.id === entry.id),
          ),
        },
      }));
    };
  },
  unregisterPlugin(pluginId) {
    set((state) => {
      const next = { ...state.slots };
      for (const key of Object.keys(next) as UiSlotId[]) {
        next[key] = next[key].filter((item) => item.pluginId !== pluginId);
      }
      return { slots: next };
    });
  },
  getSlot(slotId) {
    return get().slots[slotId];
  },
  clear: () => set({ slots: emptySlots() }),
}));
