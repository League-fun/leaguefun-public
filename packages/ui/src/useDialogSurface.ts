import { type RefObject, useCallback, useEffect, useRef } from "react";
import {
  isTopDialog,
  popDialog,
  pushDialog,
  topDialogPanel,
} from "./dialogStack";
import { acquireScrollLock } from "./scrollLock";

/**
 * The behavior every modal surface owes its user, in one place: Escape closes,
 * focus moves into the panel and returns to the trigger, focus is trapped,
 * page scroll is locked on the root element, and only the topmost open dialog
 * responds (see `dialogStack`).
 *
 * One implementation for every surface shape, because a second focus trap is
 * the kind of duplicate invariant 6 forbids. Callers own the scrim, the
 * geometry, the header and the close affordance.
 *
 * `useEffect` here is DOM lifecycle — focus, listeners, scroll lock — which
 * invariant 4 permits.
 */

/**
 * Focusable descendants of the panel.
 *
 * Static, with no `offsetParent`/`getClientRects` probing: those read layout,
 * so they answer "nothing is focusable" under jsdom and silently disable the
 * trap in tests, and they mis-report inside position:fixed subtrees.
 * `:not([hidden])` covers a conditionally hidden control without touching
 * layout.
 */
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
]
  .map((selector) => `${selector}:not([hidden])`)
  .join(",");

export interface DialogSurfaceOptions {
  open: boolean;
  onClose: () => void;
}

/** Returns the ref to put on the dialog panel. */
export function useDialogSurface({
  open,
  onClose,
}: DialogSurfaceOptions): RefObject<HTMLDivElement | null> {
  const panelRef = useRef<HTMLDivElement>(null);

  /**
   * A stable identity for this surface's slot in the dialog stack. `useRef`
   * rather than `useState`: it never changes and must not cause a render.
   */
  const idRef = useRef<symbol | null>(null);
  idRef.current ??= Symbol("dialog");
  const id = idRef.current;

  /**
   * `onClose` through a ref so the keydown handler, and therefore the effect
   * below, stays stable across renders. Callers write
   * `onClose={() => setOpen(false)}`, a fresh function every render; with that
   * identity in the dependency list, every parent re-render retakes the scroll
   * lock and refocuses the panel, which steals the caret out of an input the
   * user is typing in. The handler only runs from a DOM event, long after the
   * effect that syncs this ref, so the latest value is always right.
   */
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      // A dialog underneath another one is not the one being dismissed.
      if (!isTopDialog(id)) return;

      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;

      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE),
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [id],
  );

  useEffect(() => {
    if (!open) return;

    pushDialog(id, () => panelRef.current);
    const restoreFocus = document.activeElement as HTMLElement | null;

    const releaseScrollLock = acquireScrollLock();

    // Focus the panel, not its first control: the first control is the close
    // button, so landing there means an Enter dismisses the surface the user
    // just opened. Focusing the container announces the dialog and its
    // description, then Tab walks the real controls.
    //
    // Only when this surface is the one in front. Two dialogs can mount open
    // in the same commit (a `?reveal=1` deep link opens an overlaid league
    // with the winners sheet already up), and React runs child effects first,
    // so the outer overlay would otherwise take focus out of the inner trap.
    if (isTopDialog(id)) panelRef.current?.focus();

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      popDialog(id);
      releaseScrollLock();

      // Focus goes back to whatever opened this surface, unless that element
      // sits outside the surface still in front. In the same-commit case the
      // inner sheet captured whatever was focused before either opened — a
      // link on the grid, behind the overlay — and restoring it would walk
      // focus out of a modal that is still up.
      const inFront = topDialogPanel();
      if (inFront && (!restoreFocus || !inFront.contains(restoreFocus))) {
        inFront.focus();
        return;
      }
      restoreFocus?.focus();
    };
  }, [open, handleKeyDown, id]);

  return panelRef;
}
