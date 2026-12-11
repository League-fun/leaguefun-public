/**
 * The landing hero art. The page draws it, and the edge preloads it on `/`,
 * so both must name the same files and the same breakpoint. Import-free so the
 * browser bundle and the Pages Function can both read it.
 */
export const HERO_ART = {
  wide: "/landing/hero.webp",
  /** The middle of the wide art at full resolution, for a portrait phone box. */
  portrait: "/landing/hero-portrait.webp",
  /** Below and from Tailwind's `sm`. The two must not overlap or leave a gap. */
  portraitMedia: "(width < 640px)",
  wideMedia: "(width >= 640px)",
} as const;
