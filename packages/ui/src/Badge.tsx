import type { ReactNode } from "react";
import { useId } from "react";
import { cx } from "./cx";

/**
 * Badge / Pill — a small status label. `tone` is semantic, never decorative,
 * and the tiers are spelled out because each maps to a gradient token in
 * @leaguefun/tokens.
 *
 * Figma builds PRO differently. Its tag (1056:1018) is a pill of three layers:
 * a radial accent fill (`bg-badge-pro-fill`), a 2px gradient ring
 * (`rank-pro-edge`), and the wordmark in `text-inverse`. It wears two shadows,
 * which `shadow-badge-pro` carries as one utility: the accent glow outside,
 * and the black inner shadow that rolls the fill off at the pill's edges so
 * the wash does not read as a flat sticker. The other three tiers are flat
 * gradient fills.
 *
 * Figma's Pro tag carries no gem (50x24, all wordmark) while Rookie, Expert
 * and Master are bare 24x24 gems with no pill and no label. Neither extreme is
 * shippable — a bare gem names no tier to a screen reader — so every tone
 * keeps its label and follows Figma on the gem: the three lower tiers get one,
 * Pro does not.
 */
const toneClasses = {
  // Figma paints a status chip as a small radial lit from above the pill
  // ("League Status - Joined"), never as a flat fill. A flat `surface-bright`
  // is darker than the glass Card's own lit top edge, so a chip on a card
  // reads as a hole punched in it.
  neutral: "bg-tag-neutral inset-ring inset-ring-tag-edge text-text",
  accent: "bg-accent-soft text-accent",
  brand: "bg-brand-soft text-text",
  success: "bg-accent-soft text-success",
  warn: "bg-warn/15 text-warn",
  danger: "bg-danger-soft text-danger",
  // Three tones for a tag over a cover photo, where a soft tint disappears:
  // the league type, a status, and a neutral fact.
  violet: "bg-violet text-text",
  solid: "bg-accent text-text-inverse shadow-tile",
  scrim: "bg-bg-deep/55 text-text inset-ring inset-ring-text/15",
  rookie: "bg-badge-rookie text-text-inverse",
  expert: "bg-badge-expert text-text-inverse",
  master: "bg-badge-master text-text-inverse",
  pro: "bg-badge-pro-fill rank-pro-edge text-text-inverse shadow-badge-pro",
} as const;

export type BadgeTone = keyof typeof toneClasses;

/** The four rank/tier tones. */
const RANK_TONES = ["rookie", "expert", "master", "pro"] as const;
type RankTone = (typeof RANK_TONES)[number];

/** The tones that carry a gem — every tier except Pro. */
const GEM_TONES = ["rookie", "expert", "master"] as const;
type GemTone = (typeof GEM_TONES)[number];

function isGemTone(tone: BadgeTone): tone is GemTone {
  return (GEM_TONES as readonly BadgeTone[]).includes(tone);
}

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  /** Renders a leading dot — for live/status pills. */
  dot?: boolean;
  className?: string;
}

export function Badge({
  children,
  tone = "neutral",
  dot = false,
  className,
}: BadgeProps) {
  return (
    <span
      className={cx(
        // No border on any tone, and that is load-bearing. `neutral`'s edge is
        // an inset ring (a box-shadow), which costs no layout, so every tone
        // keeps the same box without the base reserving a transparent border
        // for the one tone that paints an edge.
        //
        // That reserved border breaks Pro. `rank-pro-edge` paints its 2px
        // gradient on a `::before` at `inset: 0`, whose containing block is
        // the padding box, while `bg-badge-pro-fill` clips to the border box —
        // so a 1px transparent border leaks the radial fill past the ring as a
        // pale halo and inverts the three-layer Pro tag.
        //
        // It also puts two `border-color` utilities on one element, which CSS
        // resolves by stylesheet order rather than class-list order — the same
        // trap `Sheet` documents for competing `bg-*`.
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold",
        toneClasses[tone],
        className,
      )}
    >
      {dot ? (
        <span
          aria-hidden="true"
          className="inline-block size-1.5 shrink-0 rounded-full bg-current"
        />
      ) : null}
      {isGemTone(tone) ? (
        <RankGem tier={tone} size={14} className="shrink-0" />
      ) : null}
      {children}
    </span>
  );
}

/* --------------------------------- gem icon -------------------------------- */

/**
 * Per-tier gradient stops — a static ladder of Tailwind arbitrary-value
 * classes, each a complete literal so Tailwind's content scanner can extract
 * it (a class interpolated from a variable compiles to nothing). Every value
 * resolves through a `@leaguefun/tokens` custom property, never a hex literal.
 *
 * These are the same five stops as the tier's `bg-badge-*` gradient, because
 * Figma builds the icon from one reused paint. The odd offsets (43.74 / 50.81
 * / 56.21) are the metallic sheen and are Figma-exact.
 *
 * All four tiers share one construction — same axis, same offsets — as
 * Figma's canonical RANK swatch list draws them. `Badge` never renders a Pro
 * gem, but `RankGem` accepts `pro` for a standalone placement.
 */
interface GemStop {
  /** Doubles as the React key — no two stops in a tier share an offset. */
  offset: string;
  className: string;
}

/** A tier's gradient is always five stops. */
type FiveStops = readonly [string, string, string, string, string];

const SHEEN_OFFSETS: FiveStops = ["0%", "43.74%", "50.81%", "56.21%", "100%"];

