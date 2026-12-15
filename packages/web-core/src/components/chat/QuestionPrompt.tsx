import { lazy, Suspense, useContext, useRef, useState } from "react";
import type { ScopedPendingQuestion } from "../../stores/streamMerge.ts";
import { Avatar, AvatarFallback } from "../../ui/avatar.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Textarea } from "../../ui/textarea.tsx";
import { AgentAvatar, agentKindColor } from "../AgentAvatar.tsx";
import {
  displayMentionLabels,
  MentionLabelsContext,
  messageBodyClassName,
} from "./markdownHelpers.ts";

const MarkdownRenderer = lazy(() =>
  import("./MarkdownRenderer.tsx").then((m) => ({ default: m.MarkdownRenderer })),
);

export function QuestionPrompt({
  question,
  agentName,
  agentKind,
  agentID,
  hideAvatar,
  onSubmit,
}: {
  question: ScopedPendingQuestion;
  agentName?: string;
  agentKind?: string;
  agentID?: string;
  hideAvatar?: boolean;
  onSubmit: (answer: string) => void | Promise<void>;
}) {
  const [answer, setAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const mentionLabels = useContext(MentionLabelsContext);
  const label = agentName ?? "Agent";

  async function handleSubmit(explicitAnswer?: string) {
    if (submitting) return;
    const value = explicitAnswer ?? answer;
    setSubmitting(true);
    try {
      await onSubmit(value);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      data-question-id={question.questionId}
      className="group flex min-w-0 max-w-full gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-3 md:gap-4"
    >
      {!hideAvatar &&
        (agentID ? (
          <AgentAvatar
            agentID={agentID}
            kind={agentKind ?? "fake"}
            size="md"
            className="shrink-0"
          />
        ) : (
          <Avatar className="h-10 w-10 shrink-0 border-2 border-border">
            <AvatarFallback
              className={cn("text-sm text-white", agentKindColor(agentKind ?? "fake"))}
            >
              ?
            </AvatarFallback>
          </Avatar>
        ))}

      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{label}</span>
          <Badge variant="secondary" className="text-xs">
            BOT
          </Badge>
          <Badge
            variant="outline"
            className="border-amber-300 text-xs text-amber-600 dark:border-amber-600 dark:text-amber-400"
          >
            QUESTION
          </Badge>
        </div>
        <div className={messageBodyClassName} data-testid="question-body">
          <Suspense fallback={<p>{displayMentionLabels(question.question, mentionLabels)}</p>}>
            <MarkdownRenderer text={question.question} mentionLabels={mentionLabels} />
          </Suspense>
        </div>
        {question.options && question.options.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {question.options.map((opt) => (
              <Button
                key={opt.label}
                type="button"
                variant={answer === opt.label ? "default" : "outline"}
                size="sm"
                onClick={() => setAnswer(opt.label)}
                disabled={submitting}
              >
                <span>{opt.label}</span>
                {opt.description && (
                  <span className="ml-1 text-xs text-muted-foreground">
                    <span aria-hidden="true">— </span>
                    <span>{opt.description}</span>
                  </span>
                )}
              </Button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="Type your response..."
            className="max-h-[120px] min-h-[40px] resize-none text-sm"
            rows={1}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = performance.now();
            }}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                isComposingRef.current ||
                performance.now() - lastCompositionEndAtRef.current < 40
              ) {
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            disabled={submitting}
          />
          <Button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting}
            size="sm"
            className="shrink-0"
          >
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}
