import { cx } from "./cx";

/**
 * A trend line the size of a word.
 *
 * A sparkline is a mark, not a chart: no axes, no grid, no legend, no tooltip,
 * no numbers. It sits beside a value that already states the movement and
 * answers the one thing that number cannot — the shape of it, since a steady
 * climb and a crash-then-bounce both print "+0.4%".
 *
 *  - `stroke="currentColor"`, so the colour is the caller's text colour, where
 *    the up/down decision already lives. This package holds no palette
 *    (invariant 3), and a sparkline that picked its own would be a second
 *    place for a green/red rule to drift.
 *  - `aria-hidden`, because an unscaled line is unreadable to a screen reader
 *    and a bare "graphic" in a 200-row list is noise. The caller supplies the
 *    alternative in words.
 *  - Under two points it renders nothing. One close is not a trend, and a
 *    one-point polyline draws an invisible zero-length segment that still
 *    reserves its box.
 *  - `vector-effect="non-scaling-stroke"`, because the `viewBox` maps the data
 *    to the box and the stroke would otherwise thicken with the caller's
 *    width.
 *  - A 1px inset, and a flat series is centred. Normalising to the full height
 *    clips the stroke in half at the extremes, and a series with no range
 *    divides by zero and pins the line to the top edge, which reads as a coin
 *    that only went up.
 *
 * `width`/`height` are SVG attributes and the `viewBox`, never a `style`:
 * invariant 3 bans inline styles, and a Tailwind class interpolated from a
 * number compiles to nothing.
 */
export interface SparklineProps {
  /** The series, oldest first. Fewer than two points renders nothing. */
  values: readonly number[];
  width?: number;
  height?: number;
  className?: string;
}

/** Keeps the stroke inside the box at both extremes. */
const INSET = 1;

export function Sparkline({
  values,
  width = 48,
  height = 16,
  className,
}: SparklineProps) {
  if (values.length < 2) return null;

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const usable = height - INSET * 2;
  const step = (width - INSET * 2) / (values.length - 1);

  const points = values
    .map((value, index) => {
      const x = INSET + index * step;
      // A flat series has no range to normalise against. Centre it rather than
      // dividing by zero and pinning the line to one edge.
      const ratio = span === 0 ? 0.5 : (value - min) / span;
      // SVG y grows downward; the newest high must be at the TOP.
      const y = INSET + (1 - ratio) * usable;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");

  return (
    <svg
      aria-hidden="true"
      data-slot="sparkline"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      className={cx("shrink-0 overflow-visible", className)}
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
