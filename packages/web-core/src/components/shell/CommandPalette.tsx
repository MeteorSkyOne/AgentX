import type { Channel, Project, Thread } from "@agentx/protocol";
import { Command, Folder, Hash, Layers, Moon, Search, Settings, Sun } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { subscribeWebAction } from "../../stores/webEventHub.ts";
import { cn } from "../../ui/cn.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog.tsx";
import { toggleAndPersistTheme } from "./themeToggle.ts";

interface PaletteItem {
  id: string;
  label: string;
  category: string;
  shortcut?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  projects: Project[];
  channels: Channel[];
  threads: Thread[];
  token: string | null;
  orgId: string | null;
  projectId: string | null;
  onOpenProjectSearch: () => void;
  onOpenAccountSettings?: () => void;
  onToggleTheme?: () => void;
}

export function CommandPalette({
  projects,
  channels,
  threads,
  token,
  orgId,
  projectId,
  onOpenProjectSearch,
  onOpenAccountSettings,
  onToggleTheme,
}: CommandPaletteProps) {
  const open = useLayoutStore((s) => s.commandPaletteOpen);
  const setOpen = useLayoutStore((s) => s.setCommandPaletteOpen);
  const toggleCommandPalette = useLayoutStore((s) => s.toggleCommandPalette);
  const theme = useLayoutStore((s) => s.theme);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);

  const selectProject = useNavStore((s) => s.selectProject);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const selectThread = useNavStore((s) => s.selectThread);
  const setActiveView = useNavStore((s) => s.setActiveView);

  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const paletteSlots = useSlotStore((s) => s.slots["shell.commandPalette"]);
  const rightPanels = useSlotStore((s) => s.slots["conversation.rightPanels"]);
  const bottomDocks = useSlotStore((s) => s.slots["shell.bottomDocks"]);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const unsub = subscribeWebAction("commandPalette:toggle", ({ open: next }) => {
      if (next === undefined) {
        toggleCommandPalette();
      } else {
        setOpen(next);
      }
    });
    return () => {
      void unsub();
    };
  }, [setOpen, toggleCommandPalette]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [
      {
        id: "action:search",
        label: "Search in Project",
        category: "Action",
        run: () => onOpenProjectSearch(),
      },
      {
        id: "action:chat",
        label: "Go to Chat",
        category: "View",
        run: () => setActiveView("chat"),
      },
      {
        id: "action:settings",
        label: "Open Settings & Plugins",
        category: "View",
        run: () => setActiveView("settings"),
      },
      ...(onOpenAccountSettings
        ? [
            {
              id: "action:account-settings",
              label: "Account & Preferences Settings",
              category: "Action",
              run: () => onOpenAccountSettings(),
            },
          ]
        : []),
      {
        id: "panel:members",
        label: "Open Panel: Members & Context",
        category: "Panel",
        run: () => setRightPanel("members"),
      },
      {
        id: "panel:agent",
        label: "Open Panel: Agent Config",
        category: "Panel",
        run: () => setRightPanel("agent"),
      },
      {
        id: "action:theme",
        label: theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme",
        category: "Action",
        run: () => {
          if (onToggleTheme) {
            onToggleTheme();
          } else {
            void toggleAndPersistTheme({ token });
          }
        },
      },
    ];

    for (const view of projectViews) {
      items.push({
        id: `view:${view.pluginId}:${view.id}`,
        label: view.label,
        category: "Plugin View",
        shortcut: view.shortcut,
        run: () => setActiveView(view.id),
      });
    }

    for (const panel of rightPanels) {
      items.push({
        id: `panel:${panel.id}`,
        label: `Open Panel: ${panel.label}`,
        category: "Panel",
        shortcut: panel.shortcut,
        run: () => setRightPanel(panel.id),
      });
    }

    for (const dock of bottomDocks) {
      items.push({
        id: `dock:${dock.id}`,
        label: `Open Dock: ${dock.label}`,
        category: "Dock",
        shortcut: dock.shortcut,
        run: () => setBottomDock(dock.id),
      });
    }

    for (const slot of paletteSlots) {
      const onSelect = slot.props?.onSelect;
      if (typeof onSelect !== "function") continue;
      items.push({
        id: `slot:${slot.pluginId}:${slot.id}`,
        label: slot.label,
        category: "Plugin Command",
        shortcut: slot.shortcut,
        run: () => {
          (onSelect as () => void)();
        },
      });
    }

    for (const prj of projects) {
      items.push({
        id: `project:${prj.id}`,
        label: prj.name,
        category: "Project",
        run: () => selectProject(prj.id),
      });
    }

    for (const ch of channels) {
      items.push({
        id: `channel:${ch.id}`,
        label: `#${ch.name}`,
        category: "Channel",
        run: () => selectChannel(ch.projectId, ch.id),
      });
    }

    for (const thr of threads) {
      items.push({
        id: `thread:${thr.id}`,
        label: thr.title,
        category: "Post",
        run: () => selectThread(thr.id),
      });
    }

    return items;
  }, [
    bottomDocks,
    channels,
    onOpenAccountSettings,
    onOpenProjectSearch,
    onToggleTheme,
    paletteSlots,
    projectViews,
    projects,
    rightPanels,
    selectChannel,
    selectProject,
    selectThread,
    setActiveView,
    setBottomDock,
    setRightPanel,
    theme,
    threads,
    token,
  ]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return allItems;
    return allItems.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) || item.category.toLowerCase().includes(needle),
    );
  }, [allItems, query]);

  const safeIndex = filtered.length > 0 ? activeIndex % filtered.length : 0;

  function execute(item: PaletteItem) {
    setOpen(false);
    item.run();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i + 1) % filtered.length);
    } else if (event.key === "ArrowUp" && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter" && filtered[safeIndex]) {
      event.preventDefault();
      execute(filtered[safeIndex]);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        className="top-[16%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to projects, channels, posts, plugin views, or commands.
        </DialogDescription>

        <div className="flex items-center gap-2 border-b-2 border-border px-3">
          <Command className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            className="h-11 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            placeholder="Type a command or search..."
            aria-label="Command palette search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>

        <div role="listbox" aria-label="Command results" className="max-h-96 overflow-y-auto p-1.5">
          {filtered.map((item, idx) => {
            const isActive = idx === safeIndex;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isActive}
                className={cn(
                  "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                  isActive ? "bg-primary text-primary-foreground" : "hover:bg-accent/50",
                )}
                onMouseMove={() => setActiveIndex(idx)}
                onClick={() => execute(item)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.category === "Project" ? (
                    <Folder className="h-3.5 w-3.5 shrink-0" />
                  ) : item.category === "Channel" ? (
                    <Hash className="h-3.5 w-3.5 shrink-0" />
                  ) : item.category === "Action" ? (
                    item.id === "action:theme" ? (
                      theme === "dark" ? (
                        <Sun className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <Moon className="h-3.5 w-3.5 shrink-0" />
                      )
                    ) : (
                      <Search className="h-3.5 w-3.5 shrink-0" />
                    )
                  ) : item.category === "View" ? (
                    <Settings className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <Layers className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate font-medium">{item.label}</span>
                </span>
                <span
                  className={cn(
                    "shrink-0 text-[11px]",
                    isActive ? "text-primary-foreground/80" : "text-muted-foreground",
                  )}
                >
                  {item.shortcut ? `${item.category} · ${item.shortcut}` : item.category}
                </span>
              </button>
            );
          })}

          {paletteSlots.map((slot) => {
            const SlotComp = slot.component;
            return (
              <div
                key={`provider:${slot.pluginId}:${slot.id}`}
                className="mt-1 border-t border-border pt-1"
              >
                <SlotComp
                  query={query}
                  token={token}
                  orgId={orgId}
                  projectId={projectId}
                  onClose={() => setOpen(false)}
                  {...(slot.props ?? {})}
                />
              </div>
            );
          })}

          {filtered.length === 0 && paletteSlots.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              No matching commands
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
