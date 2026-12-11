import { cx } from "./cx";

/**
 * Liquid glass, as one class string per surface (owner, 2026-09-11,
 * docs/DECISIONS.md). Every panel-level surface in the app is one of these,
 * so the pane cannot drift between a header and a card: the wash with the
 * sheen composed over it (`@leaguefun/tokens` theme.css), the lit edge and
 * drop, and a backdrop that is blurred and saturated.
 *
 * A backdrop filter makes its element the containing block for every
 * `position: fixed` descendant. `dialogPortal` lifts a dialog out; anything
 * else fixed inside one of these is pinned to the pane, not the viewport.
 */
const BACKDROP = "backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate)";
/** A pane that stands on the page: edge and drop. */
const PANE = `shadow-glass-liquid ${BACKDROP}`;
/**
 * A pane whose parent clips it. `overflow: hidden` on an ancestor clips a
 * child's box-shadow, so the drop paints nothing and only reads as a
 * promise the pane does not keep; the parent throws the drop instead.
 */
const PANE_CLIPPED = `shadow-glass-liquid-edge ${BACKDROP}`;

export const glassSurface = {
  /** The marketing sections: lit from above. */
  card: cx("bg-glass-liquid-card", PANE),
  /**
   * The league card's inset panel — the same wash, no drop. `LeagueCardShell`
   * is `overflow-hidden` so the hero photo keeps its crop, and its 10px
   * gutter could not hold a 32px drop anyway. The shell carries the card's
   * drop (`shadow-card`).
   */
  cardInset: cx("bg-glass-liquid-card", PANE_CLIPPED),
  /** The generic content card and a notification row: the darker purple. */
  cardDeep: cx("bg-glass-liquid-card-deep", PANE),
  /** The app bar, a dialog, the team panel: lit from below. */
  modal: cx("bg-glass-liquid-modal", PANE),
  /** A bar or popover over moving content: the tab bar, a sticky toolbar,
   *  the account menu, a toast. Deep tint, so text holds over a photo. */
  shell: cx("bg-glass-liquid-shell", PANE),
} as const;

export type GlassSurface = keyof typeof glassSurface;
