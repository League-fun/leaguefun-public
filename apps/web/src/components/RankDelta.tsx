import { type RankMovement, rankMovementLabel } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";

/**
 * The rank-change arrow beside a leaderboard rank (docs/DECISIONS.md #61 C1).
 *
 * An unknown movement renders nothing — not a dash, not a flat arrow. A player
 * newer than the last daily snapshot has no measured movement, and a neutral
 * glyph would claim they did not move, which is false.
 *
 * A flat movement renders nothing either: most rows do not move, and a column
 * of identical dashes is not worth its width.
 *
 * Flat and unknown stay distinct in the data — `rankMovement` keeps them apart
 * and `rankMovementLabel` can say "No change since yesterday" for a caller
 * that wants it. This component does not.
 */
export interface RankDeltaProps {
  movement: RankMovement;
  className?: string;
}

export function RankDelta({ movement, className }: RankDeltaProps) {
  if (movement.direction === "unknown" || movement.direction === "flat") {
    return null;
  }

  const up = movement.direction === "up";
  const label = rankMovementLabel(movement);

  return (
    <span
      className={cx(
        "inline-flex items-center gap-0.5 text-[11px] font-semibold tabular-nums",
        up ? "text-success" : "text-danger",
        className,
      )}
    >
      {/* Decorative: `label` below is the accessible text. */}
      <svg
        aria-hidden="true"
        viewBox="0 0 12 12"
        fill="currentColor"
        className="size-2.5"
      >
        {up ? <path d="M6 2 11 9H1z" /> : <path d="M6 10 1 3h10z" />}
      </svg>
      <span aria-hidden="true">{movement.places}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
