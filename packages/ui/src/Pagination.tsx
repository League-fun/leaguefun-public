import { cx } from "./cx";

/**
 * Pagination — "< 1 2 3 … 100 >", Figma 1055:964.
 *
 * Every control is a 44px button so a page number is a real touch target,
 * and the chevrons carry a name because a glyph alone reads as nothing.
 * Renders nothing for a single page: an arrow that can never move is noise.
 */

/**
 * A page number, or a gap between two runs of them. The two gaps are named
 * so each has a stable identity: they are elements in a list.
 */
export type PageWindowItem = number | "leading-gap" | "trailing-gap";

/**
 * Which pages to draw: every page up to five, otherwise the first, the last,
 * and a run of three around the current page, with a gap wherever the runs
 * do not touch.
 */
export function pageWindow(page: number, pageCount: number): PageWindowItem[] {
  if (pageCount <= 5) {
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  const current = Math.min(Math.max(page, 1), pageCount);
  const start = Math.min(Math.max(current - 1, 1), pageCount - 2);
  const run = [start, start + 1, start + 2];
  const items: PageWindowItem[] = [];
  if (start > 1) {
    items.push(1);
    if (start > 2) items.push("leading-gap");
  }
  items.push(...run);
  if (start + 2 < pageCount) {
    if (start + 2 < pageCount - 1) items.push("trailing-gap");
    items.push(pageCount);
  }
  return items;
}

export interface PaginationProps {
  /** 1-based. */
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  /** Accessible name for the navigation, e.g. "Past leagues pages". */
  label: string;
  className?: string;
}

const controlClasses =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full px-2 text-base tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:text-text-muted";

export function Pagination({
  page,
  pageCount,
  onPageChange,
  label,
  className,
}: PaginationProps) {
  if (pageCount <= 1) return null;
  const current = Math.min(Math.max(page, 1), pageCount);

  return (
    <nav
      aria-label={label}
      // Wraps: seven 44px controls are wider than a 320px column.
      className={cx(
        "flex flex-wrap items-center justify-center gap-1",
        className,
      )}
    >
      <button
        type="button"
        aria-label="Previous page"
        disabled={current === 1}
        onClick={() => onPageChange(current - 1)}
        className={cx(controlClasses, "text-text hover:bg-surface-bright")}
      >
        <Chevron direction="left" />
      </button>
      {pageWindow(current, pageCount).map((item) =>
        typeof item === "number" ? (
          <button
            key={item}
            type="button"
            aria-label={`Page ${item}`}
            aria-current={item === current ? "page" : undefined}
            onClick={() => onPageChange(item)}
            className={cx(
              controlClasses,
              item === current
                ? "font-bold text-accent"
                : "text-text-secondary hover:bg-surface-bright hover:text-text",
            )}
          >
            {item}
          </button>
        ) : (
          <span
            key={item}
            aria-hidden="true"
            className="min-w-6 text-center text-text-muted"
          >
            …
          </span>
        ),
      )}
      <button
        type="button"
        aria-label="Next page"
        disabled={current === pageCount}
        onClick={() => onPageChange(current + 1)}
        className={cx(controlClasses, "text-text hover:bg-surface-bright")}
      >
        <Chevron direction="right" />
      </button>
    </nav>
  );
}

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-5"
    >
      <path d={direction === "left" ? "m15 6-6 6 6 6" : "m9 6 6 6-6 6"} />
    </svg>
  );
}
