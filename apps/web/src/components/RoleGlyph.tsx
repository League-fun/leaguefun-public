import type { DraftRole } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";

/**
 * One glyph per draft role, drawn the same wherever a role is named: the
 * coin row's role buttons, the counters in "Your team", and the phone's
 * legend in the draft toolbar. A phone has no room for "Starter" beside a
 * price, so the glyph carries the role there — and it can only do that if
 * the counter beside the word "Starters" and the legend show the identical
 * mark. `data-glyph` is what lets a test pin that the three agree.
 *
 * Captain is the crown, the mark the coin lands under in the captain slot
 * (`Crown`, same path); Starter is the jersey, fantasy sport's "in the
 * lineup"; Super Sub is the substitution arrows.
 */
export interface RoleGlyphProps {
  role: DraftRole;
  /** The selected state: solid rather than outlined. */
  filled?: boolean;
  className?: string;
}

// `Crown.tsx`'s own path, fitted into the 24-unit box the other two use so
// the three sit on one baseline.
const CROWN_PATH =
  "M15.0078 0.0195312L21.5166 8.72559L30 5.68555L25.2598 16.667H4.74023L0 5.68555L8.4834 8.72559L14.9932 0.0195312V0L15 0.00976562L15.0078 0V0.0195312Z";

export function RoleGlyph({ role, filled = false, className }: RoleGlyphProps) {
  const classes = cx("shrink-0", className ?? "size-4");
  if (role === "captain") {
    return (
      <svg
        aria-hidden="true"
        data-glyph="captain"
        viewBox="0 0 24 24"
        className={classes}
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={filled ? 0 : 1.6}
        strokeLinejoin="round"
      >
        <path d={CROWN_PATH} transform="translate(1.2 5.2) scale(0.72)" />
      </svg>
    );
  }
  if (role === "player") {
    return (
      <svg
        aria-hidden="true"
        data-glyph="player"
        viewBox="0 0 24 24"
        className={classes}
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      >
        <path d="M8.5 3.5 3 6.5l2 4 2.5-1V20h9V9.5l2.5 1 2-4-5.5-3a3.5 3.5 0 0 1-7 0Z" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      data-glyph="reserve"
      viewBox="0 0 24 24"
      className={classes}
      fill="none"
      stroke="currentColor"
      strokeWidth={filled ? 2.5 : 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 8h13m0 0-3.5-3.5M17 8l-3.5 3.5M20 16H7m0 0 3.5-3.5M7 16l3.5 3.5" />
    </svg>
  );
}
