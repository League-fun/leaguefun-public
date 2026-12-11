/**
 * League.fun design tokens as a typed object — the same values as tokens.css,
 * consumable from platform-agnostic code and (later) Expo / React Native.
 * Keep tokens.css in sync with this file.
 */

export const color = {
  /** Page ground */
  bg: "#100118",
  /** Modals, lowest layer */
  bgDeep: "#0a0015",
  /** Cards, secondary buttons */
  surface: "#160426",
  /** Raised cards, popovers */
  surfaceRaised: "#1e003a",
  /** Hover / highlighted surface */
  surfaceBright: "#1a0835",
  /** Hairline borders */
  line: "rgba(255, 255, 255, 0.1)",
  lineStrong: "rgba(255, 255, 255, 0.2)",
  /** Glass gradient tint */
  glass: "rgba(119, 4, 227, 0.3)",

  text: "#ffffff",
  /** Figma paints this swatch at 75%; its own caption saying 50% is wrong,
   *  the same way that frame captions the 20% card border as 50%. */
  textSecondary: "rgba(255, 255, 255, 0.75)",
  textMuted: "rgba(255, 255, 255, 0.56)",
  /** Text on accent fills */
  textInverse: "#1e003a",

  /** Acid green */
  accent: "#8de529",
  accentBright: "#cfff99",
  accentSoft: "rgba(141, 229, 41, 0.16)",
  /** The button hover glow's colour — a shade darker than `accent`. */
  accentGlow: "#78d900",

  /** Brand purple (primary actions, glow) */
  brand: "#7b00ff",
  brandDeep: "#420382",
  brandSoft: "rgba(123, 0, 255, 0.16)",

  /** Chain logos, from each chain's brand kit (see tokens.css). */
  chainBase: "#0052ff",
  chainSolana0: "#9945ff",
  chainSolana1: "#14f195",
  /** League-type tag, section tile, invite-code button (CCG mockup). */
  violet: "#7c4ddb",
  violetSoft: "rgba(124, 77, 219, 0.2)",
  /** The invite-code panel. */
  panelViolet: "#26104a",
  /** The league surfaces' ground, open to the backdrop. */
  panelGlass: "rgba(22, 4, 38, 0.62)",

  success: "#8de529",
  /** Figma's SEMANTIC "Warning". NOT #ffc038 — that is `rank.master.solid`,
   *  which had been conflated with the warning colour. */
  warn: "#ffbf0d",
  /** Figma's SEMANTIC "Negative". Was Tailwind's #ef4444, a colour that
   *  appears nowhere in the design file. */
  danger: "#ff1e1e",
  dangerSoft: "rgba(255, 30, 30, 0.16)",

  /** Figma "Disabled button Primary" — also the disabled-ON toggle knob. */
  accentDisabled: "#73934f",
  /** Figma "Disabled button secondary". */
  buttonDisabled: "#a3a3a3",
} as const;

/**
 * The four tier badges. ALL FOUR are filled 225deg rectangles sharing the
 * 43.74/50.81/56.21 metallic sheen offsets, which is how Figma's canonical
 * RANK swatch list draws them — Pro included. Pro's PILL is a separate thing
 * with its own two paints (`proTag` below), not a stand-in for the tier
 * gradient.
 *
 * The gem icon has no per-tier facet colours: Figma draws one rotated square
 * filled with `gradient` and darkened by a single black inner shadow
 * (`gemShade`), identical for all four tiers.
 */
export const rank = {
  rookie: {
    solid: "#edba7f",
    gradient:
      "linear-gradient(225deg, #6a3a0a 0%, #7e511e 43.74%, #edba7f 50.81%, #7c562a 56.21%, #6a3a0a 100%)",
  },
  expert: {
    solid: "#f4f4f4",
    gradient:
      "linear-gradient(225deg, #494949 0%, #8c8c8c 43.74%, #f4f4f4 50.81%, #818181 56.21%, #515151 100%)",
  },
  master: {
    solid: "#ffc038",
    gradient:
      "linear-gradient(225deg, #ffc038 0%, #a67400 43.74%, #fff0a5 50.81%, #a67400 56.21%, #ffc038 100%)",
  },
  pro: {
    solid: "#8bff38",
    gradient:
      "linear-gradient(225deg, #8bff38 0%, #5ea600 43.74%, #cbffa5 50.81%, #5ea600 56.21%, #8bff38 100%)",
  },
} as const;

/**
 * The PRO tag's own paints (Figma Tags 1049:404) — a 50x24 pill, not a gem.
 * `fill` is the radial accent wash inside the ring, `edge` the 2px gradient
 * stroke around it, and the wordmark is `color.textInverse`. Figma's edge
 * handles lead in at y=-4.17%, which is 1px on a 24px pill, so `edge` is
 * written as a plain 180deg.
 */
