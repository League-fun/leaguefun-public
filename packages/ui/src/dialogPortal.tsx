import { createContext, type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";

/**
 * Where a dialog's `position: fixed` layer is allowed to live.
 *
 * Every surface in this package covers the viewport with `fixed inset-0`, and
 * `fixed` is relative to the viewport only while no ancestor has claimed to be
 * the containing block. A `backdrop-filter`, a `filter`, a `transform`,
 * `will-change` on any of those, or `contain: paint` all claim it, and this
 * design system is built out of glass — so a modal composed inside a Card is
 * shrunk to the card's box and clipped by it. A convention ("modals go beside
 * a Card, never in one") cannot hold the rule, because it has to be
 * re-audited every time somebody composes two components; moving the outermost
 * layer out of the document flow needs no call site to know.
 *
 * A dialog rendered INSIDE another dialog is deliberately not portalled,
 * because three things depend on it staying where it is:
 *
 *  - `dialogStack` decides which of two open dialogs owns Escape and Tab by
 *    asking whether one panel contains the other. Portalling both to `body`
 *    makes them siblings, so one Escape closes the league behind the winners
 *    reveal.
 *  - `Overlay`'s panel carries `contain: paint` on purpose, so the draft
 *    screen's `fixed` join bar pins to the panel rather than to the viewport
 *    behind the scrim.
 *  - Two `z-50` layers are separated by DOM order, and React commits child
 *    portals into a shared container before their parent's — so a sheet and an
 *    overlay mounting in the same commit (the `?reveal=1` deep link) would
 *    render the sheet under the overlay's scrim.
 *
 * The residual case — a dialog inside a Card inside another dialog — still
 * needs the modal to sit beside the Card. No call site does that.
 *
 * `document.body` is the target rather than a bespoke host node, so a portalled
 * layer is appended after `#root` and paints above it. Nothing in the app puts
 * a stacking context on `#root`, so the z-ladder still resolves across the
 * boundary: the draft join bar (z-30), the header and tab bar (z-40), dialogs
 * (z-50) and the toaster (z-60) keep their order either way.
 */
const InsideDialogContext = createContext(false);

export interface DialogPortalProps {
  children: ReactNode;
}

/**
 * Wraps a dialog surface's own `fixed` layer. Renders it into `document.body`
 * when this is the outermost open dialog, and in place when it is nested
 * inside another one.
 *
 * Callers mount this only while open, so it never appends an empty node to the
 * document.
 */
export function DialogPortal({ children }: DialogPortalProps) {
  const nested = useContext(InsideDialogContext);
  // Marked for descendants either way: "nested" means rendered inside another
  // dialog's React tree, which a portal preserves.
  const tree = (
    <InsideDialogContext.Provider value={true}>
      {children}
    </InsideDialogContext.Provider>
  );
  return nested ? tree : createPortal(tree, document.body);
}
