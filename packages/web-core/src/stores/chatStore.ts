import type { Message } from "@agentx/protocol";
import { create } from "zustand";

export interface DraftAttachmentRecord {
  id: string;
  file: File;
  previewURL?: string;
}

export interface ChatUiState {
  replyToByConv: Record<string, Message | null>;
  draftByConv: Record<string, string>;
  draftAttachmentsByConv: Record<string, DraftAttachmentRecord[]>;
  unreadDividerByConv: Record<string, string | null>;
  lastReadMessageIdByConv: Record<string, string | null>;
  unreadCountByChannel: Record<string, number>;
  setReplyTo(convKey: string, message: Message | null): void;
  clearReplyTo(convKey: string): void;
  syncReplyTo(convKey: string, id: string, updated: Message | null): void;
  setDraft(convKey: string, draft: string): void;
  setDraftAttachments(convKey: string, attachments: DraftAttachmentRecord[]): void;
  setUnreadDivider(convKey: string, messageId: string | null): void;
  markConversationRead(convKey: string, messageId: string | null): void;
  incrementChannelUnread(channelId: string): void;
  clearChannelUnread(channelId: string): void;
  reset(): void;
}

export const useChatStore = create<ChatUiState>((set, get) => ({
  replyToByConv: {},
  draftByConv: {},
  draftAttachmentsByConv: {},
  unreadDividerByConv: {},
  lastReadMessageIdByConv: {},
  unreadCountByChannel: {},
  setReplyTo: (convKey, message) =>
    set((state) => ({
      replyToByConv: { ...state.replyToByConv, [convKey]: message },
    })),
  clearReplyTo: (convKey) =>
    set((state) => ({
      replyToByConv: { ...state.replyToByConv, [convKey]: null },
    })),
  syncReplyTo: (convKey, id, updated) => {
    const state = get();
    if (state.replyToByConv[convKey]?.id === id) state.setReplyTo(convKey, updated);
  },
  setDraft: (convKey, draft) =>
    set((state) => ({
      draftByConv: { ...state.draftByConv, [convKey]: draft },
    })),
  setDraftAttachments: (convKey, attachments) =>
    set((state) => ({
      draftAttachmentsByConv: { ...state.draftAttachmentsByConv, [convKey]: attachments },
    })),
  setUnreadDivider: (convKey, messageId) =>
    set((state) => ({
      unreadDividerByConv: { ...state.unreadDividerByConv, [convKey]: messageId },
    })),
  markConversationRead: (convKey, messageId) =>
    set((state) => ({
      lastReadMessageIdByConv: { ...state.lastReadMessageIdByConv, [convKey]: messageId },
    })),
  incrementChannelUnread: (channelId) =>
    set((state) => ({
      unreadCountByChannel: {
        ...state.unreadCountByChannel,
        [channelId]: (state.unreadCountByChannel[channelId] ?? 0) + 1,
      },
    })),
  clearChannelUnread: (channelId) =>
    set((state) => {
      if (!(channelId in state.unreadCountByChannel)) return state;
      const next = { ...state.unreadCountByChannel };
      delete next[channelId];
      return { unreadCountByChannel: next };
    }),
  reset: () => {
    const existing = get().draftAttachmentsByConv;
    for (const items of Object.values(existing)) {
      for (const item of items) {
        if (item.previewURL) {
          URL.revokeObjectURL(item.previewURL);
        }
      }
    }
    set({
      replyToByConv: {},
      draftByConv: {},
      draftAttachmentsByConv: {},
      unreadDividerByConv: {},
      lastReadMessageIdByConv: {},
      unreadCountByChannel: {},
    });
  },
}));
