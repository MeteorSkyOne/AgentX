// React 19 callback ref shared by the project view and the bottom dock.
export function observeTerminalViewport(root: HTMLDivElement | null) {
  const viewport = window.visualViewport;
  if (!root || !viewport || !window.matchMedia("(max-width: 767px), (pointer: coarse)").matches) {
    return;
  }

  const update = () => {
    // The keyboard can shrink and pan the visual viewport without changing 100dvh.
    // Inset only the occluded part of this view, leaving its outer bounds stable.
    const { top, bottom } = root.getBoundingClientRect();
    const insetTop = Math.max(0, viewport.offsetTop - top);
    const insetBottom = Math.max(0, bottom - viewport.offsetTop - viewport.height);
    root.style.paddingTop = viewport.scale === 1 && insetTop ? `${insetTop}px` : "";
    root.style.paddingBottom = viewport.scale === 1 && insetBottom ? `${insetBottom}px` : "";
  };

  update();
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  return () => {
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
    root.style.paddingTop = "";
    root.style.paddingBottom = "";
  };
}
