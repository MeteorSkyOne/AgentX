import type { Agent, ConversationSkill, ConversationType, Thread } from "@agentx/protocol";
import { Paperclip } from "lucide-react";
import { type KeyboardEvent, useCallback, useRef, useState } from "react";
import type { CreateThreadOptions, UploadProgress } from "../../api/types.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Input } from "../../ui/input.tsx";
import {
  CommandAutocompleteMenu,
  DraftAttachmentPreviews,
  MentionAutocompleteMenu,
  UploadProgressBar,
} from "../chat/ComposerAutocompleteMenu.tsx";
import { mentionDisplayNamesToHandles } from "../chat/composerParsing.ts";
import { useComposerAutocomplete } from "../chat/useComposerAutocomplete.ts";
import { revokeAttachmentPreviews, useDraftAttachments } from "../chat/useDraftAttachments.ts";

export interface ThreadForumComposerProps {
  channelId: string;
  mentionAgents: Array<Pick<Agent, "id" | "name" | "handle" | "kind">>;
  fetchSkills?: (type: ConversationType, id: string) => Promise<ConversationSkill[]>;
  error?: string | null;
  onCreateThread: (opts: CreateThreadOptions) => Promise<Thread>;
  onCreated: (thread: Thread) => void;
  onError: (message: string | null) => void;
}

export function ThreadForumComposer({
  channelId,
  mentionAgents,
  fetchSkills,
  error,
  onCreateThread,
  onCreated,
  onError,
}: ThreadForumComposerProps) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [caret, setCaret] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const {
    attachments,
    draggingFiles,
    fileInputRef,
    removeAttachment,
    clearAttachments,
    handleFileInputChange,
    handlePaste,
    dragHandlers,
    openFilePicker,
  } = useDraftAttachments(onError);

  const focusAt = useCallback((pos: number) => {
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(pos, pos);
    });
  }, []);

  const ac = useComposerAutocomplete({
    body,
    caret,
    conversation: { type: "channel", id: channelId },
    mentionAgents,
    fetchSkills,
    setBody,
    setCaret,
    focusAt,
  });

  async function submit() {
    if (submitting) return;
    if (!title.trim() || (!body.trim() && attachments.length === 0)) return;
    onError(null);
    setSubmitting(true);
    const submittedBody = mentionDisplayNamesToHandles(body.trim(), mentionAgents);
    const submittedAttachments = attachments;
    const files = submittedAttachments.map((a) => a.file);
    try {
      const created = await onCreateThread({
        title: title.trim(),
        body: submittedBody,
        files,
        onUploadProgress: files.length > 0 ? setUploadProgress : undefined,
      });
      setTitle("");
      setBody("");
      setCaret(0);
      ac.resetAutocomplete();
      clearAttachments(submittedAttachments, false);
      revokeAttachmentPreviews(submittedAttachments);
      onCreated(created);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Create post failed");
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  }

  function handleBodyKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    ac.handleAutocompleteKeyDown(event);
  }

  return (
    <div
      className={cn(
        "mt-4 shrink-0 space-y-2 rounded-2xl border-2 border-border bg-card p-3 shadow-chunk-sm transition-colors",
        draggingFiles && "border-primary bg-primary/5",
      )}
      {...dragHandlers}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInputChange}
      />
      <Input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Title"
        aria-label="Post title"
      />
      <div className="relative">
        {ac.commandOpen ? (
          <CommandAutocompleteMenu
            commands={ac.commandMatches}
            selectedIndex={ac.commandIndex}
            showAgentBadge={mentionAgents.length > 1}
            onSelect={ac.insertCommand}
          />
        ) : null}
        {ac.mentionOpen ? (
          <MentionAutocompleteMenu
            agents={ac.mentionMatches}
            selectedIndex={ac.mentionIndex}
            onSelect={ac.insertMention}
          />
        ) : null}
        <textarea
          ref={textareaRef}
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onClick={(e) => setCaret(e.currentTarget.selectionStart ?? body.length)}
          onKeyDown={handleBodyKeyDown}
          onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? body.length)}
          onPaste={handlePaste}
          placeholder="Body"
          aria-label="Post body"
          rows={3}
          className="flex min-h-[80px] w-full rounded-xl border-2 border-input bg-card px-3 py-2 text-base placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
        />
      </div>
      <UploadProgressBar progress={uploadProgress} />
      <DraftAttachmentPreviews
        attachments={attachments}
        onRemove={removeAttachment}
        disabled={submitting}
      />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {mentionAgents.length > 1 ? (
        <p className="text-xs text-muted-foreground">
          Mention an @agent to make it the only member of this post. Others can be added from the
          Members panel later.
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-9 w-9 shrink-0"
          title="Attach files"
          aria-label="Attach files"
          disabled={submitting}
          onClick={openFilePicker}
        >
          <Paperclip className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          className="flex-1"
          disabled={submitting || !title.trim() || (!body.trim() && attachments.length === 0)}
          onClick={() => void submit()}
        >
          {submitting ? "Creating..." : "Create post"}
        </Button>
      </div>
    </div>
  );
}
