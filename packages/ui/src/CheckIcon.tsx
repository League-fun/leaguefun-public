/**
 * Figma's "Icone semplici/Check". The one check glyph: the switch, the
 * badge ladder's "Claimed", the PRO pitch and the tutorial all draw it.
 *
 * `className` carries a size because this svg has no intrinsic one. Without a
 * size, CSS falls back to the 300x150 default object size, and the viewBox
 * ratio makes that a 150px check. A caller that passes a class replaces the
 * default and owns the size itself.
 */
export function CheckIcon({
  className = "size-5",
  strokeWidth = 2,
}: {
  className?: string;
  /** Figma's line is 2; a call site that shipped heavier keeps its weight. */
  strokeWidth?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="m5 13 4 4L19 7" />
    </svg>
  );
}
