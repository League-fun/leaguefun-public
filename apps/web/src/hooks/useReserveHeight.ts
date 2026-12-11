import { useLayoutEffect, useRef } from "react";

/**
 * Keeps an in-flow spacer as tall as a fixed bar, so the page's last row
 * scrolls clear of the bar. The bar's height depends on its text, its wrap
 * width and its state, so a fixed class cannot match every case.
 *
 * The height is set on the DOM node, as `host/miniapp.ts` sets the safe-area
 * variables: TSX takes no `style={{}}` (invariant 3). The spacer keeps its
 * class height where `ResizeObserver` is absent.
 */
export function useReserveHeight() {
  const spacerRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const spacer = spacerRef.current;
    const target = targetRef.current;
    if (!spacer || !target || typeof ResizeObserver === "undefined") return;

    const measure = () => {
      spacer.style.height = `${target.offsetHeight}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  return { spacerRef, targetRef };
}
