import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { computePrependScrollTop } from "../../stores/messagePages.ts";
import { cssEscapeValue, isNearViewportBottom } from "./messagePaneHelpers.ts";

export function useMessagePaneScroll(opts: {
  conversationKey: string;
  firstMsgId?: string;
  lastMsgId?: string;
  messageCount: number;
  streamFootprint: number;
  isLoading: boolean;
  isLoadingOlder: boolean;
  hasOlderMessages: boolean;
  firstMessageId?: string;
  onLoadOlder: () => boolean;
  onReachedBottom?: () => void;
}) {
  const {
    conversationKey,
    firstMsgId,
    lastMsgId,
    messageCount,
    streamFootprint,
    isLoading,
    isLoadingOlder,
    hasOlderMessages,
    firstMessageId,
    onLoadOlder,
    onReachedBottom,
  } = opts;

  const bottomRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement>(null);
  const olderAnchorMessageIDRef = useRef<string | null>(null);
  const prependMetricsRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const shouldStickToBottomRef = useRef(true);
  const rafIdRef = useRef<number | null>(null);
  const previousConversationKeyRef = useRef<string>(conversationKey);
  const [isAtBottom, setIsAtBottom] = useState(true);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
      }
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll sync must react to message/stream changes
  useLayoutEffect(() => {
    const conversationChanged = previousConversationKeyRef.current !== conversationKey;
    if (conversationChanged) {
      previousConversationKeyRef.current = conversationKey;
      olderAnchorMessageIDRef.current = null;
      prependMetricsRef.current = null;
      shouldStickToBottomRef.current = true;
      setIsAtBottom(true);
    }

    const viewport = viewportRef.current;
    const anchorID = olderAnchorMessageIDRef.current;
    if (anchorID && viewport) {
      const prevTop = viewport.scrollTop;
      const anchor = viewport.querySelector<HTMLElement>(
        `[data-message-id="${cssEscapeValue(anchorID)}"]`,
      );
      anchor?.scrollIntoView({ block: "start" });
      if (prependMetricsRef.current && viewport.scrollTop === prevTop) {
        viewport.scrollTop = computePrependScrollTop(
          prependMetricsRef.current.scrollTop,
          prependMetricsRef.current.scrollHeight,
          viewport.scrollHeight,
        );
      }
      if (!isLoadingOlder) {
        olderAnchorMessageIDRef.current = null;
        prependMetricsRef.current = null;
      }
      return;
    }

    if (shouldStickToBottomRef.current && rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        const vp = viewportRef.current;
        if (vp && shouldStickToBottomRef.current) {
          vp.scrollTop = vp.scrollHeight;
        }
      });
    }
  }, [conversationKey, firstMsgId, lastMsgId, messageCount, streamFootprint, isLoadingOlder]);

  function triggerLoadOlder() {
    if (isLoading || isLoadingOlder || !hasOlderMessages || !firstMessageId) {
      return;
    }
    const viewport = viewportRef.current;
    olderAnchorMessageIDRef.current = firstMessageId;
    if (viewport) {
      prependMetricsRef.current = {
        scrollTop: viewport.scrollTop,
        scrollHeight: viewport.scrollHeight,
      };
    }
    if (!onLoadOlder()) {
      olderAnchorMessageIDRef.current = null;
      prependMetricsRef.current = null;
    }
  }

  function handleScroll() {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const nearBottom = isNearViewportBottom(viewport);
    shouldStickToBottomRef.current = nearBottom;
    setIsAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
    if (nearBottom) {
      onReachedBottom?.();
    }

    if (viewport.scrollTop <= 80) {
      triggerLoadOlder();
    }
  }

  function scrollToBottom() {
    shouldStickToBottomRef.current = true;
    setIsAtBottom(true);
    bottomRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    if (viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
    onReachedBottom?.();
  }

  const jumpToMessage = useCallback((messageID: string) => {
    const target = viewportRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${cssEscapeValue(messageID)}"]`,
    );
    target?.scrollIntoView({ block: "center" });
  }, []);

  return {
    bottomRef,
    viewportRef,
    isAtBottom,
    triggerLoadOlder,
    handleScroll,
    scrollToBottom,
    jumpToMessage,
  };
}
