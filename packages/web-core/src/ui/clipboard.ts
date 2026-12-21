/**
 * Copy plain text to the system clipboard with a synchronous `execCommand("copy")`
 * fallback for non-secure HTTP contexts (where `navigator.clipboard` is unavailable)
 * and browsers that reject async Clipboard API writes.
 */
export function copyTextWithExecCommand(text: string): void {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    throw new Error("Copy to clipboard failed");
  }
  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const mountParent =
    (activeElement?.closest('[role="dialog"]') as HTMLElement | null) ??
    document.body ??
    document.documentElement;
  if (!mountParent) {
    throw new Error("Copy to clipboard failed");
  }

  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.tabIndex = -1;
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.fontSize = "16px";
  textarea.style.opacity = "0";

  mountParent.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) {
      throw new Error("Copy to clipboard failed");
    }
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        try {
          selection.addRange(range);
        } catch {
          // Ignore detached ranges if the DOM changed during copy.
        }
      }
    }
    activeElement?.focus({ preventScroll: true });
  }
}

export async function copyTextToClipboard(text: string): Promise<void> {
  let clipboardError: unknown = null;
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (err) {
      clipboardError = err;
    }
  }

  try {
    copyTextWithExecCommand(text);
  } catch (fallbackError) {
    throw clipboardError ?? fallbackError;
  }
}
