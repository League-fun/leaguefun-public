import type { ReactNode } from "react";
import { cx } from "./cx";
import { Skeleton } from "./Skeleton";

/**
 * StatTile — one number with a label. The unit of a stats row.
 *
 * The value is `tabular-nums`, so a row of tiles does not jitter as numbers
 * change.
 */

const toneClasses = {
  default: "text-text",
  accent: "text-accent",
  muted: "text-text-muted",
} as const;

/**
 * `sm` exists because a three-across tile row inside a card leaves about 120px
 * per tile, where a display-font `text-lg` money value clips. Clipping a
 * number on a page about money is worse than shrinking it.
 */
const valueSizeClasses = {
  sm: "text-base",
  md: "text-lg",
} as const;

export interface StatTileProps {
  label: string;
  /** Pass a formatted string — this component never formats money. */
  value: ReactNode;
  /** Secondary line under the value (a delta, a qualifier). */
  hint?: ReactNode;
  tone?: keyof typeof toneClasses;
  size?: keyof typeof valueSizeClasses;
  /** Renders a placeholder of the right shape instead of the value. */
  loading?: boolean;
  /**
   * Drops the tile's own fill and corner radius so it can sit inside a
   * container that already draws them — tiles divided by hairlines inside one
   * bordered card, where each tile must not paint its own background.
   *
   * A mutually-exclusive class swap, not an appended override: Tailwind
   * utility precedence comes from where a rule lands in the compiled
   * stylesheet, not from JSX class order, so a caller passing
   * `className="rounded-none bg-transparent"` to fight the default wins only
   * on the alphabetical accident of the class names and flips if either name
   * changes. See `Sheet`'s `glass` prop for the same pattern.
   */
  plain?: boolean;
  className?: string;
}

export function StatTile({
  label,
  value,
  hint,
  tone = "default",
  size = "md",
  loading = false,
  plain = false,
  className,
}: StatTileProps) {
  return (
    <div
      className={cx(
        "flex min-w-0 flex-col gap-0.5 px-3 py-2.5",
        plain ? null : "rounded-md bg-surface-bright/60",
        className,
      )}
    >
      <span className="truncate text-xs font-medium text-text-muted uppercase tracking-wide">
        {label}
      </span>
      {loading ? (
        <Skeleton className="mt-1 h-5 w-16" />
      ) : (
        <span
          className={cx(
            "truncate font-display font-bold tabular-nums",
            valueSizeClasses[size],
            toneClasses[tone],
          )}
        >
          {value}
        </span>
      )}
      {hint && !loading ? (
        <span className="truncate text-xs text-text-muted">{hint}</span>
      ) : null}
    </div>
  );
}
