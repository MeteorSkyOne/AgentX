import {
  BarChart3,
  Bell,
  CalendarClock,
  FileSearch,
  FolderOpen,
  GitBranch,
  type LucideIcon,
  Map as MapIcon,
  Plug,
  Puzzle,
  Server,
  SquareTerminal,
  StickyNote,
  Workflow,
} from "lucide-react";

const SLOT_ICON_MAP: Record<string, LucideIcon> = {
  BarChart3,
  Bell,
  CalendarClock,
  FileSearch,
  FolderOpen,
  GitBranch,
  Map: MapIcon,
  Plug,
  Puzzle,
  Server,
  SquareTerminal,
  StickyNote,
  Workflow,
};

export function resolveSlotIcon(name?: string): LucideIcon {
  if (!name) return Puzzle;
  return SLOT_ICON_MAP[name] ?? Puzzle;
}
