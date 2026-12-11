import { type ReactNode, useMemo, useState } from "react";
import { type ClassValue, cx } from "./cx";

/**
 * DataTable — a scrollable data table.
 *
 * The horizontal scroll is the point, and it is why the wrapper lives here
 * rather than at each call site. A table with real columns cannot reflow onto
 * a 390px screen, so it gets a `min-w` and its own `overflow-x-auto` box.
 * Owning that pair means no table can set one without the other and push the
 * whole page sideways, which apps/web's browser suite asserts must never
 * happen at 320px.
 *
 * Columns are data, not markup: a caller describes the shape and hands over a
 * `cell` renderer, so alignment and header casing cannot drift per page. Right
 * alignment is a column property, or the header and the cells disagree.
 *
 * Sorting is opt-in per column via `sortValue`. A column without it stays a
 * plain header (action columns, decorative cells). When any column is
 * sortable the table owns the sort state: click cycles ascending → descending
 * → unsorted, and reorders the rows it was handed. Call sites keep filtering
 * as they do today and pass the filtered list in; the board does not need a
 * parallel sort hook.
 */

/** Values a column may sort by. Nullish values sink to the bottom in both dirs. */
export type DataTableSortValue =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined;

export type DataTableSortDirection = "asc" | "desc";

export interface DataTableColumn<Row> {
  /** Stable identity for the column — also the React key. */
  key: string;
  header: ReactNode;
  /** Numbers align right. Anything else reads better left. */
  align?: "left" | "right";
  /** Keeps a short, unbreakable value (a timestamp) on one line. */
  nowrap?: boolean;
  cell: (row: Row) => ReactNode;
  /**
   * When set, the header is a sort control and rows reorder by this value.
   * Leave it off for action columns and anything without a meaningful order.
   */
  sortValue?: (row: Row) => DataTableSortValue;
}

/**
 * The widths a table may refuse to shrink below. A ladder of literal classes
 * rather than a number, because a class interpolated from a variable cannot be
 * statically extracted by Tailwind and compiles to nothing, and an inline
 * `style` is banned by `check-style.sh`. Add a rung when a table needs one
 * rather than reaching for the nearest.
 */
const minWidthClasses = {
  sm: "min-w-[600px]",
  md: "min-w-[700px]",
  lg: "min-w-[900px]",
} as const;

export type DataTableWidth = keyof typeof minWidthClasses;

/**
 * Cell padding. `compact` suits dense operational tables, where fitting more
 * rows above the fold is the point. `roomy` is for cells that carry artwork
 * rather than text: the leaderboard's 76px rank plate, avatar and tier gem
 * touch their vertical neighbours at `compact`.
 */
const densityClasses = {
  compact: "px-2 py-2",
  roomy: "px-3 py-3",
} as const;

export type DataTableDensity = keyof typeof densityClasses;

/**
 * Header casing. `upper` is Figma's admin table specimen and the default.
 * `sentence` exists because the production board's header genuinely reads
 * "Ranking & User name", and CSS `uppercase` would silently overrule the
 * literal a call site passes. Casing belongs to the table rather than to each
 * column, or a header row ends up half-shouting.
 */
const headerCaseClasses = {
  upper: "uppercase tracking-wide",
  sentence: "normal-case",
} as const;

export type DataTableHeaderCase = keyof typeof headerCaseClasses;

export interface DataTableProps<Row> {
  columns: readonly DataTableColumn<Row>[];
  rows: readonly Row[];
  /** Row identity. Required — an index key reorders wrongly on a refetch. */
  rowKey: (row: Row) => string;
  /**
   * The width below which the table scrolls instead of squashing. Pick the
   * rung at which the columns are still readable, not the widest they get.
   */
  minWidth: DataTableWidth;
  /** Names the table for screen readers when no visible caption does. */
  label?: string;
  /**
   * Per-row classes, for the one row that differs from its neighbours: the
   * signed-in player's line on a leaderboard, a flagged audit entry. Without
   * it a call site has to abandon the primitive and re-hand-roll the chrome
   * the first time one row needs a highlight.
   *
   * Classes only: `check-style.sh` bans a `style`, and a token class is the
   * only way a highlight stays theme-able.
   */
  rowClassName?: (row: Row) => ClassValue;
  /** Cell padding. */
  density?: DataTableDensity;
  /** Header casing. */
  headerCase?: DataTableHeaderCase;
  /**
   * Alternating row fills so dense tables stay scannable. On by default —
   * without it a long admin list is a wall of same-coloured lines. Pass
   * `false` only when a call site paints every row itself.
   */
  striped?: boolean;
  /**
   * A hover fill (and accent edge) on body rows so the eye can hold a line
   * while reading across columns. On by default for the same reason striping
   * is: an operational table without it is hard to track. Pass `false` to
   * quiet a table that is not meant to be scanned row-by-row.
   */
  hoverable?: boolean;
  className?: string;
}