export const proTag = {
  fill: "radial-gradient(68.55% 200.29% at 52.37% -26%, #cfff99 15%, #8de529 80%)",
  edge: "linear-gradient(180deg, #548b14 0%, #8de529 41.83%, #c4ff81 52.4%, #8de529 61.06%, #548b14 100%)",
  edgeWidth: 2,
} as const;

/** The tier gem's inner shadow — one black bevel shared by all four tiers. */
export const gem = {
  shade: "#000000",
  /** Figma blur radius 7.2 = 2x the SVG filter's stdDeviation. */
  shadeBlur: 3.6,
  shadeSpread: 1,
} as const;

/**
 * Glass surfaces — Figma-exact. `card` lights from ABOVE the panel (-17.67%),
 * `modal` from below (100%), and `cardDeep` is Figma's generic content card
 * ("Card layout" 905:910): a darker #5801aa purple lit from just off the top.
 */
export const glass = {
  card: "radial-gradient(62.94% 77% at 50% -17.67%, rgba(119, 4, 227, 0.3) 0%, rgba(24, 17, 33, 0.3) 74.39%)",
  cardDeep:
    "radial-gradient(45.97% 72.46% at 50% -2.69%, rgba(88, 1, 170, 0.3) 5.41%, rgba(24, 17, 33, 0.3) 74.39%)",
  modal:
    "radial-gradient(75.73% 92.64% at 50% 100%, rgba(119, 4, 227, 0.3) 0%, rgba(24, 17, 33, 0.3) 74.39%)",
  /** `modal`'s own edge — its first stop at full paint opacity, not the
   *  wash's 30%. Every other surface edge in this file is `color.line`'s 10%
   *  hairline; this one is deliberately not that (Figma's "Hedaer" node
   *  713:592 — [sic], that's the layer's own name). */
  modalEdge: "#7704e3",
  /** Figma's "Card selected": cardDeep's stops at double opacity, lit from
   *  BELOW the panel instead of from just above it. */
  cardSelected:
    "radial-gradient(84.18% 132.67% at 50% 121.88%, rgba(88, 1, 170, 0.6) 5.41%, rgba(24, 17, 33, 0.6) 74.39%)",
  /** The football pitch behind a team formation: `modal`'s ellipse, but with
   *  near-opaque purples — the pitch is ground the coins stand on, not a wash
   *  over a card. Markings: apps/web/public/pitch.svg. */
  pitch:
    "radial-gradient(75.73% 92.64% at 50% 100%, rgba(44, 10, 92, 0.85) 0%, rgba(16, 6, 33, 0.95) 74.39%)",
  blur: "18px",
  insetHairline: "0 0 1px 0.5px rgba(255, 255, 255, 0.5) inset",
  /** Liquid glass (owner, 2026-09-11): the specular sheen composed over
   *  every wash, the lit edge plus soft drop, the backdrop saturation, and
   *  the shell tint for the app bar, tab bar, popovers and sticky bars. */
  liquidSheen:
    "linear-gradient(118deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.035) 30%, rgba(255, 255, 255, 0) 55%, rgba(255, 255, 255, 0.05) 100%)",
  liquidEdge:
    "inset 0 1px 0 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 0 rgba(255, 255, 255, 0.05), inset 1px 0 0 0 rgba(255, 255, 255, 0.08), inset -1px 0 0 0 rgba(255, 255, 255, 0.05)",
  /** The soft drop, apart from the edge: a pane inside a clipped parent
   *  takes the edge alone, because the parent clips a child's box-shadow. */
  liquidDrop: "0 12px 32px -12px rgba(0, 0, 0, 0.55)",
  saturate: 1.6,
  shell: "linear-gradient(rgba(10, 0, 21, 0.72), rgba(10, 0, 21, 0.72))",
} as const;

/**
 * The leaderboard podium's three grounds — the only gold/silver/bronze in the
 * product. A fifth glass: same 0.3 paint opacity over the same #181121 base as
 * `glass`, tinted per place. The leader's ellipse is wider, taller and lit
 * from the card's own top edge (50% 0%) instead of above it, which is what
 * makes first place glow; silver and bronze reuse `glass.card`'s ellipse
 * verbatim so tint is the only difference between them.
 *
 * Values are the production board's.
 */
export const podium = {
  gold: "radial-gradient(75.41% 92.25% at 50% 0%, rgba(255, 205, 3, 0.3) 0%, rgba(91, 64, 20, 0.3) 71.57%)",
  silver:
    "radial-gradient(62.94% 77% at 50% -17.67%, rgba(197, 197, 197, 0.3) 0%, rgba(83, 83, 83, 0.3) 74.39%)",
  bronze:
    "radial-gradient(62.94% 77% at 50% -17.67%, rgba(131, 48, 0, 0.3) 0%, rgba(53, 29, 3, 0.3) 74.39%)",
} as const;

/**
 * The signature league card's ground and border. Every league card state in
 * Figma carries the SAME 1px white 20% hairline; a completed league differs
 * only by gaining `effect.glowAccent`.
 */
