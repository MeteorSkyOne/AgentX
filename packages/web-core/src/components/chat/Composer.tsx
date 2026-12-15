import type { Agent, ConversationSkill, ConversationType, Message } from "@agentx/protocol";
import { AlertCircle, Paperclip, Send, Terminal } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { SendMessageOptions, UploadProgress } from "../../api/types.ts";
import { useChatStore } from "../../stores/chatStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import type { ScopedQueuedPrompt } from "../../stores/streamMerge.ts";
import { subscribeWebAction } from "../../stores/webEventHub.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import {
  CommandAutocompleteMenu,
  DraftAttachmentPreviews,
  MentionAutocompleteMenu,
  UploadProgressBar,
} from "./ComposerAutocompleteMenu.tsx";
import { ComposerQueueAndTypingBar, ComposerReplyBanner } from "./ComposerQueueBar.tsx";
import { mentionDisplayNamesToHandles } from "./composerParsing.ts";
import { useComposerAutocomplete } from "./useComposerAutocomplete.ts";
import { revokeAttachmentPreviews, useDraftAttachments } from "./useDraftAttachments.ts";

export interface ComposerProps {
  conversation?: { type: ConversationType; id: string; label: string };
  draftKey?: string;
  typingAgents?: Array<{ name: string }>;
  queuedPrompts?: ScopedQueuedPrompt[];
  mentionAgents?: Array<Pick<Agent, "id" | "name" | "handle" | "kind">>;
  replyToMessage?: Message | null;
  fetchSkills?: (type: ConversationType, id: string) => Promise<ConversationSkill[]>;
  onCancelReplyTo?: () => void;
  onSteerQueuedPrompt?: (queueID: string) => Promise<void>;
  onDeleteQueuedPrompt?: (queueID: string) => Promise<void>;
  onSend: (body: string, opts?: SendMessageOptions) => Promise<Message>;
  onSent?: (message: Message) => void;
}

