import { create } from "zustand";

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

export const useNavStore = create<NavState>((set) => ({
  projectId: null,
  channelId: null,
  threadId: null,
  activeViewId: "chat",
  selectProject: (projectId) =>
    set({ projectId, channelId: null, threadId: null, activeViewId: "chat" }),
  selectChannel: (projectId, channelId) =>
    set({ projectId, channelId, threadId: null, activeViewId: "chat" }),
  selectThread: (threadId) => set({ threadId, activeViewId: "chat" }),
  setActiveView: (activeViewId) => set({ activeViewId }),
  reset: () => set({ projectId: null, channelId: null, threadId: null, activeViewId: "chat" }),
}));