export const card = {
  bg: "rgba(0, 0, 0, 0.4)",
  border: "rgba(255, 255, 255, 0.2)",
} as const;

/** Secondary/ghost button edge — opaque white, unlike the 10% `color.line`. */
export const button = {
  border: "#ffffff",
} as const;

/**
 * The neutral status TAG surface (Figma "League Status - Joined"). A chip is
 * a small radial lit from above the pill, never a flat fill — a flat fill
 * reads as sunken against a glass card's lit top edge.
 */
export const tag = {
  neutral:
    "radial-gradient(46.58% 205% at 51.75% -66.67%, #5801aa 0%, #100118 100%)",
  neutralBorder: "#403446",
} as const;

/**
 * Form fields. Figma's five Input states differ only in the edge: 0.5px
 * white-50% at rest, 1px solid white when focused or filled, and the semantic
 * colour once the field has a verdict. Same box paints the search bar.
 */
export const field = {
  /** The same ground as a secondary button. Referenced, not repeated. */
  bg: color.surface,
  border: "rgba(255, 255, 255, 0.5)",
  borderActive: "#ffffff",
  radius: 10,
  height: 50,
  paddingX: 20,
} as const;

export const effect = {
  glow: "0 0 6.6px 0 rgba(123, 0, 255, 1)",
  glowAccent: "0 0 30px 0 rgba(141, 229, 41, 0.6)",
  /** Button hover: the fill stays, this glow is added. */
  glowHover: "0 0 11.8px 0 #78d900",
  /** CCG surfaces: a hero and a panel that ask for an action. */
  glowViolet: "0 0 48px -8px rgba(123, 0, 255, 0.55)",
  glowLive: "0 0 40px -12px rgba(141, 229, 41, 0.45)",
  glowTile: "0 0 18px -2px rgba(141, 229, 41, 0.55)",
  /** A text glow on a number that names a reward. */
  textGlowAccent: "0 0 22px rgba(141, 229, 41, 0.5)",
  /** Keeps the hero title legible over its cover art. */
  textShadowHero: "0 2px 24px rgba(0, 0, 0, 0.55)",
  /** The page's ambient light, behind every glass pane. */
  ambient:
    "radial-gradient(60% 50% at 12% 0%, rgba(123, 0, 255, 0.28) 0%, rgba(123, 0, 255, 0) 100%), radial-gradient(45% 40% at 95% 85%, rgba(141, 229, 41, 0.1) 0%, rgba(141, 229, 41, 0) 100%), radial-gradient(50% 45% at 80% 15%, rgba(124, 77, 219, 0.16) 0%, rgba(124, 77, 219, 0) 100%)",
} as const;

/** Buttons are full pills (100px). */
export const radius = {
  /** Form fields — Figma's Input/Select box. */
  xs: 10,
  sm: 12,
  md: 16,
  lg: 20,
  xl: 22,
  full: 9999,
} as const;

/** Spacing scale in px. */
export const space = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  6: 24,
  8: 32,
  12: 48,
  16: 64,
} as const;

/** Type scale in px. */
export const text = {
  xs: 12,
  sm: 14,
  base: 16,
  /** v2 only — Figma names no 18px style. */
  lg: 18,
  xl: 20,
  "2xl": 24,
  /** v2 only — Figma names no 32px style. */
  "3xl": 32,
  "4xl": 40,
  "5xl": 64,
} as const;

/**
 * Line heights. Every named Figma style resolves to one of two ratios, one
 * per face: Unbounded titles at 1.24, Space Grotesk at 1.276.
 */
export const leading = {
  display: 1.24,
  body: 1.276,
} as const;

/**
 * Space Grotesk is the UI/body face; Unbounded is the display face for every
 * heading and title. The display fallback names Space Grotesk first so a
 * failed webfont degrades to the brand's own face, not to Helvetica.
 */
export const font = {
  body: '"Space Grotesk", ui-sans-serif, system-ui, sans-serif',
  display: '"Unbounded", "Space Grotesk", system-ui, sans-serif',
} as const;

export const tokens = {
  color,
  rank,
  proTag,
  gem,
  glass,
  podium,
  card,
  button,
  tag,
  field,
  effect,
  radius,
  space,
  text,
  leading,
  font,
} as const;

export type Tokens = typeof tokens;
export type ColorToken = keyof typeof color;
export type RankTier = keyof typeof rank;

/**
 * Privy modal appearance, consumed by apps/web's PrivyRuntime. `theme` is a
 * custom hex background — Privy derives the full foreground/background ramp
 * from it. `accentColor` is black on purpose, so transaction-approval CTAs read
 * as black, not brand purple. The granular `--privy-color-*` overrides live in
 * theme.css and refine what the ramp gets wrong (success green, error red).
 */
export const privy = {
  theme: color.bgDeep,
  accentColor: "#000000",
} as const;