export function Composer({
  conversation,
  draftKey,
  typingAgents,
  queuedPrompts = [],
  mentionAgents = [],
  replyToMessage,
  fetchSkills,
  onCancelReplyTo,
  onSteerQueuedPrompt,
  onDeleteQueuedPrompt,
  onSend,
  onSent,
}: ComposerProps) {
  const [localBody, setLocalBody] = useState("");
  const storeBody = useChatStore((s) => (draftKey ? (s.draftByConv[draftKey] ?? "") : ""));
  const body = draftKey ? storeBody : localBody;
  const setBody = useCallback(
    (updater: string | ((current: string) => string)) => {
      if (draftKey) {
        const state = useChatStore.getState();
        const current = state.draftByConv[draftKey] ?? "";
        const next = typeof updater === "function" ? updater(current) : updater;
        state.setDraft(draftKey, next);
      } else {
        setLocalBody(updater);
      }
    },
    [draftKey],
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [steeringQueueIDs, setSteeringQueueIDs] = useState<Set<string>>(() => new Set());
  const [deletingQueueIDs, setDeletingQueueIDs] = useState<Set<string>>(() => new Set());
  const [caret, setCaret] = useState(() => body.length);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const bannerSlots = useSlotStore((s) => s.slots["composer.banners"]);
  const actionSlots = useSlotStore((s) => s.slots["composer.actions"]);

  const {
    attachments,
    setAttachments,
    draggingFiles,
    fileInputRef,
    removeAttachment,
    clearAttachments,
    handleFileInputChange,
    handlePaste,
    dragHandlers,
    openFilePicker,
  } = useDraftAttachments(setError, draftKey);

  const focusAt = useCallback((pos: number) => {
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(pos, pos);
    });
  }, []);

  const ac = useComposerAutocomplete({
    body,
    caret,
    conversation,
    mentionAgents,
    fetchSkills,
    setBody,
    setCaret,
    focusAt,
  });

  const trimmed = body.trim();

  const resize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
      el.style.overflow = el.scrollHeight > 200 ? "auto" : "hidden";
    } else {
      el.style.height = "";
      el.style.overflow = "hidden";
    }
  }, []);

  useLayoutEffect(() => {
    void body;
    resize();
  }, [body, resize]);

  useEffect(() => {
    void draftKey;
    setError(null);
    setCaret(useChatStore.getState().draftByConv[draftKey ?? ""]?.length ?? 0);
  }, [draftKey]);

  useEffect(() => {
    const unsub = subscribeWebAction("composer:insertText", ({ text, focus }) => {
      setBody((cur) => (cur ? `${cur} ${text}` : text));
      if (focus) textareaRef.current?.focus();
    });
    return () => {
      void unsub();
    };
  }, [setBody]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!conversation || (trimmed === "" && attachments.length === 0)) return;
    const submittedDisplayBody = trimmed;
    const submittedBody = mentionDisplayNamesToHandles(submittedDisplayBody, mentionAgents);
    const submittedAttachments = attachments;
    setError(null);
    setSubmitting(true);
    setBody("");
    clearAttachments(submittedAttachments, false);
    setCaret(0);
    ac.resetAutocomplete();
    const files = submittedAttachments.map((a) => a.file);
    try {
      const message = await onSend(submittedBody, {
        replyToId: replyToMessage?.id,
        files,
        onUploadProgress: files.length > 0 ? setUploadProgress : undefined,
      });
      onSent?.(message);
      onCancelReplyTo?.();
      revokeAttachmentPreviews(submittedAttachments);
    } catch (err) {
      setBody(submittedDisplayBody);
      setCaret(submittedDisplayBody.length);
      setAttachments(submittedAttachments);
      setError(err instanceof Error ? err.message : "Message failed");
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      isComposingRef.current ||
      performance.now() - lastCompositionEndAtRef.current < 40
    ) {
      return;
    }
    if (ac.handleAutocompleteKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  function runQueueAction(
    queueID: string,
    fn: ((id: string) => Promise<void>) | undefined,
    setBusy: React.Dispatch<React.SetStateAction<Set<string>>>,
    fallbackErr: string,
  ) {
    if (!fn) return;
    setBusy((c) => new Set(c).add(queueID));
    void fn(queueID)
      .catch((err) => {
        setError(err instanceof Error ? err.message : fallbackErr);
      })
      .finally(() => {
        setBusy((c) => {
          const next = new Set(c);
          next.delete(queueID);
          return next;
        });
      });
  }

  return (
    <div
      className="shrink-0 border-t-2 border-border bg-background/95 px-3 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:px-4"
      {...dragHandlers}
    >
      {bannerSlots.map((entry) => {
        const Banner = entry.component;
        return (
          <div key={`${entry.pluginId}:${entry.id}`} className="mb-2">
            <Banner conversation={conversation} {...(entry.props ?? {})} />
          </div>
        );
      })}
      <ComposerQueueAndTypingBar
        typingAgents={typingAgents}
        queuedPrompts={queuedPrompts}
        mentionAgents={mentionAgents}
        steeringQueueIDs={steeringQueueIDs}
        deletingQueueIDs={deletingQueueIDs}
        onSteer={
          onSteerQueuedPrompt
            ? (id) => runQueueAction(id, onSteerQueuedPrompt, setSteeringQueueIDs, "Steer failed")
            : undefined
        }
        onDelete={
          onDeleteQueuedPrompt
            ? (id) => runQueueAction(id, onDeleteQueuedPrompt, setDeletingQueueIDs, "Delete failed")
            : undefined
        }
      />
      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="relative">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleFileInputChange}
          />
          {ac.commandOpen && (
            <CommandAutocompleteMenu
              commands={ac.commandMatches}
              selectedIndex={ac.commandIndex}
              showAgentBadge={mentionAgents.length > 1}
              onSelect={ac.insertCommand}
            />
          )}
          {ac.mentionOpen && (
            <MentionAutocompleteMenu
              agents={ac.mentionMatches}
              selectedIndex={ac.mentionIndex}
              onSelect={ac.insertMention}
            />
          )}
          {replyToMessage && (
            <ComposerReplyBanner
              replyToMessage={replyToMessage}
              mentionAgents={mentionAgents}
              onCancel={onCancelReplyTo}
            />
          )}
          <DraftAttachmentPreviews
            attachments={attachments}
            onRemove={removeAttachment}
            disabled={submitting}
          />
          <UploadProgressBar progress={uploadProgress} />
          <div
            className={cn(
              "flex min-h-11 items-center gap-2 rounded-2xl border-2 border-input bg-card px-3 py-2 shadow-chunk-sm transition-[background-color,border-color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/25",
              draggingFiles && "border-primary bg-primary/5 ring-[3px] ring-primary/25",
              ac.commandIndicator?.status === "recognized" && "border-primary bg-primary/5",
              ac.commandIndicator?.status === "unknown" && "border-destructive bg-destructive/5",
            )}
          >
            {ac.commandIndicator && (
              <span
                role="status"
                className={cn(
                  "flex h-7 max-w-[9rem] shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium",
                  ac.commandIndicator.status === "recognized" &&
                    "border-primary/30 bg-primary/10 text-primary",
                  ac.commandIndicator.status === "pending" &&
                    "border-border bg-background/80 text-muted-foreground",
                  ac.commandIndicator.status === "unknown" &&
                    "border-destructive/30 bg-destructive/10 text-destructive",
                )}
                title={ac.commandIndicator.title}
                aria-label={ac.commandIndicator.title}
              >
                {ac.commandIndicator.status === "unknown" ? (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Terminal className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">{ac.commandIndicator.label}</span>
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 self-end"
              title="Attach files"
              aria-label="Attach files"
              disabled={!conversation || submitting}
              onClick={openFilePicker}
            >
              <Paperclip className="h-4 w-4" />
            </Button>
            {actionSlots.map((entry) => {
              const ActionComp = entry.component;
              return <ActionComp key={`${entry.pluginId}:${entry.id}`} {...(entry.props ?? {})} />;
            })}
            <textarea
              ref={textareaRef}
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setCaret(event.target.selectionStart ?? event.target.value.length);
              }}
              onClick={(event) => setCaret(event.currentTarget.selectionStart ?? body.length)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
                lastCompositionEndAtRef.current = performance.now();
              }}
              onKeyDown={handleKeyDown}
              onKeyUp={(event) => setCaret(event.currentTarget.selectionStart ?? body.length)}
              onPaste={handlePaste}
              disabled={!conversation || submitting}
              placeholder={
                conversation?.label ? `Message ${conversation.label}` : "Message or /command..."
              }
              aria-label="Message"
              rows={1}
              className="min-h-6 flex-1 resize-none overflow-hidden border-0 bg-transparent px-0 py-0 text-base leading-6 text-foreground placeholder:text-muted-foreground/80 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 md:text-sm"
            />
            <Button
              size="icon"
              className="h-8 w-8 shrink-0 self-end"
              type="submit"
              title="Send"
              aria-label="Send"
              disabled={!conversation || submitting || (trimmed === "" && attachments.length === 0)}
            >
              <Send className="h-4 w-4" />
            </Button>
          </div>
        </div>
        {error && (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {error}
          </p>
        )}
      </form>
    </div>
  );
}
