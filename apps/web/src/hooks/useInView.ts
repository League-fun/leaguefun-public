import { useEffect, useState } from "react";

/**
 * Whether an element has entered the viewport, once. It stays true after the
 * first sighting: a read paid for a card is not unpaid by scrolling on.
 *
 * The caller attaches the returned `ref`. A callback ref rather than a
 * `RefObject`, because `.current` is filled in after the render that would
 * observe it: an element mounted behind a condition would never be observed,
 * and the caller would wait for a sighting that cannot arrive.
 *
 * `rootMargin` starts the read a little before the card is on screen, so the
 * figures are there when it arrives. Where the browser has no
 * `IntersectionObserver` (jsdom), everything counts as in view.
 */
export function useInView(rootMargin = "200px"): {
  ref: (node: Element | null) => void;
  inView: boolean;
} {
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  // State, not a ref: the observed element must re-run the effect when it
  // arrives, which is the whole point of the callback ref.
  const [node, setNode] = useState<Element | null>(null);

  useEffect(() => {
    if (inView || node === null) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setInView(true);
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, rootMargin, inView]);

  return { ref: setNode, inView };
}
