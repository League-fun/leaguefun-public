import type { ReactNode } from "react";
import { cx } from "./cx";
import { Skeleton } from "./Skeleton";

/**
 * DataStat — a label over a large figure, both in the body face.
 *
 * Figma's "Data Output" pair: a 20px "Body 1" label over a Space Grotesk
 * medium figure at 40px ("Data Output 2") or 64px ("Data Output 1"). It is not
 * `StatTile`. That tile is a small uppercase label over an 18px display-face
 * value on its own fill. This is a bare figure at two to three times that
 * size, with no fill, for the profile's stat row, streak counter and
 * past-league cards (Figma 1055:699, 1055:729, 1055:817).
 *
 * The figure steps down one size on a phone, where a 64px number does not fit
 * beside its neighbours at 390px.
 */
const sizeClasses = {
  md: "text-3xl sm:text-4xl",
  lg: "text-4xl sm:text-5xl",
} as const;

export interface DataStatProps {
  label: string;
  /** Pass a formatted string — this component never formats money. */
  value: ReactNode;
  size?: keyof typeof sizeClasses;
  /** A line under the figure, such as "6W · 0L". */
  hint?: ReactNode;
  /** Renders a placeholder of the right shape instead of the figure. */
  loading?: boolean;
  className?: string;
}

export function DataStat({
  label,
  value,
  size = "md",
  hint,
  loading = false,
  className,
}: DataStatProps) {
  return (
    <div className={cx("flex min-w-0 flex-col gap-1.5 sm:gap-2.5", className)}>
      <span className="text-base text-text sm:text-xl">{label}</span>
      {loading ? (
        <Skeleton className={cx("w-24", size === "lg" ? "h-12" : "h-8")} />
      ) : (
        // Wraps rather than truncates: a clipped "$1,234…" hides the figure the
        // stat exists to show, and a money figure has no space to break at.
        <span
          className={cx(
            "min-w-0 font-medium leading-tight tabular-nums text-text [overflow-wrap:anywhere]",
            sizeClasses[size],
          )}
        >
          {value}
        </span>
      )}
      {/* Presence, not truthiness: a count of 0 is a hint. */}
      {hint !== undefined && hint !== null && !loading ? (
        <span className="truncate text-xs text-text-muted">{hint}</span>
      ) : null}
    </div>
  );
}
