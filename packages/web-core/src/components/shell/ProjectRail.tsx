import type { Project } from "@agentx/protocol";
import { LogOut, Moon, Plus, Search, Sun } from "lucide-react";
import type { ThemeMode } from "../../stores/layoutStore.ts";
import { cn } from "../../ui/cn.ts";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../ui/tooltip.tsx";
import { getProjectAvatar, initials } from "./shellUtils.ts";

export interface ProjectRailProps {
  projects: Project[];
  activeProjectId: string | null;
  theme: ThemeMode;
  projectDraftOpen?: boolean;
  projectSearchOpen?: boolean;
  onSelectProject: (projectId: string) => void;
  onCreateProject: () => void;
  onOpenSearch: () => void;
  onToggleTheme: () => void;
  onSignOut: () => void | Promise<void>;
}

export function ProjectRail({
  projects,
  activeProjectId,
  theme,
  projectDraftOpen = false,
  projectSearchOpen = false,
  onSelectProject,
  onCreateProject,
  onOpenSearch,
  onToggleTheme,
  onSignOut,
}: ProjectRailProps) {
  return (
    <TooltipProvider delayDuration={0}>
      <nav
        aria-label="Projects rail"
        className="flex h-full w-[72px] shrink-0 flex-col items-center gap-2 border-r-2 border-sidebar-border bg-sidebar py-3"
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border-2 border-border bg-primary font-display text-lg font-bold text-primary-foreground shadow-chunk-sm"
            >
              AX
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">AgentX</TooltipContent>
        </Tooltip>

        <div className="mx-auto h-0.5 w-8 shrink-0 rounded-full bg-border" />

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground",
                projectSearchOpen && "text-foreground",
              )}
              title="Search projects"
              aria-label="Search projects"
              onClick={onOpenSearch}
            >
              <Search className="h-5 w-5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Search projects (Ctrl+K)</TooltipContent>
        </Tooltip>

        <ScrollArea className="min-h-0 w-full flex-1">
          <div className="flex flex-col items-center gap-2">
            {projects.map((item) => {
              const avatar = getProjectAvatar(item.id);
              const isSelected = item.id === activeProjectId;
              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        "relative flex h-12 w-12 items-center justify-center rounded-2xl border-2 border-transparent transition-all hover:rounded-xl",
                        avatar?.emoji
                          ? cn("text-white", avatar.color || "bg-primary")
                          : "bg-card text-foreground hover:bg-primary hover:text-primary-foreground",
                        isSelected &&
                          (avatar?.emoji
                            ? "rounded-xl border-border shadow-chunk-sm"
                            : "rounded-xl border-border bg-primary text-primary-foreground shadow-chunk-sm"),
                      )}
                      title={item.name}
                      aria-label={item.name}
                      aria-pressed={isSelected}
                      onClick={() => onSelectProject(item.id)}
                    >
                      {avatar?.emoji ? (
                        <span className="text-xl">{avatar.emoji}</span>
                      ) : (
                        <span className="text-lg font-semibold">{initials(item.name)}</span>
                      )}
                      {isSelected ? (
                        <span className="absolute -left-3 h-10 w-1 rounded-r-full bg-foreground" />
                      ) : null}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right">{item.name}</TooltipContent>
                </Tooltip>
              );
            })}
          </div>
        </ScrollArea>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border-2 border-dashed border-muted-foreground/60 bg-transparent text-muted-foreground transition-all hover:rounded-xl hover:border-solid hover:border-border hover:bg-primary hover:text-primary-foreground",
                projectDraftOpen &&
                  "rounded-xl border-solid border-border bg-primary text-primary-foreground shadow-chunk-sm",
              )}
              title="Create project"
              aria-label="Create project"
              onClick={onCreateProject}
            >
              <Plus className="h-5 w-5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Create project</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
              title={theme === "dark" ? "Light mode" : "Dark mode"}
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              onClick={onToggleTheme}
            >
              {theme === "dark" ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
              title="Log out"
              aria-label="Sign Out"
              onClick={() => void onSignOut()}
            >
              <LogOut className="h-5 w-5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Log out</TooltipContent>
        </Tooltip>
      </nav>
    </TooltipProvider>
  );
}