/**
 * Figma's gradient handles for every tier, in objectBoundingBox units:
 * (1,0)->(0,1), the 225deg corner-to-corner diagonal.
 *
 * A constant rather than a per-tier field, because the RANK swatch list draws
 * exactly one construction. A per-tier axis that never varies would leave the
 * door open for a second one.
 */
const GEM_AXIS = { x1: "1", y1: "0", x2: "0", y2: "1" } as const;

/** Zips offsets to classes. Tuples, so a missing stop is a type error. */
function gemStops(
  offsets: FiveStops,
  classNames: FiveStops,
): readonly GemStop[] {
  return [
    { offset: offsets[0], className: classNames[0] },
    { offset: offsets[1], className: classNames[1] },
    { offset: offsets[2], className: classNames[2] },
    { offset: offsets[3], className: classNames[3] },
    { offset: offsets[4], className: classNames[4] },
  ];
}

const GEM_STOPS: Record<RankTone, readonly GemStop[]> = {
  rookie: gemStops(SHEEN_OFFSETS, [
    "[stop-color:var(--lf-rank-rookie-0)]",
    "[stop-color:var(--lf-rank-rookie-1)]",
    "[stop-color:var(--lf-rank-rookie-2)]",
    "[stop-color:var(--lf-rank-rookie-3)]",
    "[stop-color:var(--lf-rank-rookie-4)]",
  ]),
  expert: gemStops(SHEEN_OFFSETS, [
    "[stop-color:var(--lf-rank-expert-0)]",
    "[stop-color:var(--lf-rank-expert-1)]",
    "[stop-color:var(--lf-rank-expert-2)]",
    "[stop-color:var(--lf-rank-expert-3)]",
    "[stop-color:var(--lf-rank-expert-4)]",
  ]),
  master: gemStops(SHEEN_OFFSETS, [
    "[stop-color:var(--lf-rank-master-0)]",
    "[stop-color:var(--lf-rank-master-1)]",
    "[stop-color:var(--lf-rank-master-2)]",
    "[stop-color:var(--lf-rank-master-3)]",
    "[stop-color:var(--lf-rank-master-4)]",
  ]),
  pro: gemStops(SHEEN_OFFSETS, [
    "[stop-color:var(--lf-rank-pro-0)]",
    "[stop-color:var(--lf-rank-pro-1)]",
    "[stop-color:var(--lf-rank-pro-2)]",
    "[stop-color:var(--lf-rank-pro-3)]",
    "[stop-color:var(--lf-rank-pro-4)]",
  ]),
};

export interface RankGemProps {
  tier: RankTone;
  /** Square outer size in px (default 22). Diamond fills the SVG viewport. */
  size?: number;
  className?: string;
}

/**
 * The tier gem, from Figma's 24x24 icons (Tags 1049:404): one square, rotated
 * -45deg into a diamond, filled with the tier's gradient and darkened by a
 * single black INNER_SHADOW — no facet colours, no bevel ring, no specular
 * highlight.
 *
 * The construction is literal. The square's side is 24/sqrt(2) so its rotated
 * bounding box is exactly 24x24, the gradient uses Figma's objectBoundingBox
 * handles (1,0)->(0,1), and the inner shadow is the invert-blur-clip filter at
 * stdDeviation 3.6 (Figma stores a blur radius of 7.2, twice the SVG
 * deviation) with a 1px erode for its spread.
 *
 * Exported standalone as well, for a badge-free placement at a larger size.
 */
export function RankGem({ tier, size = 22, className }: RankGemProps) {
  const stops = GEM_STOPS[tier];
  // Unique per instance: the SVG defs namespace is document-wide, so two gems
  // on one page would otherwise collide.
  const uid = useId().replace(/[:]/g, "");
  const faceId = `lf-tier-face-${uid}`;
  const shadeId = `lf-tier-shade-${uid}`;
  // 24 / sqrt(2): the side length whose 45deg-rotated box is 24x24.
  const side = 16.9706;
  const origin = (24 - side) / 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
    >
      <defs>
        {/* objectBoundingBox units (the default) make the paint rotate with
            the shape, as it does in Figma. */}
        <linearGradient id={faceId} {...GEM_AXIS}>
          {stops.map((stop) => (
            <stop
              key={stop.offset}
              offset={stop.offset}
              className={stop.className}
            />
          ))}
        </linearGradient>
        <filter id={shadeId} x="-25%" y="-25%" width="150%" height="150%">
          <feMorphology operator="erode" radius="1" in="SourceAlpha" />
          <feComponentTransfer result="lf-inverted">
            <feFuncA type="table" tableValues="1 0" />
          </feComponentTransfer>
          <feGaussianBlur in="lf-inverted" stdDeviation="3.6" />
          <feComposite operator="in" in2="SourceAlpha" result="lf-shade" />
          <feFlood className="[flood-color:var(--lf-rank-gem-shade)]" />
          <feComposite operator="in" in2="lf-shade" />
          <feMerge>
            <feMergeNode in="SourceGraphic" />
            <feMergeNode />
          </feMerge>
        </filter>
      </defs>

      <rect
        x={origin}
        y={origin}
        width={side}
        height={side}
        transform="rotate(-45 12 12)"
        fill={`url(#${faceId})`}
        filter={`url(#${shadeId})`}
      />
    </svg>
  );
}
