import { afterAll, afterEach, beforeAll } from "bun:test";
import { Window } from "happy-dom";

const PRESERVED_RUNTIME_GLOBALS = new Set([
  "Array",
  "ArrayBuffer",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Blob",
  "Boolean",
  "Buffer",
  "Bun",
  "ByteLengthQueuingStrategy",
  "CountQueuingStrategy",
  "Crypto",
  "CryptoKey",
  "DataView",
  "Date",
  "Error",
  "EvalError",
  "EventTarget",
  "File",
  "Float32Array",
  "Float64Array",
  "FormData",
  "Function",
  "Headers",
  "Infinity",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "MessageChannel",
  "MessagePort",
  "NaN",
  "Number",
  "Object",
  "Promise",
  "Proxy",
  "RangeError",
  "ReadableStream",
  "ReferenceError",
  "Reflect",
  "RegExp",
  "Request",
  "Response",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Symbol",
  "SyntaxError",
  "TextDecoder",
  "TextEncoder",
  "TransformStream",
  "TypeError",
  "URIError",
  "URL",
  "URLSearchParams",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "WeakMap",
  "WeakSet",
  "WebSocket",
  "WritableStream",
  "AbortController",
  "AbortSignal",
]);

const LOWERCASE_DOM_KEYS = [
  "window",
  "self",
  "document",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

type SavedDescriptor = {
  existed: boolean;
  descriptor?: PropertyDescriptor;
};

function saveAndSet(saved: Map<string, SavedDescriptor>, key: string, value: unknown): void {
  if (!saved.has(key)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    saved.set(key, {
      existed: descriptor !== undefined,
      descriptor,
    });
  }
  Object.defineProperty(globalThis, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function installDomTestEnvironment() {
  const downloads: string[] = [];
  function captureDownload(event: MouseEvent) {
    // Happy DOM otherwise navigates the shared window to the blob URL, changing its origin.
    if (
      event.target instanceof HTMLAnchorElement &&
      event.target.hasAttribute("download") &&
      !event.defaultPrevented
    ) {
      event.preventDefault();
      downloads.push(event.target.download);
    }
  }

  let happyWindow: Window | null = null;
  let savedDescriptors = new Map<string, SavedDescriptor>();
  let cleanupRtl: (() => void) | null = null;

  beforeAll(async () => {
    savedDescriptors = new Map();
    happyWindow = new Window({ url: "http://localhost/" });
    const win = happyWindow as unknown as Record<string, unknown>;

    for (const key of Object.getOwnPropertyNames(happyWindow)) {
      if (!/^[A-Z]/.test(key)) continue;
      if (PRESERVED_RUNTIME_GLOBALS.has(key)) continue;
      const val = win[key];
      if (val !== undefined) {
        saveAndSet(savedDescriptors, key, val);
      }
    }

    for (const key of LOWERCASE_DOM_KEYS) {
      if (key === "window" || key === "self") {
        saveAndSet(savedDescriptors, key, happyWindow);
      } else if (key === "IS_REACT_ACT_ENVIRONMENT") {
        saveAndSet(savedDescriptors, key, true);
      } else if (key === "getComputedStyle") {
        saveAndSet(savedDescriptors, key, happyWindow.getComputedStyle.bind(happyWindow));
      } else if (key === "requestAnimationFrame") {
        saveAndSet(savedDescriptors, key, (cb: FrameRequestCallback): number => {
          return setTimeout(() => cb(performance.now()), 0) as unknown as number;
        });
      } else if (key === "cancelAnimationFrame") {
        saveAndSet(savedDescriptors, key, (id: number): void => {
          clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
        });
      } else if (key === "matchMedia") {
        saveAndSet(
          savedDescriptors,
          key,
          win.matchMedia ??
            ((query: string) => ({
              matches: false,
              media: query,
              onchange: null,
              addListener: () => {},
              removeListener: () => {},
              addEventListener: () => {},
              removeEventListener: () => {},
              dispatchEvent: () => false,
            })),
        );
      } else {
        saveAndSet(savedDescriptors, key, win[key]);
      }
    }

    if (typeof win.PointerEvent === "undefined") {
      saveAndSet(savedDescriptors, "PointerEvent", happyWindow.MouseEvent);
    }

    const htmlProto = happyWindow.HTMLElement.prototype as unknown as Record<string, unknown>;
    if (typeof htmlProto.scrollIntoView !== "function") {
      htmlProto.scrollIntoView = () => {};
    }
    if (typeof htmlProto.hasPointerCapture !== "function") {
      htmlProto.hasPointerCapture = () => false;
    }
    if (typeof htmlProto.setPointerCapture !== "function") {
      htmlProto.setPointerCapture = () => {};
    }
    if (typeof htmlProto.releasePointerCapture !== "function") {
      htmlProto.releasePointerCapture = () => {};
    }

    document.addEventListener("click", captureDownload);
    const rtl = await import("@testing-library/react/pure");
    cleanupRtl = rtl.cleanup;
  });

  afterEach(() => {
    cleanupRtl?.();
    downloads.length = 0;
    if (happyWindow) {
      happyWindow.localStorage.clear();
      happyWindow.sessionStorage.clear();
      happyWindow.document.body.innerHTML = "";
      happyWindow.document.documentElement.className = "";
      happyWindow.document.documentElement.style.colorScheme = "";
    }
  });

  afterAll(async () => {
    document.removeEventListener("click", captureDownload);
    cleanupRtl?.();
    cleanupRtl = null;
    await new Promise((resolve) => setTimeout(resolve, 15));
    if (happyWindow) {
      await happyWindow.close();
      happyWindow = null;
    }
    for (const [key, saved] of savedDescriptors.entries()) {
      if (saved.existed && saved.descriptor) {
        Object.defineProperty(globalThis, key, saved.descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    savedDescriptors.clear();
  });

  return { downloads };
}

// Stores survive a fresh Happy DOM window when Bun runs several suites in a single process.
export async function resetChatTestStores() {
  const { useAuthStore } = await import("../src/stores/authStore.ts");
  const { useNavStore } = await import("../src/stores/navStore.ts");
  const { useStreamStore } = await import("../src/stores/streamStore.ts");
  const { useChatStore } = await import("../src/stores/chatStore.ts");
  const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

  useAuthStore.getState().clearSession();
  useNavStore.getState().reset();
  useStreamStore.getState().reset();
  useChatStore.getState().reset();
  usePreferencesStore.getState().reset();
}

// Bun exposes preconnect on fetch. Test responses must never open a network connection.
export function stubFetch(
  handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): typeof fetch {
  return Object.assign(handler, { preconnect() {} });
}
