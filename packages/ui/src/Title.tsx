import type { ReactNode } from "react";
import { cx } from "./cx";

/**
 * Titles. One component for the app's heading treatment — Unbounded,
 * uppercase, weight 600-700 — so a new heading cannot ship in the wrong face.
 *
 *   hero    → Figma's 64px "WELCOME PAGE TITLE", responsively clamped
 *   page    → 40px/600 from `sm`, 28px below it, centered, max-width 1240px —
 *             production's fixed 40px reads as oversized on a phone, where the
 *             viewport itself is under 400px
 *   section → 24px/600
 *   panel   → 18px/600, no shadow
 *   card    → 18px/700 + a dark text-shadow
 *
 * `card` carries the shadow because that title sits on a photographic hero
 * image, where unshadowed white text is unreadable over a light frame.
 * `panel` is the same size for a heading on a flat surface, where the shadow
 * reads as smudge.
 *
 * `hero` (Font 557:392, `--lf-text-5xl`) is the one heading that shares a line
 * with a fixed-size wordmark image (`LeagueFunWordmark`,
 * `h-[clamp(18px,7.5vw,49px)]`), so a flat `text-5xl` drifts out of sync below
 * desktop: the image shrinks with the viewport and a fixed font-size does not.
 * `clamp(24px,9.8vw,64px)` mirrors the image's curve, scaled by the ratio
 * between a 64px Unbounded string's measured cap-height (~50px) and the
 * wordmark's 49px maximum.
 *
 * Line height is `leading-display` (1.24), which every Unbounded style in
 * Figma sets — 64/79.36, 40/49.6, 24/29.76, 20/24.8. `leading-none` clips the
 * descenders of a title that wraps to a second line, which at 40px is most of
 * them on a phone.
 */

const levelClasses = {
  hero: "text-[clamp(24px,9.8vw,64px)] font-semibold",
  page: "text-[28px] sm:text-4xl font-semibold",
  section: "text-2xl font-semibold",
  panel: "text-lg font-semibold",
  card: "text-lg font-bold [text-shadow:0_2px_8px_rgba(0,0,0,0.8)]",
} as const;

export type TitleLevel = keyof typeof levelClasses;

export interface TitleProps {
  children: ReactNode;
  level?: TitleLevel;
  /** Heading rank. Choose for document structure, not for size. */
  as?: "h1" | "h2" | "h3" | "h4";
  /**
   * `page` and `hero` alone carry a layout of their own: centered inside a
   * 1240px measure. `align="start"` drops that layout for a screen heading
   * that belongs in the content flow. It is a no-op on the other levels, which
   * set no alignment and inherit one.
   */
  align?: "center" | "start";
  className?: string;
}

export function Title({
  children,
  level = "section",
  as: Component = "h2",
  align = "center",
  className,
}: TitleProps) {
  return (
    <Component
      className={cx(
        // Balanced lines: a wrapped title must not leave one word alone.
        "font-display uppercase leading-display text-balance text-text",
        levelClasses[level],
        // Only the page-like levels center themselves, so only they un-center.
        (level === "page" || level === "hero") &&
          align === "center" &&
          "text-center mx-auto max-w-[1240px]",
        className,
      )}
    >
      {children}
    </Component>
  );
}
