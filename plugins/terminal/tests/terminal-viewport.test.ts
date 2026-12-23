import { expect, spyOn, test } from "bun:test";
import { installDomTestEnvironment } from "../../../packages/web-core/tests/setup-dom.ts";
import { observeTerminalViewport } from "../src/web/terminalViewport.ts";

installDomTestEnvironment();

test("mobile terminal tracks only the part obscured by the keyboard and detaches listeners", () => {
  const root = document.createElement("div");
  let bottom = 844;
  root.getBoundingClientRect = () => new DOMRect(0, 48, 390, bottom - 48);
  const viewport = Object.assign(new window.EventTarget(), {
    height: 524,
    offsetTop: 0,
    scale: 1,
  });
  const mobile = window.matchMedia("(min-width: 1px)");
  const media = spyOn(window, "matchMedia");
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  try {
    // Desktop layout is unaffected even if the visual viewport differs.
    expect(observeTerminalViewport(root)).toBeUndefined();
    media.mockReturnValue(mobile);
    const dispose = observeTerminalViewport(root);
    expect(root.style.paddingBottom).toBe("320px");

    viewport.offsetTop = 90;
    viewport.dispatchEvent(new Event("scroll"));
    expect(root.style.paddingTop).toBe("42px");
    expect(root.style.paddingBottom).toBe("230px");

    viewport.scale = 2;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.paddingTop).toBe("");
    expect(root.style.paddingBottom).toBe("");

    // Some browsers resize the layout as well. Avoid subtracting the keyboard twice.
    viewport.scale = 1;
    viewport.offsetTop = 0;
    bottom = viewport.height;
    window.dispatchEvent(new Event("resize"));
    expect(root.style.paddingBottom).toBe("");

    bottom = 844;
    window.dispatchEvent(new Event("resize"));
    expect(root.style.paddingBottom).toBe("320px");
    viewport.height = bottom;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.paddingBottom).toBe("");

    dispose?.();
    viewport.height = 480;
    viewport.dispatchEvent(new Event("scroll"));
    viewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(root.style.paddingBottom).toBe("");
  } finally {
    media.mockRestore();
    Reflect.deleteProperty(window, "visualViewport");
  }
});
