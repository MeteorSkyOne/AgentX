import type { Agent, Channel, Thread } from "@agentx/protocol";
import { useEffect, useState } from "react";
import type { WsConnectionStatus } from "../../api/wsClient.ts";

const PROJECT_AVATAR_STORAGE_KEY = "agentx.project_avatars";
const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

export interface ProjectAvatarData {
  emoji: string;
  color: string;
}

export const PROJECT_AVATAR_COLORS = [
  "bg-primary",
  "bg-[oklch(0.55_0.2_250)]",
  "bg-[oklch(0.6_0.2_145)]",
  "bg-[oklch(0.65_0.15_50)]",
  "bg-[oklch(0.55_0.22_25)]",
  "bg-[oklch(0.55_0.2_300)]",
] as const;

export function getProjectAvatar(projectId: string): ProjectAvatarData | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(PROJECT_AVATAR_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, ProjectAvatarData>;
    return map[projectId] ?? null;
  } catch {
    return null;
  }
}

export function setProjectAvatar(projectId: string, data: ProjectAvatarData | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(PROJECT_AVATAR_STORAGE_KEY);
    let map: Record<string, ProjectAvatarData> = {};
    if (raw) {
      try {
        map = JSON.parse(raw) as Record<string, ProjectAvatarData>;
      } catch {
        map = {};
      }
    }
    if (data) {
      map[projectId] = data;
    } else {
      delete map[projectId];
    }
    localStorage.setItem(PROJECT_AVATAR_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage write errors
  }
}

export function initials(value: string): string {
  return (
    value
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || "AX"
  );
}

export function formatShortDate(timestampMs: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(timestampMs));
  } catch {
    return String(timestampMs);
  }
}

export function conversationTitle(
  channel: Channel | undefined,
  thread: Thread | undefined,
  agents: Agent[],
): string {
  if (thread) return thread.title;
  if (channel?.type === "forum") return channel.name;
  if (agents.length === 1 && agents[0]) return agents[0].name;
  return channel?.name ?? "No channel";
}

export function conversationSubtitle(
  channel: Channel | undefined,
  thread: Thread | undefined,
  agentCount: number,
): string {
  if (!channel) return "No channel selected";
  if (thread) return `#${channel.name} · ${agentCount} agents`;
  return `${channel.type === "forum" ? "forum" : "text"} · ${agentCount} agents`;
}

export function wsStatusBadgeInfo(status: WsConnectionStatus): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (status) {
    case "connected":
      return {
        label: "Connected",
        dotClass: "bg-emerald-500",
        badgeClass:
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
      };
    case "connecting":
      return {
        label: "Connecting",
        dotClass: "bg-amber-500 animate-pulse",
        badgeClass: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
      };
    case "reconnecting":
      return {
        label: "Reconnecting",
        dotClass: "bg-amber-500 animate-pulse",
        badgeClass: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
      };
    case "disconnected":
      return {
        label: "Disconnected",
        dotClass: "bg-destructive",
        badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
      };
  }
}

export function useIsMobileLayout(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(MOBILE_MEDIA_QUERY);
    setIsMobile(mq.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
    };
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
    };
  }, []);

  return isMobile;
}
