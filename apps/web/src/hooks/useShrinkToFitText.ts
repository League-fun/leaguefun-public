import { useLayoutEffect, useRef, useState } from "react";

/**
 * Steps a text element down through a ladder of Tailwind text-size classes
 * until it fits on one line, so a long value degrades gracefully instead of
 * jumping straight to `truncate`'s ellipsis at a fixed size. The caller still
 * needs `truncate` on the element for the floor case: a value that doesn't
 * fit even at the ladder's smallest rung.
 *
 * A ladder of classes rather than a continuous `style.fontSize`, per
 * `@leaguefun/ui`'s own rule for a value that must vary at runtime — this
 * keeps every size Tailwind-extractable and on the app's type scale, with no
 * inline style in the rendered output (the DOM is probed with `classList`
 * directly during measurement, never `style={{}}` in JSX).
 *
 * Re-measures when `content` changes, when the parent's width changes (a
 * viewport resize or an orientation change), and once when the web fonts
 * finish loading (see the effect). A sibling that takes width from the
 * element leaves the parent's width as it was, so the caller passes
 * `layoutKey` for it.
 */
const SIZE_LADDER = [
  "text-2xl",
  "text-xl",
  "text-lg",
  "text-base",
  "text-sm",
] as const;
const [LARGEST_SIZE] = SIZE_LADDER;

export function useShrinkToFitText<T extends HTMLElement>(
  content: string,
  layoutKey?: string,
) {
  const ref = useRef<T>(null);
  const [sizeClass, setSizeClass] =
    useState<(typeof SIZE_LADDER)[number]>(LARGEST_SIZE);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `content` and `layoutKey` drive re-measuring when the text or its siblings change; the effect reads the current value off the DOM node, not the arguments.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const measure = () => {
      el.classList.remove(...SIZE_LADDER);
      let applied: (typeof SIZE_LADDER)[number] = LARGEST_SIZE;
      el.classList.add(applied);
      for (const rung of SIZE_LADDER.slice(1)) {
        if (el.scrollWidth <= el.clientWidth) break;
        el.classList.remove(applied);
        el.classList.add(rung);
        applied = rung;
      }
      setSizeClass(applied);
    };

    measure();
    // Observe the parent's width, never the element's own box. Each
    // measurement resizes the element, so observing it re-runs the
    // measurement on its own result. Where the browser resizes text itself
    // (Chrome's text scaling on Android) the rung can differ on each run, and
    // the size changed with no end (`docs/DECISIONS.md`, 2026-12-09, dApp
    // Store review). The parent's width does not depend on this text.
    const container = el.parentElement ?? el;
    let lastWidth = container.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      measure();
    });
    observer.observe(container);

    // A web font that lands after this first measurement changes the text's
    // width without changing the element's box, so the observer never fires
    // for it and a rung chosen against the fallback metrics would stand.
    // `document.fonts` is absent under jsdom, hence the guard.
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [content, layoutKey]);

  return { ref, sizeClass };
}
