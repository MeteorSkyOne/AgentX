import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { TerminalSplitSide } from "./splitPaneState.ts";

export function useTerminalSplitDrag(
  sessionCount: number,
  onSplit: (sessionId: string, side: TerminalSplitSide) => void,
) {
  const [dropSide, setDropSide] = useState<TerminalSplitSide | null>(null);
  const splitDropzoneRef = useRef<HTMLDivElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const dragRef = useRef<{
    dragging: boolean;
    startX: number;
    startY: number;
    sessionId: string;
  } | null>(null);
  const suppressTabClickRef = useRef(false);

  useEffect(() => () => cleanupRef.current?.(), []);

  const splitSideForPoint = useCallback(
    (clientX: number, clientY: number): TerminalSplitSide | null => {
      const rect = splitDropzoneRef.current?.getBoundingClientRect();
      if (!rect) return null;
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      return clientX - rect.left < rect.width / 2 ? "left" : "right";
    },
    [],
  );

  const startTabMouseDrag = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, sessionId: string) => {
      if (event.button !== 0 || sessionCount < 2) return;
      cleanupRef.current?.();
      dragRef.current = {
        dragging: false,
        startX: event.clientX,
        startY: event.clientY,
        sessionId,
      };

      const cleanup = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
        cleanupRef.current = null;
      };
      const finish = (apply: boolean, clientX: number, clientY: number) => {
        const drag = dragRef.current;
        dragRef.current = null;
        setDropSide(null);
        cleanup();
        if (!drag?.dragging) return;
        suppressTabClickRef.current = true;
        setTimeout(() => {
          suppressTabClickRef.current = false;
        }, 0);
        if (apply) {
          const side = splitSideForPoint(clientX, clientY);
          if (side) onSplit(drag.sessionId, side);
        }
      };
      const onMove = (me: MouseEvent) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (!drag.dragging && Math.hypot(me.clientX - drag.startX, me.clientY - drag.startY) < 6) {
          return;
        }
        drag.dragging = true;
        setDropSide(splitSideForPoint(me.clientX, me.clientY));
        me.preventDefault();
      };
      const onUp = (ue: MouseEvent) => finish(true, ue.clientX, ue.clientY);
      const onBlur = () => finish(false, 0, 0);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onBlur);
      cleanupRef.current = cleanup;
    },
    [sessionCount, onSplit, splitSideForPoint],
  );

  return {
    dropSide,
    splitDropzoneRef,
    suppressTabClickRef,
    startTabMouseDrag,
  };
}
