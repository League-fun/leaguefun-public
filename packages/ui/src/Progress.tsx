import { cx } from "./cx";

/**
 * Progress — a determinate bar.
 *
 * `role="progressbar"` with the aria-value trio, so assistive tech reads the
 * real numbers rather than "graphic". `label` is required even when a caller
 * has no obvious text: an unlabelled progress bar tells a screen-reader user
 * that something is happening but not what.
 */
export interface ProgressProps {
  /** Current value, clamped into [0, max]. */
  value: number;
  max?: number;
  /** Accessible name, e.g. "Streak progress". */
  label: string;
  /** Shown to sighted users above the bar. */
  caption?: string;
  /** Right-aligned counterpart to the caption, e.g. "3 / 8". */
  captionEnd?: string;
  tone?: "accent" | "brand";
  /** `lg` is a page's headline bar. */
  size?: "md" | "lg";
  className?: string;
}

export function Progress({
  value,
  max = 100,
  label,
  caption,
  captionEnd,
  tone = "accent",
  size = "md",
  className,
}: ProgressProps) {
  const safeMax = max > 0 ? max : 1;
  const clamped = Math.min(Math.max(value, 0), safeMax);
  const percent = (clamped / safeMax) * 100;

  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      {caption || captionEnd ? (
        <div className="flex items-baseline justify-between gap-2 text-xs">
          {caption ? (
            <span className="truncate text-text-secondary">{caption}</span>
          ) : null}
          {captionEnd ? (
            <span className="shrink-0 tabular-nums text-text-muted">
              {captionEnd}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        className={cx(
          "w-full overflow-hidden rounded-full bg-surface-bright",
          size === "lg" ? "h-3" : "h-2",
        )}
      >
        <div
          // Width comes from a fixed utility ladder — see widthClass below.
          // ONE transition list: `cx` concatenates rather than merging
          // Tailwind groups, so a second `transition-*` here would set the
          // same property and the winner would be whichever utility lands
          // last in the stylesheet. It transitions WIDTH because that is what
          // `widthClass` changes — the `transition-transform` this replaced
          // was a no-op — and that is what makes a claim slide the bar to its
          // new rung instead of jumping. No entrance animation: the first
          // paint already knows the real value.
          className={cx(
            "h-full origin-left rounded-full transition-[width] duration-500 ease-out",
            tone === "accent" ? "bg-accent" : "bg-brand",
            widthClass(percent),
          )}
        />
      </div>
    </div>
  );
}

/**
 * Map a percentage onto a fixed ladder of Tailwind width utilities. Invariant
 * 3 forbids an inline style, and an arbitrary-value class interpolated from a
 * variable cannot be statically extracted by Tailwind, so it compiles to no
 * CSS. 5% steps are finer than the eye resolves on a 2px bar.
 */
const WIDTH_CLASSES = [
  "w-0",
  "w-[5%]",
  "w-[10%]",
  "w-[15%]",
  "w-[20%]",
  "w-[25%]",
  "w-[30%]",
  "w-[35%]",
  "w-[40%]",
  "w-[45%]",
  "w-[50%]",
  "w-[55%]",
  "w-[60%]",
  "w-[65%]",
  "w-[70%]",
  "w-[75%]",
  "w-[80%]",
  "w-[85%]",
  "w-[90%]",
  "w-[95%]",
  "w-full",
] as const;

function widthClass(percent: number): string {
  const step = Math.round(percent / 5);
  return WIDTH_CLASSES[Math.min(Math.max(step, 0), 20)] ?? "w-0";
}
