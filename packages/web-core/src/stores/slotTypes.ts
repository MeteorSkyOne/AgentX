import type { UiSlotGroup, UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";

export interface UiSlotEntry {
  id: string;
  pluginId: string;
  label: string;
  order?: number;
  icon?: string;
  group?: UiSlotGroup;
  shortcut?: string;
  badgeKey?: string;
  props?: Record<string, unknown>;
  component: ComponentType<Record<string, unknown>>;
}

export const ALL_UI_SLOT_IDS: readonly UiSlotId[] = [
  "nav.projectViews",
  "conversation.headerActions",
  "conversation.rightPanels",
  "composer.actions",
  "composer.banners",
  "message.renderers",
  "markdown.codeBlocks",
  "settings.sections",
  "shell.bottomDocks",
  "shell.overlays",
  "shell.commandPalette",
] as const;
