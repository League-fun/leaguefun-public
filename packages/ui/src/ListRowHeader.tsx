import type { ReactNode } from "react";
import { cx } from "./cx";

/**
 * ListRowHeader — column labels for a list of `ListRow`s. A standings list is
 * a table that gave up its `<table>` to fit on a phone, and lost the header
 * row with it (`docs/DECISIONS.md` #61 C5).
 *
 * `DataTable` is the wrong answer here: it owns a `min-w` and its own
 * horizontal scroll box, which suits an admin table with six real columns and
 * not a standings list in a sheet at 320px, where the row must reflow rather
 * than scroll sideways.
 *
 * It mirrors `ListRow`'s box model slot for slot — same `px-3`, same `gap-3`,
 * same leading / flexible / trailing arrangement — so a label lands over the
 * column it names. The two files have to change together or a header drifts
 * off its column.
 *
 * The leading slot cannot self-align, because a row's leading content is
 * caller-chosen (a rank plate, an avatar, both). A caller that labels it owns
 * matching the width; a caller that does not lets `title` span the whole left
 * side, which is usually the honest label ("Player" names the rank and the
 * name together).
 *
 * No `<th>`, because there is no `<table>` to put one in, and a
 * `role="columnheader"` outside a grid is a lie screen readers punish. The
 * labels repeat what each row already states, so they are `aria-hidden` by
 * default; `announce` opts a genuinely non-obvious column back in.
 */
export interface ListRowHeaderProps {
  /** Sits over `ListRow`'s leading slot. Caller owns matching its width. */
  leading?: ReactNode;
  /** Spans the row's flexible middle — and, with no `leading`, the left edge. */
  title: ReactNode;
  /** Sits over `ListRow`'s trailing slot. Right-aligned, like the values. */
  trailing?: ReactNode;
  /**
   * Expose the labels to assistive tech. Off by default: every row already
   * says "12.5 LP" and "$40" in its own text, so reading "LP / PAYOUT" once at
   * the top gains nothing.
   */
  announce?: boolean;
  className?: string;
}

export function ListRowHeader({
  leading,
  title,
  trailing,
  announce = false,
  className,
}: ListRowHeaderProps) {
  return (
    <div
      aria-hidden={announce ? undefined : "true"}
      className={cx(
        // px-3 and gap-3 are ListRow's, duplicated rather than shared through
        // a constant: they are a visual contract between two components, and a
        // shared string hides the day one changes and the other should have.
        "flex w-full items-center gap-3 px-3 pb-1 text-xs font-medium uppercase tracking-wide text-text-muted",
        className,
      )}
    >
      {leading ? <span className="shrink-0">{leading}</span> : null}
      <span className="min-w-0 flex-1 truncate text-left">{title}</span>
      {trailing ? (
        <span className="shrink-0 text-right">{trailing}</span>
      ) : null}
    </div>
  );
}
