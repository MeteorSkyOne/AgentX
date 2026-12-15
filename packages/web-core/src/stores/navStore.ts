import { create } from "zustand";

export const NAV_SELECTION_STORAGE_KEY = "agentx:last-selection";

export interface StoredNavSelection {
  orgId?: string | null;
  projectId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
}

export function readStoredNavSelection(): StoredNavSelection {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(NAV_SELECTION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const orgId =
      typeof parsed.orgId === "string"
        ? parsed.orgId
        : typeof parsed.organizationID === "string"
          ? parsed.organizationID
          : null;
    const projectId =
      typeof parsed.projectId === "string"
        ? parsed.projectId
        : typeof parsed.projectID === "string"
          ? parsed.projectID
          : null;
    const channelId =
      typeof parsed.channelId === "string"
        ? parsed.channelId
        : typeof parsed.channelID === "string"
          ? parsed.channelID
          : null;
    const threadId =
      typeof parsed.threadId === "string"
        ? parsed.threadId
        : parsed.conversationType === "thread" && typeof parsed.conversationID === "string"
          ? parsed.conversationID
          : null;
    return { orgId, projectId, channelId, threadId };
  } catch {
    return {};
  }
}

export function writeStoredNavSelection(selection: StoredNavSelection): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(NAV_SELECTION_STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export function clearStoredNavSelection(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(NAV_SELECTION_STORAGE_KEY);
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export interface NavState {
  projectId: string | null;
  channelId: string | null;
  threadId: string | null;
  /** "chat" or any dynamically registered `nav.projectViews` plugin view ID. */
  activeViewId: string;
  selectProject(projectId: string | null): void;
  selectChannel(projectId: string, channelId: string): void;
  selectThread(threadId: string | null): void;
  setActiveView(viewId: string): void;
  reset(): void;
}

const initialSelection = readStoredNavSelection();

export const useNavStore = create<NavState>((set, get) => ({
  projectId: initialSelection.projectId ?? null,
  channelId: initialSelection.channelId ?? null,
  threadId: initialSelection.threadId ?? null,
  activeViewId: "chat",
  selectProject: (projectId) => {
    const prev = readStoredNavSelection();
    writeStoredNavSelection({ ...prev, projectId, channelId: null, threadId: null });
    set({ projectId, channelId: null, threadId: null, activeViewId: "chat" });
  },
  selectChannel: (projectId, channelId) => {
    const prev = readStoredNavSelection();
    writeStoredNavSelection({ ...prev, projectId, channelId, threadId: null });
    set({ projectId, channelId, threadId: null, activeViewId: "chat" });
  },
  selectThread: (threadId) => {
    const cur = get();
    const prev = readStoredNavSelection();
    writeStoredNavSelection({
      ...prev,
      projectId: cur.projectId,
      channelId: cur.channelId,
      threadId,
    });
    set({ threadId, activeViewId: "chat" });
  },
  setActiveView: (activeViewId) => set({ activeViewId }),
  reset: () => {
    clearStoredNavSelection();
    set({ projectId: null, channelId: null, threadId: null, activeViewId: "chat" });
  },
}));
