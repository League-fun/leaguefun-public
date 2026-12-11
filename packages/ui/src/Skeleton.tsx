import { cx } from "./cx";

/**
 * `sm` is the default, because most skeletons stand in for a text line or a
 * small chip. Every other value matches a specific shape: `full` for an avatar
 * circle or a pill button, `lg` for a card, `md` for a list row or a StatTile.
 */
const shapeClasses = {
  none: "rounded-none",
  sm: "rounded-sm",
  md: "rounded-md",
  lg: "rounded-lg",
  full: "rounded-full",
} as const;

export interface SkeletonProps {
  /** Tailwind utility classes for the size (e.g. "h-4 w-32"). Do not pass a
   * `rounded-*` class here — use `shape`. */
  className?: string;
  /**
   * Corner radius, as a mutually-exclusive class swap rather than an appended
   * override: Tailwind utility precedence comes from where a rule lands in the
   * compiled stylesheet, not from JSX class order, so a `rounded-full` in
   * `className` fighting a baked-in `rounded-sm` always loses —
   * `rounded-full`, `-lg` and `-md` all sort before `rounded-sm`. See
   * `StatTile`'s `plain` prop and `Sheet`'s `glass` prop for the same pattern.
   */
  shape?: keyof typeof shapeClasses;
}

/**
 * Placeholder block with a sheen sweeping across it. Hidden from the
 * accessibility tree.
 *
 * The sheen is a pseudo-element rather than a gradient on the block: a
 * gradient background would move the block's own paint, and `overflow-hidden`
 * keeps the sweep inside whatever `shape` the caller asked for.
 */
export function Skeleton({
  className = "h-4 w-full",
  shape = "sm",
}: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      data-slot="skeleton"
      className={cx(
        "relative block overflow-hidden bg-surface-bright",
        "after:absolute after:inset-0 after:animate-(--lf-anim-shimmer) after:bg-linear-to-r after:from-transparent after:via-text/8 after:to-transparent after:content-['']",
        shapeClasses[shape],
        className,
      )}
    />
  );
}
