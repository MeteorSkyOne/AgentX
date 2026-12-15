import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useChatStore } from "../../stores/chatStore.ts";

export interface DraftAttachment {
  id: string;
  file: File;
  previewURL?: string;
}

const EMPTY_ATTACHMENTS: DraftAttachment[] = [];

export const maxDraftAttachments = 5;

const imageDraftContentTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isImageFile(file: File): boolean {
  return imageDraftContentTypes.has(file.type.toLowerCase());
}

export function createDraftAttachment(file: File): DraftAttachment {
  const previewURL = isImageFile(file) ? URL.createObjectURL(file) : undefined;
  return {
    id: draftAttachmentID(),
    file,
    previewURL,
  };
}

function draftAttachmentID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function selectDraftAttachmentFiles(
  existingFiles: File[],
  incomingFiles: File[],
): { accepted: File[]; rejected: string[] } {
  const accepted: File[] = [];
  const rejected: string[] = [];
  let remainingSlots = Math.max(0, maxDraftAttachments - existingFiles.length);

  for (const file of incomingFiles) {
    const name = file.name || "Attachment";
    if (remainingSlots <= 0) {
      rejected.push(`${name} exceeds the ${maxDraftAttachments} file limit`);
      continue;
    }
    if (file.size === 0) {
      rejected.push(`${name} is empty`);
      continue;
    }
    accepted.push(file);
    remainingSlots -= 1;
  }

  return { accepted, rejected };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.ceil(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function revokeAttachmentPreviews(attachments: DraftAttachment[]): void {
  for (const attachment of attachments) {
    if (attachment.previewURL) {
      URL.revokeObjectURL(attachment.previewURL);
    }
  }
}

export function useDraftAttachments(onError?: (message: string | null) => void, draftKey?: string) {
  const [localAttachments, setLocalAttachments] = useState<DraftAttachment[]>([]);
  const storeAttachments = useChatStore((s) =>
    draftKey ? (s.draftAttachmentsByConv[draftKey] ?? EMPTY_ATTACHMENTS) : EMPTY_ATTACHMENTS,
  );
  const attachments = draftKey ? storeAttachments : localAttachments;

  const setAttachments = useCallback(
    (updater: DraftAttachment[] | ((current: DraftAttachment[]) => DraftAttachment[])) => {
      if (draftKey) {
        const state = useChatStore.getState();
        const current = state.draftAttachmentsByConv[draftKey] ?? EMPTY_ATTACHMENTS;
        const next = typeof updater === "function" ? updater(current) : updater;
        state.setDraftAttachments(draftKey, next);
      } else {
        setLocalAttachments(updater);
      }
    },
    [draftKey],
  );

  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<DraftAttachment[]>(attachments);
  const draftKeyRef = useRef<string | undefined>(draftKey);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  attachmentsRef.current = attachments;
  draftKeyRef.current = draftKey;

  useEffect(() => {
    return () => {
      if (!draftKeyRef.current) {
        revokeAttachmentPreviews(attachmentsRef.current);
      }
    };
  }, []);

  const addFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const selection = selectDraftAttachmentFiles(
        attachmentsRef.current.map((item) => item.file),
        files,
      );
      if (selection.rejected.length > 0) {
        onErrorRef.current?.(selection.rejected.slice(0, 3).join("; "));
      } else {
        onErrorRef.current?.(null);
      }
      if (selection.accepted.length > 0) {
        setAttachments((current) => [...current, ...selection.accepted.map(createDraftAttachment)]);
      }
    },
    [setAttachments],
  );

  const removeAttachment = useCallback(
    (attachmentID: string) => {
      setAttachments((current) => {
        const removed = current.find((item) => item.id === attachmentID);
        if (removed?.previewURL) {
          URL.revokeObjectURL(removed.previewURL);
        }
        return current.filter((item) => item.id !== attachmentID);
      });
    },
    [setAttachments],
  );

  const clearAttachments = useCallback(
    (items: DraftAttachment[], revokePreviews = true) => {
      if (revokePreviews) {
        revokeAttachmentPreviews(items);
      }
      setAttachments([]);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [setAttachments],
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      addFiles(Array.from(event.currentTarget.files ?? []));
      event.currentTarget.value = "";
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<Element>) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      addFiles(files);
    },
    [addFiles],
  );

  const handleDragOver = useCallback((event: DragEvent<Element>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    setDraggingFiles(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<Element>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDraggingFiles(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<Element>) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      setDraggingFiles(false);
      addFiles(Array.from(event.dataTransfer?.files ?? []));
    },
    [addFiles],
  );

  const openFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  return {
    attachments,
    setAttachments,
    draggingFiles,
    fileInputRef,
    addFiles,
    removeAttachment,
    clearAttachments,
    handleFileInputChange,
    handlePaste,
    dragHandlers: {
      onDragOver: handleDragOver,
      onDragLeave: handleDragLeave,
      onDrop: handleDrop,
    },
    openFilePicker,
  };
}

function hasDraggedFiles(event: DragEvent<Element>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}
