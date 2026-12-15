import type { ConversationType } from "@agentx/protocol";
import { useMemo } from "react";
import type { ActiveStreamRun, ScopedPendingQuestion } from "../../stores/streamMerge.ts";
import {
  selectQuestionsForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../../stores/streamStore.ts";

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 80;
const EMPTY_RUNS: ActiveStreamRun[] = [];
const EMPTY_QUESTIONS: ScopedPendingQuestion[] = [];

export function isNearViewportBottom(viewport: HTMLElement): boolean {
  const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  return distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
}

export function cssEscapeValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/"/g, '\\"');
}

export function useLiveConversationStream(opts: {
  convType?: ConversationType;
  convId?: string;
  streaming?: ActiveStreamRun[];
  pendingQuestions?: ScopedPendingQuestion[];
}): {
  liveStreaming: ActiveStreamRun[];
  liveQuestions: ScopedPendingQuestion[];
} {
  const { convType, convId, streaming, pendingQuestions } = opts;
  const subscribedRuns = useStreamStore((s) =>
    streaming === undefined && convType && convId ? s.runs : null,
  );
  const subscribedQuestions = useStreamStore((s) =>
    pendingQuestions === undefined && convType && convId ? s.pendingQuestions : null,
  );

  const liveStreaming = useMemo(
    () =>
      streaming ??
      (subscribedRuns && convType && convId
        ? selectRunsForConversation(subscribedRuns, convType, convId)
        : EMPTY_RUNS),
    [streaming, subscribedRuns, convType, convId],
  );

  const liveQuestions = useMemo(
    () =>
      pendingQuestions ??
      (subscribedQuestions && convType && convId
        ? selectQuestionsForConversation(subscribedQuestions, convType, convId)
        : EMPTY_QUESTIONS),
    [pendingQuestions, subscribedQuestions, convType, convId],
  );

  return { liveStreaming, liveQuestions };
}
