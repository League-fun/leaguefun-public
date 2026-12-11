import { cx } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { useInView } from "../hooks/useInView";

/**
 * A block that rises in once, when it first enters the viewport.
 *
 * It waits at `opacity: 0` only under `motion-safe`, so a reader who asked
 * for reduced motion gets the block at once. The recipe fills backwards, so
 * a settled block carries no transform (see the recipe note in index.css).
 */

/** The margin holds the reveal until the block is clear of the bottom edge. */
const ROOT_MARGIN = "0px 0px -12% 0px";

/** Complete class literals: a computed delay would need an inline style. */
const DELAY = {
  0: "",
  1: "[animation-delay:90ms]",
  2: "[animation-delay:180ms]",
  3: "[animation-delay:270ms]",
} as const;

export type RevealStep = keyof typeof DELAY;

export interface RevealProps {
  children: ReactNode;
  as?: "div" | "li" | "section";
  /** An anchor target, for a section the header links to. */
  id?: string;
  /** The block's place in a row that rises one after another. */
  step?: RevealStep;
  className?: string;
}

/** The classes of a block that is waiting, or rising, for a caller's own element. */
export function revealClasses(shown: boolean, step: RevealStep = 0): string {
  return shown
    ? cx("animate-(--lf-anim-reveal)", DELAY[step])
    : "motion-safe:opacity-0";
}

export function Reveal({
  children,
  as: Component = "div",
  id,
  step = 0,
  className,
}: RevealProps) {
  const { ref, inView } = useInView(ROOT_MARGIN);
  return (
    <Component
      ref={ref}
      id={id}
      className={cx(revealClasses(inView, step), className)}
    >
      {children}
    </Component>
  );
}

/** For a block with parts that answer to one sighting, such as a bar chart. */
export function useReveal() {
  return useInView(ROOT_MARGIN);
}
