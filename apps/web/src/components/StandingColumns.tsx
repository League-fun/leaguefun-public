import { cx } from "@leaguefun/ui";
import type { ReactNode } from "react";

/**
 * The trailing half of a standings row and of its header — one component for
 * both, and for the league detail page and the winners reveal, so a column
 * label cannot drift off the value it names.
 *
 * The `sm` breakpoint is a product decision (docs/DECISIONS.md #61 B2): two
 * labelled columns from `sm` up, payout alone below it, because payout is the
 * immediate money fact. Below `sm` each caller shows LP under the player's
 * name instead (docs/DECISIONS.md, 2026-09-10), so the column and that copy
 * must stay exact complements.
 *
 * Fixed widths apply from `sm` up only. On mobile an 80px payout column eats
 * into a name that already shares a 320px row with a 76px rank plate, and
 * right-alignment lines up the header and the value without one.
 */
export interface StandingColumnsProps {
  /** The LP cell, or the "LP" label when this is the header. */
  lp: ReactNode;
  /** The payout cell, or the "Payout" label when this is the header. */
  payout: ReactNode;
  className?: string;
}

export function StandingColumns({
  lp,
  payout,
  className,
}: StandingColumnsProps) {
  return (
    <span className={cx("flex items-center justify-end gap-3", className)}>
      <span className="hidden text-right whitespace-nowrap sm:inline-block sm:w-20">
        {lp}
      </span>
      <span className="text-right whitespace-nowrap sm:w-20">{payout}</span>
    </span>
  );
}