/**
 * Compare two sort values. Nullish (and empty string) always sink, so a blank
 * note or missing timestamp does not leap to the top of an ascending sort.
 * Numbers and bigints compare numerically; everything else is a
 * locale-aware, case-insensitive string compare with numeric segments.
 */
export function compareSortValues(
  a: DataTableSortValue,
  b: DataTableSortValue,
): number {
  const aEmpty = a == null || a === "";
  const bEmpty = b == null || b === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  return String(a).localeCompare(String(b), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

/** Stable reorder of `rows` by `sortValue`. Exported for unit tests. */
export function sortRows<Row>(
  rows: readonly Row[],
  sortValue: (row: Row) => DataTableSortValue,
  direction: DataTableSortDirection,
): Row[] {
  const sign = direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: sortValue(row) }))
    .sort((left, right) => {
      const cmp = compareSortValues(left.value, right.value);
      if (cmp !== 0) return cmp * sign;
      return left.index - right.index;
    })
    .map((entry) => entry.row);
}

export function DataTable<Row>({
  columns,
  rows,
  rowKey,
  minWidth,
  label,
  rowClassName,
  density = "compact",
  headerCase = "upper",
  striped = true,
  hoverable = true,
  className,
}: DataTableProps<Row>) {
  const [sort, setSort] = useState<{
    key: string;
    direction: DataTableSortDirection;
  } | null>(null);

  const displayedRows = useMemo(() => {
    if (sort === null) return rows;
    const column = columns.find((candidate) => candidate.key === sort.key);
    if (column?.sortValue === undefined) return rows;
    return sortRows(rows, column.sortValue, sort.direction);
  }, [columns, rows, sort]);

  function toggleSort(key: string) {
    setSort((current) => {
      if (current?.key !== key) return { key, direction: "asc" };
      if (current.direction === "asc") return { key, direction: "desc" };
      return null;
    });
  }

  return (
    <div className={cx("overflow-x-auto", className)}>
      <table
        aria-label={label}
        className={cx(
          "w-full border-collapse text-sm",
          minWidthClasses[minWidth],
        )}
      >
        <thead>
          <tr
            className={cx(
              "border-b border-line-strong text-left text-xs text-text-muted",
              headerCaseClasses[headerCase],
            )}
          >
            {columns.map((column) => {
              const sortable = column.sortValue !== undefined;
              const active = sort?.key === column.key;
              const direction = active ? sort.direction : undefined;
              const ariaSort = !sortable
                ? undefined
                : direction === "asc"
                  ? "ascending"
                  : direction === "desc"
                    ? "descending"
                    : "none";

              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={ariaSort}
                  className={cx(
                    "font-medium",
                    densityClasses[density],
                    column.align === "right" && "text-right",
                  )}
                >
                  {sortable ? (
                    <button
                      type="button"
                      className={cx(
                        "group inline-flex max-w-full items-center gap-1 rounded-sm",
                        "hover:text-text focus-visible:outline-none",
                        "focus-visible:ring-2 focus-visible:ring-accent/60",
                        column.align === "right" && "flex-row-reverse",
                        active && "text-text",
                      )}
                      onClick={() => toggleSort(column.key)}
                    >
                      <span className="min-w-0 truncate">{column.header}</span>
                      <SortGlyph direction={direction ?? "none"} />
                    </button>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {displayedRows.map((row) => (
            <tr
              key={rowKey(row)}
              className={cx(
                "border-b border-line last:border-b-0",
                // Even rows lift off the card glass so neighbouring lines
                // stop melting together. Odd rows stay transparent and show
                // the card underneath.
                striped && "even:bg-surface-raised/50",
                // A hovered row lights up even where the call site already
                // gave it a fill: `hover:` is a variant, so it wins on hover
                // whatever order these are written in. The accent inset is
                // the motion cue — background alone is easy to miss on a
                // dark glass card.
                hoverable &&
                  "transition-[background-color,box-shadow] duration-200 ease-out hover:bg-surface-bright hover:shadow-[inset_3px_0_0_0_var(--color-accent)]",
                rowClassName?.(row),
              )}
            >
              {columns.map((column) => (
                <td
                  key={column.key}
                  className={cx(
                    densityClasses[density],
                    column.align === "right" && "text-right",
                    column.nowrap && "whitespace-nowrap",
                  )}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SortGlyph({
  direction,
}: {
  direction: DataTableSortDirection | "none";
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx(
        "size-3 shrink-0",
        direction === "none" && "opacity-0 group-hover:opacity-50",
      )}
    >
      {direction === "desc" ? (
        <path d="M3 4.5 6 7.5 9 4.5" />
      ) : (
        <path d="M3 7.5 6 4.5 9 7.5" />
      )}
    </svg>
  );
}
