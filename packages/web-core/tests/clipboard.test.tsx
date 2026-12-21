import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

import { copyTextToClipboard, copyTextWithExecCommand } from "../src/ui/clipboard.ts";

let originalClipboardDescriptor: PropertyDescriptor | undefined;
let originalExecCommandDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
});

function restoreClipboardGlobals() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  document.body.innerHTML = "";
}

afterEach(() => {
  restoreClipboardGlobals();
});

describe("clipboard helpers", () => {
  test("uses navigator.clipboard.writeText when available", async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
      configurable: true,
    });

    await copyTextToClipboard("hello modern clipboard");
    expect(writes).toEqual(["hello modern clipboard"]);
  });

  test("falls back synchronously to execCommand when navigator.clipboard is unavailable (HTTP)", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    button.textContent = "Copy";
    dialog.appendChild(button);

    const paragraph = document.createElement("p");
    paragraph.textContent = "Selected text";
    dialog.appendChild(paragraph);
    document.body.appendChild(dialog);
    button.focus();

    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    let capturedValue = "";
    let mountedInsideDialog = false;
    Object.defineProperty(document, "execCommand", {
      value: (command: string) => {
        if (command !== "copy") return false;
        const active = document.activeElement as HTMLTextAreaElement | null;
        capturedValue = active?.value ?? "";
        mountedInsideDialog = Boolean(active?.closest('[role="dialog"]'));
        return true;
      },
      configurable: true,
    });

    await copyTextToClipboard("thr_12345");

    expect(capturedValue).toBe("thr_12345");
    expect(mountedInsideDialog).toBe(true);
    expect(document.querySelectorAll("textarea").length).toBe(0);
    expect(document.activeElement).toBe(button);
  });

  test("falls back to execCommand when navigator.clipboard.writeText rejects", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("Permission denied");
        },
      },
      configurable: true,
    });

    let capturedValue = "";
    Object.defineProperty(document, "execCommand", {
      value: (command: string) => {
        if (command !== "copy") return false;
        const active = document.activeElement as HTMLTextAreaElement | null;
        capturedValue = active?.value ?? "";
        return true;
      },
      configurable: true,
    });

    await copyTextToClipboard("fallback body");
    expect(capturedValue).toBe("fallback body");
  });

  test("rethrows original clipboard error when both async clipboard and execCommand fail", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("Clipboard denied");
        },
      },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: () => false,
      configurable: true,
    });

    await expect(copyTextToClipboard("blocked")).rejects.toThrow("Clipboard denied");
  });

  test("throws when execCommand is missing or returns false without navigator.clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: undefined,
      configurable: true,
    });

    expect(() => copyTextWithExecCommand("no exec")).toThrow("Copy to clipboard failed");
    await expect(copyTextToClipboard("no exec")).rejects.toThrow("Copy to clipboard failed");

    Object.defineProperty(document, "execCommand", {
      value: () => false,
      configurable: true,
    });
    await expect(copyTextToClipboard("false exec")).rejects.toThrow("Copy to clipboard failed");
  });
});
